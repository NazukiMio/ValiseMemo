# 09 服务契约（v2）

> 状态：**已认可（用户，2026-11-22）**，§9.13 三点按草案执行。来源：[重新定位计划](../../ValiseMemo-lab/handoff/plans/reposition-2026-11-22.md)。本文认可后，03（架构）、04（数据模型）、05（生命周期）中与之冲突的部分以本文为准，再逐步改写。竞品核实见 lab `handoff/reports/P0-competitors.md`。

## 9.1 定位与硬边界

ValiseMemo 是**给 agent 用的个人记忆层**：从"真正用上了什么"学会该注入什么，隐私边界由代码执行，每一次注入都解释得清。

核实竞品后，定位收窄为这三点：
- **按使用反馈学习排序：**目前没有找到哪个产品对记忆这样做。Zep 只对技能这样做。
- **代码执行的隐私边界：**面向个人使用。
- **可回放的解释：**每次注入都能说明原因。

"召回不用生成式模型"和"能接 Claude Code / Hermes"不再作为卖点：mem0 召回时也不调用生成式模型，Supermemory 已有这两个宿主的插件。这两条仍然是我们的原则，只是不能拿来和别人区分。

**硬边界：**
1. 永不生成给用户看的文字，永不掌管对话循环。
2. 后台可以有任务和模型（整理、结算、Laya），但对外只是被调用的服务。
3. 一个存储只属于一个用户。多用户等于多个存储，不做租户系统。
4. 不对工具调用做拦截或改写，只补充上下文。

## 9.2 进程与接入

```
宿主 ──hook──┐
宿主 ──MCP───┼──> valised（本地守护进程，唯一写入者）──> memory.db（SQLite，WAL）
CLI / 库 ────┘                  └──> Laya 副进程（可选）
```

- **valised：**Node 进程，监听本机 Unix socket，Windows 上用 localhost 端口。第一次被调用时自动拉起，空闲一段时间后自己退出。每个存储一个进程。
- **接入方式，按优先级：**
  1. 宿主 hook：自动采集、自动注入，agent 无感；
  2. MCP 工具：给没有 hook 的宿主，或者 agent 主动查询时用；
  3. 进程内库调用：测试和 Pi 用。
- **Claude Code 插件（P1）：**一个插件同时带 `hooks/hooks.json` 和 `.mcp.json`。

  | Claude Code 事件 | 调用 |
  |---|---|
  | `SessionStart`（startup / resume / clear / compact） | `session.open` |
  | `UserPromptSubmit` | `turn.user`，返回的上下文放进 `additionalContext` |
  | `PreToolUse` | `turn.tool`，只补充上下文，从不 deny 或改写 |
  | `Stop` | `turn.assistant`，用 `last_assistant_message` |
  | `PreCompact` | 轻量整理，相当于"压缩前写盘" |
  | `SessionEnd` | `session.close` |

- **延迟预算：**`turn.user` 和 `turn.tool` 的 p95 在不开 Laya 时 ≤ 300 ms，开 Laya 时 ≤ 800 ms，超时就跳过 Laya 那一步。Claude Code 的同步 hook 默认 30 s 超时，离这个上限很远。
- **输出上限：**每次注入不超过 Claude Code 每段 10,000 字符的限制，按 token 预算截断，超出部分不写入文件。

## 9.3 API

宿主侧只有五个调用。参数都是必要的，其余全部由服务端配置。

```ts
session.open({ agent, host_session_id, now? })
  -> { session_id, context }          // 常驻画像 + 近期层续接
turn.user({ session_id, text, now? })
  -> { context, injection_id }        // 采集 + 召回；没有可注入的内容时 context 为空字符串
turn.tool({ session_id, tool_name, tool_input, now? })
  -> { context, injection_id }        // 只召回约束和偏好；多数情况为空
turn.assistant({ session_id, text, tool_events? })
  -> {}                               // 采集
session.close({ session_id, reason })
  -> {}                               // 触发整理和权重结算（异步）
```

- **`agent`：**宿主或 agent 的名字，比如 `claude-code`、`hermes`，存为 `source_agent`。
- **对比：**现在的 `PreTurnInput` 有 15 个字段，宿主要懂会话切分、句柄、规则这些内部概念。新的 API 把这些全部收回服务端。

Agent 可用的 MCP 工具只有三个，保持最少：

| 工具 | 作用 |
|---|---|
| `memory_search(query)` | 主动查询（兜底路径），计入"助理主动使用" |
| `memory_remember(text)` | 用户明确要求记住时用，当轮生效 |
| `memory_forget(item_id)` | 删除，需要用户确认 |

给人用的 CLI：
- `valise inspect`（条目、注入、**为什么注入**、权重历史）
- `valise forget`
- `valise privacy`（见 9.8）
- `valise status`（是否在降级运行，Laya 是否可用）

## 9.4 注入格式

```
<memory-profile> … </memory-profile>   session.open 时给出，放进可缓存前缀，会话内冻结
<memory>                               每轮，只放新内容
  now: 2026-11-22 周六 16:05 (Asia/Shanghai)
  [m3] 用户吃素 (偏好)
  [r12] 刚才：下周三要交季度报告 (近期，未整理)
</memory>
```

- **句柄：**每条带一个短句柄（`m3` 是知识库条目，`r12` 是近期层原话），助理可以用 `memory_search` 引用。
- **默认空注入：**没有新内容或者没有把握时，`<memory>` 整块都不出现，只保留时间行，前提是时间对任务有用。
- **预算：**画像初始 ≤ 800 token（原来 2000，由曲线决定），每轮召回 ≤ 1500 token，续接 ≤ 300 token。

## 9.5 三层存储

| 层 | 内容 | 何时进入上下文 | 何时离开 |
|---|---|---|---|
| 常驻画像 | 小段稳定摘要 | `session.open` | 画像重写时 |
| 近期层 | 还没整理的原话（`records.compacted_at IS NULL`） | 每轮和知识库一起查，合并去重 | 整理完成，打上 `compacted_at` |
| 知识库 | 条目、标签、关联边 | 每轮召回 | `forget` 或现有的过期规则 |

**近期层规则：**
- 只召回同一个 `source_agent` 的原话；
- 写入前照常脱敏；
- 健康、第三方这类敏感内容，要先通过代码规则或 Laya 判断才能注入；
- 新说法优先于旧条目；
- 范围按交互量计算（最近 `recent_sessions` 个会话里没整理的内容），不按日历时间。

## 9.6 召回管线（每轮）

1. **线索：**
   - 活跃线索集：本轮关键词提高对应标签的激活值，其他标签每轮乘以 `cue_decay`；
   - 工具名和参数（只在 `turn.tool` 时）；
   - 当前时刻和星期。
2. **候选：**全文检索、向量检索（如已配置）、标签匹配、时间匹配、近期层，每路取前 `k` 条。
3. **门槛（代码）：**
   - `sealed` 永不进入；
   - `private` 要过隐私级别规定的条件（9.8）；
   - 相关性低于阈值的丢掉；
   - 本会话已注入、仍在上下文里的跳过。
4. **排序：**`score = a·基础激活 + b·扩散激活 + c·Laya 相关分`。
   - 基础激活 = 使用比例的平滑值；
   - 扩散激活 = Σ（活跃标签激活值 × 边权重）。
5. **试探：**每轮最多一个名额，只从过了门槛、证据少的候选里选，按置信上界加分。
6. **截断：**按预算截断，写注入日志。日志里要记下每条是由哪条边、哪个线索带进来的，这就是资格痕迹。

**不变量：**学到的权重只在第 4 步起作用。第 3 步完全由代码和配置决定，权重没有放行任何条目的能力。

## 9.7 学习与结算

**新增表：**

```sql
tags            (tag_id, label, created_tick)
item_tags       (item_id, tag_id, injected, used, created_tick, last_tick)   -- 关联边
item_links      (item_a, item_b, co_used, last_tick)                          -- 一起被用上
cue_state       (session_id, tag_id, activation)                              -- 活跃线索集，崩溃后可恢复
weight_events   (event_id, tick, kind, item_id, tag_id, delta_injected, delta_used, cause, injection_id)
records.source_agent, records.compacted_at                                    -- 新列
```

**权重 = (used + α) / (injected + α + β)。**它是派生值：`item_tags` 里的计数可以完全由 `weight_events` 重算出来，只是为了查询快才存一份。

**结算（`session.close` 或增量整理时）：**
- 本会话每条注入，由整理模型判断助理的回复是否"遵守或依赖"了它。这个判断原本就在 `countCompileUse` 里，补集就是"没用上"，不需要多调一次模型。
- **用上：**带它进来的那条边 `used += 1`。
- **注入了：**那条边 `injected += 1`，用没用上都要加。约束和偏好类条目没用上时，只加 `injected_discount`（< 1）。
- **新边：**某个关键词和某个被用上的条目同时出现满 `edge_birth_n` 次，就新建一条边。
- **修剪：**`last_tick` 超过 `edge_idle_ticks` 且权重低于下限的边删除，删除也写进流水账。
- **一起被用上的两条条目：**`item_links.co_used += 1`。

**确定性：**给定流水账和参数，重算的结果完全一致。调参的方法就是拿同一份流水账重算一遍再比较。

## 9.8 隐私级别

隐私级别在安装时选择，使用中随时用 `valise privacy set` 修改。每次修改都写进审计日志。每个选项都要用一句话讲清"保护了什么、代价是什么"。

| 级别 | 私密条目何时注入 | 敏感原话能否发给云端整理模型 | 代价 |
|---|---|---|---|
| 开放 | 话题相关就注入 | 可以 | 最贴心；私密内容更容易出现在对话里，也会经过云端模型 |
| 标准（默认） | 用户本轮主动谈到该话题才注入 | 可以 | 私密的事需要你先提起，助理不会主动带出 |
| 严格 | 只有 agent 主动查询并得到你确认时才注入 | 不可以：只交给本地模型整理，没有本地模型就只存原话、不整理 | 最安全；私密内容基本不会自动出现，整理效果取决于本地模型 |

- 级别只放宽或收紧注入和外发，**不影响存储和删除**：`forget` 在任何级别都一样有效。
- 近期层永远只限同一个 agent，和级别无关。
- 安装时默认"标准"，并把上表展示给用户确认。

## 9.9 Laya（可选层，试用中）

- **接入：**以本地副进程运行，`valised` 通过 HTTP 调用。默认后端是 Python 版 `laya`（多语言模型），Mac 上可以换成 `laya-mlx`。
- **用到的题型只有是/否题：**
  - "这条记忆和用户当前这句话相关吗？"（排序用）
  - "用户是在说自己还是别人？""这段原话涉及健康吗？"（近期层门槛用）
  - "助理的回复是否依赖这条记忆？"（结算时，作为整理模型判断的复核）
- **降级：**Laya 没装、超时或出错时，那一步跳过，`valise status` 显示"降级运行"。降级只是为了不崩溃。
- **去留：**按计划 §10.4，必须在曲线上明显变好才能留下，增益门槛在测试前先定好。

## 9.10 整理（写路径）

- **只保留一条路径：**一批一次的整理（现在的 `compile/experience.ts`），一次调用输出：
  - 新条目和打上的标签；
  - 对已有条目的更新（关系只保留"补充"、"更新"、"例外"三种，其他情况不输出）；
  - 本批注入条目的"用没用上"判断。
- `compile/compile.ts` 在 Pi 改用批量路径之后退役。
- 英文提示词任务（R-prompt-en-1）在这条路径确定之后，改为针对它的提示词来做。

## 9.11 不做的事

- 不做 agent 或 harness，不主动给用户发消息；
- 不做多租户和云端托管；
- 不拦截、不改写工具调用；
- 不按日历时间遗忘；
- 不把 `docs/` 带进任何运行时。

## 9.12 P1 的验收标准（Claude Code）

1. 新装一个 Claude Code 插件，`valised` 自动拉起，不需要用户手动启动服务。
2. 会话 A 里说一条新事实，马上开会话 B，第一个相关问题就能用上它。这一条测的是近期层，在 P3 之前可以先用"会话结束即整理"代替。
3. 隔天再开会话，常驻画像和召回正常工作。
4. `valise inspect injections` 能显示每次注入了什么、为什么注入。
5. `valise forget` 删除后，下一轮就不再出现。
6. 每轮 hook 的 p95 延迟不超过 9.2 的预算，注入不超过 9.4 的预算。
7. 全程只写插件数据目录和指定的存储文件，不动 Claude Code 的其他配置。

## 9.13 待用户确认

1. 9.8 三个隐私级别的划分和措辞。
2. 画像预算从 2000 降到 800 作为初始值，最终由曲线决定。
3. 守护进程"首次调用自动拉起、空闲自动退出"的做法。

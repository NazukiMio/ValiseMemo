# ValiseMemo 下一阶段修复与借鉴演进计划（2026-11-28）

> **当前基线**：分支 `m1-privacy-and-person-cards`（最新 commit `fda8eb0`），对照 [ValiseMemo-lab 打分报告](../../../ValiseMemo-lab/reviews/2026-11-28-post-m3-scoring-report.md) 中的剩余低分项（`N5` 3.0、`N2` 4.0、`N3` 4.2、痛点 6 5.3、痛点 2 6.5、痛点 1 6.8）。
>
> **文档边界**：本计划遵循 `AGENTS.md`，仅面向人类开发者，不进入产品代码或 prompt。不包含真实对话或密钥值。

---

## 1. 编制原则（对齐 MakeAUsefulSlop 标准）

1. **禁止闭门造车**：每个待修痛点均先对照市面上已有成熟记忆系统（**Mem0 / OpenMemory**、**`claude-mem`**、**Letta / MemGPT**、**Zep / Graphiti**、**Honcho**）的实战做法，明确列出**「取其精华（借什么）」**与**「弃其糟粕（不学什么）」**；只有在现有业界方案显著弱于 ValiseMemo 或确实没有合适通用解的领域，才保留小范围实验性自研。
2. **停止打补丁的五级优先级**：`① 物理隔离 / 架构边界 → ② 强结构约束（Schema / 接口契约 / 不变量）→ ③ 静态检查 / 编译类型 → ④ 确定性回归测试 → ⑤ 最后才靠提示词与文档`。
3. **先把主流程做顺再加新功能**：当前最痛的是**跨宿主一致性（N5）**与**自然语言控制可达性（N2）**，以及**验证现有 M2/M3 架构在真实权重下的真实效果**，而不是继续堆砌新图库或重型 UI。

---

## 2. 跨宿主专题调研：Mem0 / OpenMemory 等工具怎么做，能借什么、不能学什么？

### 2.1 市面跨宿主记忆工具的三套主流架构

| 代表工具 | 跨宿主实现方式 | 已验证的优势 | 实测/架构代价（糟粕） |
| --- | --- | --- | --- |
| **Mem0 / OpenMemory MCP** | 统一中心 API + 统一 MCP Server（`add_memories` / `search_memory` / `list_memories` / `delete_memory`）；以 `user_id` + `app_id`（`claude-desktop` / `cursor` / `windsurf` / `chrome-extension`）隔离与标记来源；附带本地 Dashboard 供用户查看与删改权限 | ① 工具契约与权限账本**全宿主一份**；② 按 `app_id` 细粒度管控不同宿主能读/写的记忆子集；③ 本地 Dashboard 降低“记了什么”的黑盒感 | ① 重度栈依赖：**FastAPI + Qdrant + PostgreSQL/SQLite + Next.js（常需 Docker）**；② 纯 MCP 工具无生命周期 Hook 时，LLM 经常忘记主动调 `add_memories`/`search_memory`；③ “每写必调 LLM 抽取 + 无原话锚定宽松覆写”导致黑盒漂移与较高写入 token 税 |
| **`claude-mem`**（Claude Code 生态） | **Hooks 捕获/自动注入 + 轻量后台 Worker + SQLite（FTS5 + 向量）+ MCP 主动回查**；覆盖 `SessionStart`、`UserPromptSubmit`、`PreToolUse` / `PostToolUseFailure`、`Stop`、`SessionEnd` 全生命周期；附 SSE 只读流视图 | ① **Hooks 做自动触发、MCP 做主动深化**，弥补纯 MCP 会失忆的问题；② hook 严格 non-blocking（失败 exit 0 不卡主流程）；③ 捕获工具失败事件形成观测 | 仅聚焦单宿主（Claude Code）与代码项目上下文，缺乏 ValiseMemo 的个人隐私分级、IAM 策略引擎与原话锚定门禁 |
| **Letta (MemGPT) / Zep (Graphiti)** | **Letta**：有状态 Agent 运行时 + 统一中心存储，把工作记忆拆成透明文本块交由工具显式编辑；**Zep/Graphiti**：双时序实体知识图谱跨客服/IM/邮件汇总 | Letta 块级可检查性与显式编辑体验强；Graphiti 跨多来源事实冲突与时序追溯强 | Letta 将完整读写控制交给模型易受提示漂移破坏；Graphiti 重度依赖 Neo4j/FalkorDB 图库，运维重且对个人轻插件过重 |

### 2.2 对 ValiseMemo：取其精华 vs 弃其糟粕

- **取其精华（4 项直接借鉴）**：
  1. **Hooks 负责自动注入与捕获，MCP 负责完整主动控制**（Mem0 社区痛点 + `claude-mem` 验证）：ValiseMemo 的 `valised` + `MemoryService` 本质已经是正确的中心守护进程，但不能只让 Claude Code 暴露 3 个残缺 MCP 工具；必须把全套用户/模型控制能力通过统一 MCP 契约暴露给所有兼容 MCP 的宿主（Claude Code、Cursor 等）。
  2. **按宿主标识 `app_id / agent` 做差异化注入与物理隔离**（借鉴 OpenMemory `app_id` 边界，并比它更进一步）：针对 Claude Code `SessionStart` / `additionalContext` **一旦写入就无法在后续轮次从历史中撤回**的宿主物理限制，不能照搬 Hermes 的每轮改写 `system prompt`，而应在宿主适配层对 Claude Code 默认物理剥离常驻 `care`，改由 `UserPromptSubmit` 或宿主级 `topic` 策略按轮安全注入。
  3. **覆盖工具失败生命周期的轻量采集**（借鉴 `claude-mem` 的 `PostToolUseFailure`）：让宿主端在排错工具失败时能把关键失败观测送回 M3 已实现的 `summarizeToolRecord()`。
  4. **极简本地只读审计视图**（借鉴 OpenMemory / `claude-mem` 的“可见性消除黑盒”，但去掉重栈）：直接由现有的 `valised` 提供零依赖单页只读状态视图（或结构化报告导出），解决痛点 6。

- **弃其糟粕（4 项明确不学，守住 ValiseMemo 护城河）**：
  1. **不引入 Docker / Qdrant / PostgreSQL / Next.js 重栈**：守住 ValiseMemo 单 SQLite 文件 + 轻量 `valised` 进程优势，不增加无谓基础设施。
  2. **不学 Mem0“每轮写必调小模型 + 无原话锚定覆盖”**：守住 ValiseMemo 的增量水位线批编译 + `exactQuote()` 原话子串门禁 + `[tentative]` 诚实度标记，这是市面上大多数竞品做不到的硬护城河。
  3. **不学“私密健康/情感与普通偏好混放同一向量检索池”**：保留 ValiseMemo 的 `iam/policy.ts` + `care` 受众隔离机制，只增强、不退化。
  4. **不做云端强绑定**：支持用户自主本地运行或配置任意 OpenAI 兼容廉价后端，不绑定单一 SaaS 平台。

### 2.3 对 ValiseMemo 双宿主割裂（`N5: 3.0分`）的精准定位

代码直读显示，`packages/core/src/service/api.ts` 中的 `MemoryService.control()` 早已实现统一核心控制原语，但 [packages/core/src/service/mcp.ts](file:///Users/nazukimio/Documents/GitHub/ValiseMemo/packages/core/src/service/mcp.ts) 与 [packages/claude-code/hooks/hook.mjs](file:///Users/nazukimio/Documents/GitHub/ValiseMemo/packages/claude-code/hooks/hook.mjs) 存在 3 处明显欠账：
1. **MCP 工具人为阉割**：`mcp.ts` 仅暴露 `memory_search`、`memory_remember`、`memory_forget` 3 个工具，未透传同步 `memory_correct`（及按需 `memory_view` / `archive_lookup`），导致 Claude Code 遇到事实纠错时无法像 Hermes 一样当场更新 `<corrections>`。
2. **Claude Code 上下文物理模型不匹配 `care` 注入**：`hook.mjs` 在 `SessionStart` 调用 `session.open` 并将返回的常驻 `<memory-profile>`（含 `<care>`）通过 `additionalContext` 写入对话开头——即使本轮后续开启了外部邮件草稿，`SessionStart` 写过的文本也无法像 Hermes `select_context` 那样按轮物理移除。
3. **工具事件未完整透传**：[packages/claude-code/hooks/hooks.json](file:///Users/nazukimio/Documents/GitHub/ValiseMemo/packages/claude-code/hooks/hooks.json) 仅在 `PreToolUse` 查询回忆，`Stop` 仅传入 `last_assistant_message`，未采集 `PostToolUseFailure` 等工具错误结果。

---

## 3. 全量低分痛点决策矩阵（市面方案对照 → 取精去糟 → 借或自研）

| 低分项（当前分） | 市面参考方案 | 取其精华（借鉴什么） | 弃其糟粕（不学什么） | 决策：借鉴 / 实验性自研 |
| --- | --- | --- | --- | --- |
| **N5 双宿主体验割裂** (`3.0`) | Mem0 / OpenMemory MCP + `claude-mem` Hooks | 统一 MCP 工具契约 + Hooks 全生命周期闭环 + 按宿主区分上下文投递方式 | 不起独立外部容器；不因补工具而把私密常驻区钉死在 `SessionStart` | **直接借鉴工程化改造**：在 `core` 统一收口，`packages/claude-code` 极薄对齐 |
| **N2 窄正则拒识 & 静默丢记忆** (`4.0`) | Letta 工具调用优先意图 + 结构化 schema 错误提示 | 区分“用户在和助手自然口语交待” vs “模型已调工具明确执行”；向用户/CLI 暴露丢弃计数避免静默失效 | 不允许模型无限制覆盖写入或跳过红线校验（仍保留疑问句/转述/临时例外/`confirm` 物理删除门禁） | **混合借鉴**：放宽口语正则前置噪点 + 允许显式 MCP 工具跳过窄开头句式约束；保留临时/疑虑防误存护栏 |
| **N3 运维门槛 & 痛点 1 默认态隐式触发** (`4.2` / `6.8`) | `fastembed-js` / `onnxruntime-node` + OpenMemory 单栈 | **先实测后重构**：如果本地重排/向量确有显著增益，可用 Node 原生 ONNX（`fastembed-js` / `@huggingface/transformers`）替代 Python sidecar `venv` 运维税，并采用可商用模型预设（MIT / Apache-2.0） | 不为了追求理论最前沿模型而维护高故障率的双语言 Python `venv` 环境；不做未经实测的重构 | **两步走**：先用 `R2-1` 跑通现有 `bge-reranker-v2-m3` 真实收益检验，达标后再立项去 Python 化 |
| **痛点 6 可预期性与透明度** (`5.3`) | OpenMemory UI & `claude-mem` 只读流视图 / Letta 块级可见性 | 提供**单页只读状态检视能力**，让用户随时看懂当前 `Constraints` / `Profile` / `People` / 命中原因 / 被跳过的更改与 token 账本 | 不引入 Next.js / React 构建栈与独立前后端工程 | **极简借鉴**：先 CLI 结构化 JSON/文本清晰化，再视需要由 `valised` 挂载零构建单页只读审计 HTML |
| **痛点 2 多方案排查与进展续接** (`6.5`) | Zep/Graphiti 图谱状态追踪；Letta 可编辑 `active` 块 | 市面通用工具在这块要么重（Neo4j 图库）要么弱（无状态）；ValiseMemo M3 已通过 `<handoff>` + 首尾截断 + 工具摘要取得明显提升 | 不引入图数据库 | **先测后决定是否实验自研**：先重跑 `E2` 真实回答模型检验 M3 `<handoff>` 是否已足够；仅当实测仍丢排除细节时，小范围**实验性设计**轻量化 `active_thread` 单表状态槽 |
| **N4 / 性能尾项** | SQLite 通用工程实践 | 裸 `recall()` 统一时间过滤口径；`TextIndex` 按 store 版本缓存复用 | 无（纯确定性工程规范） | **直接工程补齐**：零实验性风险 |

---

## 4. 分阶段可执行修复计划（R1 / R2 / R3）

### 第一阶段 `R1`：确定性高确定度修复（立即执行，无实验风险）

#### `R1-1` 双宿主对齐与 Claude Code 隐私隔离修补（主攻 `N5: 3.0 → 7+`、`N4` 尾项）
1. **统一 MCP 工具契约**（`packages/core/src/service/mcp.ts`）：
   - 补齐 `memory_correct` 工具（直连 `svc.control({ name: 'memory_correct', ... })`），并评估按需暴露只读的 `memory_view` / `archive_lookup`（注意控制工具描述 token 增量，避免无谓推高 Claude Code 固定底噪）。
   - 同步更新 `packages/claude-code` 声明与 MCP 测试。
2. **修复 Claude Code `SessionStart` 常驻关照区不可撤回隐患**（`packages/claude-code/hooks/hook.mjs` + `packages/core/src/service/api.ts`）：
   - 物理隔离原则：Claude Code `SessionStart` 阶段调用 `session.open` 时强制设置 `suppress_care: true`（或配置 Claude Code 宿主默认 `main_policy: 'topic'` 并在 `UserPromptSubmit` 中严格通过 `suppress_care` / 话题门控投递相关私密约束），杜绝开局把敏感健康/隐私写入永久性的会话初始历史。
   - 当本轮用户提示匹配外部代写/混合人称屏蔽规则时，确保 `UserPromptSubmit` 与 `PreToolUse` 不再附带关照区。
3. **补齐工具失败捕获**（`packages/claude-code/hooks/hooks.json` & `hook.mjs`）：
   - 评估接入 `PostToolUseFailure` / 工具摘要回传（注意严格控制在 `CALL_MS` 与非阻塞退出 `0` 约束内），让 Claude Code 的排错记录也能受益于 M3 的 `[tool:... error]` 摘要机制。
- **验收标准**：Claude Code 集成测试验证 `memory_correct` 实时生效、`SessionStart` 不含私密关照区、对外邮件 prompt 下 `turn.user` 不泄漏 `care`，所有测试 `0` 阻塞退出。

#### `R1-2` 自然语言控制容错与静默丢弃可见性（主攻 `N2: 4.0 → 7+`、`痛点 6`）
1. **放宽多子句自然口语控制识别**（`packages/core/src/capture/experience.ts`）：
   - 让 `detectExperienceRemember` 与 `forgetRequested` 支持常见前置寒暄/并列子句（如 `以后……，另外帮我记住……`、`对了，顺便帮我记一下……`、`哎对了，之前……可以忘掉了`），提取真实“记住/忘掉”的载荷子句，同时**绝不放松** `NON_REQUEST`（疑问/假设/引用/翻译）、`UNCERTAIN`（可能/大概）、`evidenceDuration === 'temporary'`（仅此一次/这周）以及 `PHYSICAL_FORGET` 二次确认红线。
   - **区分来源**：来自显式 MCP 工具 `memory_remember` / `memory_forget` 的请求（LLM 已判定用户意图），只做安全/疑问/临时例外校验，不再要求必须以窄前缀 `^记住...` 开头。
2. **暴露静默丢弃与落库状态**（`packages/core/src/control/service-cli.ts` / `batch-compile.ts`）：
   - 在 `valise service status` 增加近几批 `change_dropped` / `skipped` / 积压未编译转数汇总，让“为什么没记住”不再黑盒。
- **验收标准**：`T6-B` 基线此前拒识的多子句自然请求命中率提升，临时例外拦截保持 `100%`，`npm test` 全量通过。

#### `R1-3` 工程确定性尾项（主攻 `T2` 口径统一 & 5k 规模性能）
1. **统一裸 `recall()` 未来生效过滤**（`packages/core/src/retrieve/eligible.ts` / `recall.ts`）：确认不传 `hybrid` 时是否应统一要求 `valid_from_ts <= now`，消除与 `frozenProfile()`、`service` 路径的口径分裂。
2. **评估并落地 `TextIndex` 缓存复用**（`packages/core/src/retrieve/recall.ts`）：仅在库内条目版本号（或 `updated_ts` 最大值 + 条数）变化时重建索引，消除每轮重建带来的 `50–80 ms` 无效 CPU 开销。
- **验收标准**：`T2_post` 中 `bareRecallCount` 与服务路径一致为 `0`；5,000 条样本下重复 `recall()` 耗时显著下降且结果字节级一致。

---

### 第二阶段 `R2`：实测验效与按证据决策（先跑真模型/真权重，再决定重改造）

#### `R2-1` 真实权重与回答侧闭环实测（零架构冒险，补齐当前所有实测空白）
1. 在实验仓重跑 `E1` 6 组零词面重叠中文题：挂载真实本地 `bge-reranker-v2-m3` sidecar（实测单次推理延迟与命中率是否由 `3/6` 达标至 `≥5/6`）。
2. 在实验仓重跑 `E2`（挑房子比选 + `day_boundary`）与 `E3`（`claude-sonnet-5-5` 回答侧 `3a`/`3b`/`3c`/`3d`，排除宿主 `MEMORY.md` 干扰）：实测 M3 的 `<handoff>` + 首尾截断 + 工具摘要及 M1-A `suppress_care` 是否已打通真实端到端效果。

#### `R2-2` 条件触发：去 Python 化与可商用默认向量/重排包（仅当 `R2-1` 证实本地重排/向量增益显著且值得降低运维门槛）
- 若 `R2-1` 证实本地重排值得默认推广，参考 `fastembed-js` / `onnxruntime-node` 单运行时路线与可商用权重（如 Apache-2.0 / MIT 许可的多语检索/重排模型），评估将可选 sidecar 收敛为无 Python `venv` 依赖的可选 Node 子包；否则维持 opt-in sidecar 原样，避免过度工程。

#### `R2-3` 条件触发（唯一保留的实验性设计）：`active_thread` 轻量化任务工作态槽位
- **严格触发条件**：仅当 `R2-1` 实测证明 M3 的 `<handoff>` + 800 字首尾截断 + `[tool:...]` 摘要在多轮对比/长期排查上仍丢失关键“已排除项/待办条件”时启动；如果 `R2-1` 显示 M3 已够用，则**直接取消该项**（符合“避免不必要复杂度”原则）。

---

### 第三阶段 `R3`：透明审计体验与真实宿主两周观察期（痛点 6 收尾）

1. **轻量本地只读审计视图**（复用现有 `valised`，不引入 Next.js/React 重栈）：通过 CLI 或 `valised` 可选本地回环单页 HTML（或导出报告），集中查看当前 `Constraints`、`Profile`、`People`、`Care`、最近几轮注入命中原因、`change_dropped` 及 `compile/cue/use` token 账本。
2. **真实宿主（Hermes + Claude Code）两周观察**：按 [personal-memory-product-review.md](../../../ValiseMemo-lab/reviews/personal-memory-product-review.md) 既定标准，记录真实日常中的重复解释率、`use_count`、`care` 命中/尴尬率和两档路由下的实际成本。

---

## 5. 需要你拍板的 3 个产品决策（含推荐项）

1. **Claude Code 宿主默认隐私隔离方式**：
   - **选项 A（推荐）**：Claude Code 强制在 `SessionStart` 物理剥离常驻关照区（`suppress_care: true`），改为仅在安全的个人相关轮次经 `UserPromptSubmit` 按需投递（从物理机制上避免对话开头写入后无法撤回）。
   - **选项 B**：保留 `SessionStart` 常驻关照区，仅依赖 LLM 遵守 `CARE_NOTE`（存在外发邮件上下文泄漏风险）。
2. **下一步推进节奏**：
   - **选项 A（推荐）**：先做高确定度、无实验风险的 **`R1`（双宿主对齐 + 口语控制容错 + `recall`/`TextIndex` 尾项）**，随后立刻跑 **`R2-1` 真实 `bge-reranker-v2-m3` 与 `E2`/`E3` 闭环实测**，拿到硬数据再决定是否要动 `R2-2`（去 Python）或 `R2-3`（任务槽）。
   - **选项 B**：先不动主仓代码，立刻去跑 `R2-1` 真权重实测，等数据出来再统一改 `R1`。
3. **本地向量 / 重排的长期运行时策略**：
   - **选项 A（推荐）**：等 `R2-1` 实测出真实命中增益与延迟曲线后，若决定让更多用户默认打开，再切 Node ONNX 单运行时 + Apache-2.0/MIT 模型 preset，彻底消除 Python 环境门槛。
   - **选项 B**：保持 Python sidecar 可选扩展形态，长期聚焦纯 TS/SQLite 主路径。

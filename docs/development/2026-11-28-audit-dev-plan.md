# ValiseMemo 最新版本审计与后续开发计划（2026-11-28）

> **基线信息**：commit `8c117e5`（分支 `improve-2026-11-26`），默认预设 `warm`，`embedding` 默认关闭，`batch-compile.ts` 中 `reasoning_effort` 默认值为 `high`。
>
> **文档边界**：本文档为仅面向人类开发者的设计/开发计划（`AGENTS.md` 规定 `docs/` 不进入产品代码与 prompt）。所有验证实验脚本、合成基准数据与准确率评分均在私有兄弟仓库 `ValiseMemo-lab` 中维护（如 `ValiseMemo-lab/reviews/2026-11-28-latest-audit-verification-todo.md`）；本文档不包含任何真实用户对话或密钥明文。

---

## 1. 审计发现摘要

### 1.1 既有 6 大痛点审计结论（最新代码状态）

1. **痛点 1（隐私与保护边界）**：已建立 `open` / `private` / `sealed` 分级、turn 级隐私继承（`experienceRecordPrivacy()`）及 `care` 区域平衡展示，但仍存在 `care_items` 注入后回复隐私继承缺口（见 `P0-2`）。
2. **痛点 2（跨会话/滚动连续性）**：`hard_tokens` / `soft_tokens` / `max_turns` 滚动已支持 `<handoff>` 交接卡，但 `idle` 与 `day_boundary` 滚动仍无 `<handoff>`；同时 `compile/experience.ts` 中 `MAX_ASSISTANT_CHARS = 300` 截断与工具行排除会丢失多方案排查细节（见 `P1-1`）。
3. **痛点 3（时效与冲突治理）**：`recall()` 与 `selectCare()` 已过滤 `valid_from_ts > now`，但 `compile/profile.ts:17` 的 `ELIGIBLE` SQL 仅检查 `valid_to_ts` 而遗漏 `valid_from_ts`，导致未来生效条目提前进入常驻 Profile（见 `P0-3`）。
4. **痛点 4（无向量下的隐式召回）**：默认关闭 `embedding` 时，零词面重叠的隐式查询依赖写入期 `cues`；但云端路由下 `dueCueItems()` 排除 `private` 条目，导致非 care 区域的私密条目无法获得 `cues` 补充。
5. **痛点 5（自然表达与主体隔离）**：`capture/experience.ts` 中的 `REMEMBER_COMMAND` / `FORGET_COMMAND` 正则较窄，多子句自然中文指令易被拒识；`iam/policy.ts` 尚未落地结构化 `subject` 列，所有条目默认归属 `user`；`hybridTopicFrame()` 在混合人称（`我` + `同事/妹妹`）场景下仍判定为 `personal: true`（见 `P1-2`）。
6. **痛点 6（迁移与工具体验）**：`migrate.ts` 与 `migrate-cli.ts` 存在单批导入重复消息触发 `UNIQUE constraint failed` 以及 `--dry-run` 在不存在路径上创建空 DB 文件的问题（见 `P0-3`）；另外 `recall.ts` 每次检索重建 `TextIndex`，多千条规模下存在性能与工具对等性优化空间（见 `P2-1`）。

### 1.2 新引入 5 项潜在痛点

1. **`warm` 预设下 `reasoning_effort: high` 全链路透传**：`compile`、`cue`、`use` 三类后台调用共用同一 `CompileRoute` 与默认 `reasoning_effort: high`，导致轻量辅助 pass 也承担高推理成本（见 `P0-1`）。
2. **Care 区域与云端隐私继承断层**：`selectCare()` 展示的私密条目未写入 `records.meta.experience_private_injected` 或 `injections.item_ids` 的 `private` 标记，助手复述后会被判定为 `open`（见 `P0-2`）。
3. **Care 区域 150-token 预算容量偏紧**：扣除固定头部与说明文本（约 47 tokens）后仅余约 103 tokens，通常仅能容纳约 3–5 条中文私密条目，超出部分无法进入常驻提示且在无向量/无 cue 条件下更难召回。
4. **单模型配置下的成本与复杂度上升**：用户未拆分主模型与轻量后台模型时，后台 `warm` 链路的高推理开销叠加固定注入开销，可能在中小规模记忆库上抵消甚至超过主模型节省（见第 3 节专项讨论）。
5. **非 care 私密条目无 cue 补偿**：云端编译配置下 `dueCueItems()` 排除 `private` 条目，造成此类条目在默认关闭 `embedding` 时几乎完全依赖精确词面命中。

### 1.3 三列 Token 账本概览

| 维度 | 主模型侧（每轮注入） | 后台批处理侧（按批次触发） | 架构特性与风险点 |
| --- | --- | --- | --- |
| **固定开销** | ~1,958 tokens（静态指令与工具/框架提示）+ ≤950 tokens（`profile` / `care` 常驻区） | 批量编译 `compile` ~1,003 tokens + `cue` pass ~202 tokens + `use` pass ~218 tokens | 主模型侧结构稳定，**KV cache 友好** |
| **动态注入** | Hermes 侧瞬态注入 `<memory>`，不写回历史消息 | `warm` 预设下每次编译批次串联触发 `compile` + `cue` + `use` | Hermes **无历史滚雪球效应** |
| **推理成本控制** | 取决于主模型自身配置 | 三类后台调用目前共享 `batch-compile.ts` 默认 `reasoning_effort: "high"` | `cue` / `use` 等结构化抽取任务无需 `high` 推理档位；单一模型配置时成本放大明显 |

---

## 2. 分优先级开发待办（Backlog）

### P0（阻断级 / 隐私与正确性核心）

- **P0-1：解耦 `cue` 与 `use` pass 的 `reasoning_effort` 配置（并评估 `warm` 默认行为）**
  - **涉及模块**：`packages/core/src/service/batch-compile.ts`（`batchRequestBody`、`#cuePass`、`#usePass`）及相关路由配置结构。
  - **实测依据**：Stage 2 `E4` 实测显示，默认 `warm` + `reasoning_effort: "high"` 在 8 轮合成对话上消耗 **`12,228` total tokens / `31,156.1 ms`**（`completionTokens = 9,267`）；降至 `low` 后即便多触发 1 次 `use` 调用也仅 **`6,478` tokens / `9,934.7 ms`**（省 **47.0%**、快 **3.14×**）；`light` + `none` 仅 **`3,307` tokens / `1,735.6 ms`**（省 **73.0%**、快 **17.95×**）。
  - **目标**：允许为 `cue` 和 `use` 独立指定较低的 `reasoning_effort`（如 `low` / `none`），避免与主 `compile` 绑定 `high`；同时结合实验数据评估 `warm` 预设是否默认开启 `use` pass。

- **P0-2：修复 `care_items` 回复隐私泄漏缺口**
  - **涉及模块**：`packages/core/src/service/turn.ts:145`、`packages/core/src/store/experience.ts:56-71`（`experienceRecordPrivacy()`）。
  - **问题**：当 `care` 区域展示的私密条目在助手回复中被复述时，当前仅检查 `block.privateIds`（来自动态 recall）与 `injections.item_ids` 中的 `visibility: 'private'` 标记，导致 care 私密条目未触发 `experience_private_injected = 1`，回复被标为 `open` 并可能送往云端编译。
  - **目标**：确保当轮展示过 care 私密条目（或 `care` 上下文注入私密条目）时，关联记录与继承查询均能正确将其判定为 `private`。

- **P0-3：修复未来生效时间过滤缺失与迁移导入缺陷**
  - **涉及模块**：
    - `packages/core/src/compile/profile.ts:17`：`ELIGIBLE` SQL 补充 `AND (valid_from_ts IS NULL OR valid_from_ts <= ?)`，与 `recall()` / `selectCare()` 保持一致。
    - `packages/core/src/migrate/migrate.ts:412`：对同一导入批次内的消息按 `hash` 去重，避免同批重复消息在写入 `migrate_imports` 时触发 `UNIQUE constraint failed`。
    - `packages/core/src/control/migrate-cli.ts:69`：`--dry-run` 模式下在目标 store 路径不存在时不应提前调用 `openStore(store)` 创建空 DB 文件。

### P1（高优先级体验与能力补齐）

- **P1-1：改善跨切换任务连续性与编译细节保留（痛点 2）**
  - **涉及模块**：`packages/core/src/service/api.ts:108,629-652`（`HANDOFF_REASONS`、`#renderHandoff`）、`packages/core/src/compile/experience.ts:22,189-190`（`MAX_ASSISTANT_CHARS = 300` 及 tool 行过滤）。
  - **目标**：评估并为 `idle` / `day_boundary` 滚动补充轻量化 `<handoff>` 交接摘要；评估放宽或结构化保留助手回复及工具调用中的关键排障/排除项结论，减少多轮排障细节丢失。

- **P1-2：落地结构化 `subject` 列并细化混合人称过滤**
  - **涉及模块**：`packages/core/src/iam/policy.ts:12-13`、`packages/core/src/store/items.ts`、`packages/core/src/retrieve/hybrid-policy.ts:41-42,60-61`。
  - **目标**：为 `items` 表增加结构化 `subject` 列以替代当前全量默认 `user` 的策略评估；细化 `hybridTopicFrame()` 对包含 `我` 与第三人称（`同事/妹妹/朋友` 等）混合句式的判定逻辑，减少误判为纯个人主题。

### P2（性能与生态对等性）

- **P2-1：`recall` 索引复用与跨端工具对等性评估**
  - **涉及模块**：`packages/core/src/retrieve/recall.ts:156-177`（`TextIndex` 每次检索创建与销毁）、Claude Code 插件与 Hermes 插件工具集。
  - **目标**：在多千条条目规模下评估 `TextIndex` 缓存/复用收益；评估 Claude Code 侧与 Hermes 侧在 `memory_correct`、`archive_lookup` 等控制工具上的能力对齐方案。

---

## 3. 开放讨论：单一模型配置下的消耗复杂度问题

> **状态**：**暂缓讨论**：模型路由与思考档位可通过宿主前台 UI / 设置或独立 ValiseMemo 配置界面解决，待主体架构改造定型后再结合具体 harness 能力统一评估（2026-11-28 用户决策）。

### 问题描述

当用户仅配置**单一模型**（而不是将主回答模型与廉价/轻量后台模型分离用于 `compile` / `cue` / `use`）时，系统消耗与推理延迟的复杂度会显著上升：
1. 后台 `warm` 链路每次批处理触发 `compile` + `cue` + `use` 多次请求，且默认均使用 `reasoning_effort: "high"`。`E4` 实测（8 轮合成中文对话）表明，`warm_high` 仅后台即消耗 **`12,228` total tokens** 与 **`31.16 s`** 延迟（`completionTokens` 高达 `9,267`，为输入 token 的 `3.1×`），而 `warm_low` 仅 **`6,478` tokens / `9.93 s`**，`light_none` 仅 **`3,307` tokens / `1.74 s`**。
2. 若单纯要求用户在初始化阶段手动配置多个模型路由，又会增加配置门槛；但若默认在单模型上开启 `warm` + `high`，中小记忆库用户的后台成本与等待时间会明显放大。

### 待评估方向

- **引导配置轻量辅助模型**：在 `valise setup` / 文档中评估是否推荐或引导用户至少配置一个廉价/轻量辅助模型专用于后台编译与 `cue`/`use` 抽取。
- **基于任务类型的自动路由拆分**：当检测到仅配置单一路由时，是否支持按任务类型（主回答 vs `compile` vs `cue`/`use`）自动降级或限制 `reasoning_effort` 上限。
- **预设梯度调整**：结合 `T7` 实测数据，评估 `warm` 默认参数是否需要在单模型场景下提供更保守的触发阈值或开关策略。

---

## 4. 已定架构方向与分阶段改造蓝图（2026-11-28）

### 4.1 用户已定决策（3 项）

1. **本轮优先主攻**：**隐私物理隔离 + 落地亲友卡**（优先解决 `E3 3b` 替同事写客户邮件泄露用户过敏、`T1` 关照区复述回流云端、`T2` 未来生效条目提前进画像，以及他人事实混入用户分区）。
2. **隐式触发方向**：**保持单 SQLite 轻架构**（不引入重型图数据库），采用“本地粗排拉宽（Top-20）+ 轻量 Cross-Encoder 重排 + 高频硬约束进分类常驻槽”。
3. **工程协作方式**：借用 MakeAUsefulSlop 的防补丁五级优先级与诊断思路，**不向主仓安装 `.guardrails` 门禁**，继续沿用现有 `npm test` / `npm run typecheck` / `docs-isolation.test.ts`。

### 4.2 里程碑 M1-A：隐私物理隔离与已知红线修复（首期立即实施）

- **受众门控物理摘除私密关照区（治本 `E3 3b`）**：
  - 细化 `retrieve/hybrid-policy.ts` 对“替他人 / 对外起草 / 翻译引用”等第三方受众的判定（修复混合人称被 `OWN_TOPIC` 覆盖的问题）。
  - 在 `service/api.ts` 与宿主注入层（`packages/hermes/__init__.py`、`packages/claude-code/hooks/hook.mjs`）支持按轮物理移除私密关照区，不依赖 prompt 约束。
- **关照区复述隐私回流保护（治本 `T1`）**：
  - 修复 `service/turn.ts` 与 `store/experience.ts`（`experienceRecordPrivacy()`），在保护关照区私密复述不流向云端编译的同时，确保开启关照区后普通无关对话仍能正常积累记忆（避免一刀切锁死）。
- **有效期与迁移红线修复（治本 `T2` / `T3`）**：
  - 统一 `compile/profile.ts:17` 的 `valid_from_ts <= now` 过滤；
  - 修复 `migrate/migrate.ts:412` 批内去重与 `control/migrate-cli.ts:69` 空路径 `--dry-run` 建库问题。
- **静默约束 vs 可呼应经历双标签（改善 `E3 3a`）**：
  - 在渲染层区分默认不复述出处的静默约束与可自然提及的共同经历。

### 4.3 里程碑 M1-B：亲友卡与结构化 `subject` 隔离（落地 `docs/10_person_cards.md`）

- **`store/schema.ts` 新迁移**：新增 `people` 表与 `items.subject` 列（默认 `self`，他人条目记为 `person:<person_id>` 并归入 `relation` 分区）。
- **`compile/experience.ts`**：编译输出增加 `about` 字段并由代码映射 / 建卡，按跨度阈值（如 ≥3 会话且跨度 ≥7 天）进入常驻画像单行无细节亲友索引。
- **`iam/policy.ts` & `retrieve/recall.ts`**：用真实 `item.subject` 替换硬编码 `DEFAULT_SUBJECT = 'user'`；他人条目平时不进画像，提到名字 / 别名 / 关系词时按较低权重（`person_gain < 1`）召回，他人私密事实仅在话题直指该人时放出。

### 4.4 里程碑 M2：单 SQLite 隐式触发轻架构升级

- 放宽初筛候选池（Top-20 粗排）+ 复用本地 Python sidecar 形态接入轻量 Cross-Encoder 重排。
- 将高频高影响硬约束归类进紧凑常驻槽，以 `E1` 6 组零字面重合中文题为验收基线（目标从 `3/6` 提升至 `≥5/6`）。

### 4.5 里程碑 M3（后续）

- 跨 `idle` / `day_boundary` 的轻量未完事务续接卡 + 编译端首尾截断与工具结论单行摘要。

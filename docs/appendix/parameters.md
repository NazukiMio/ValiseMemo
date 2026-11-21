# 附录：参数表

所有参数集中在配置中。"待校准"表示默认值是经验猜测，需要用评测数据（[07](../07_evaluation.md)）确定。

## 预算

| 参数 | 默认 | 依据 | 待校准 |
|---|---|---|---|
| `profile_budget_tokens` | 2000（上限 3000） | 参考 Hermes、OpenClaw 的常驻规模 | 是 |
| `retrieval_budget_tokens` | 1500 | 留足对话空间 | 是 |
| `gist_max_chars` | 120 | 一两句话 | 否 |
| `daily_compile_token_cap` | 由用户成本预算决定 | — | 是 |
| `eval_run_budget_usd` | 5 | 测试期单次完整评测上限 | 否 |
| `cheap_model` | DeepSeek v4.1 flash 1017 或 Gemini 4 Hydrogen | 抽取、去重、评分用廉价模型 | 是 |

## 会话续接（[05 §5.11](../05_lifecycle.md#511-会话续接防止巨型会话)）

| 参数 | 默认 | 依据 | 待校准 |
|---|---|---|---|
| `idle_rollover_seconds` | 14400（4 小时） | 隔一顿饭、隔一个班次回来即视为新对话 | 是 |
| `rollover_soft_tokens` | 宿主上下文窗口的 40% | 超过后在下一个自然停顿切分 | 是 |
| `rollover_hard_tokens` | 宿主上下文窗口的 60%，且低于宿主压缩阈值 | 超过后下一轮立即切分 | 是 |
| `rollover_max_turns` | 150 条用户消息 | 防止心跳式使用下会话无限延长 | 是 |
| `pause_seconds` | 600 | 判断"自然停顿" | 是 |
| `day_boundary_hour` | 4（用户本地时间） | 跨日切分与每日编译；夜班用户可调 | 是 |
| `handoff_budget_tokens` | 500 | 只带工作状态 | 是 |
| `handoff_tail_messages` | 3（硬线切分时 6） | 最后几条用户消息原文 | 是 |

## 编译触发（[05 §5.4](../05_lifecycle.md#54-睡眠编译)）

| 参数 | 默认 | 依据 | 待校准 |
|---|---|---|---|
| `compile_every_turns` | 20 条用户消息 | 增量编译，不依赖闲置 | 是 |
| `compile_every_tokens` | 8000 | 长消息较多时提前编译 | 是 |
| Pi 适配器 `compile_every_turns` | 8 条用户消息 | 短会话（4–5 轮）也要在退出前编出大部分；核心默认仍为 20（M-perf-1） | 是 |
| 闲置编译 `idle_compile_s` / `idle_min_turns` | 45 秒 / 2 条 | 宿主回合结束后空闲 45 秒、至少有 2 条未编译用户消息才在后台编译；用户一输入或退出即取消；永不并发（M-perf-1） | 是 |
| 编译推理强度 | 抽取/合并/改写 `low`，画像 `default` | 编译输出绝大部分是推理（真实运行：12 次调用约 14000–28000 输出 token）；Grok 4.7 的最低档就是 low；质量是否下降待真实运行比较 | 是 |

## 检索打分（[05 §5.3](../05_lifecycle.md#53-检索)）

| 参数 | 默认 | 依据 | 待校准 |
|---|---|---|---|
| `w_imp` / `w_ev` / `w_use` / `w_rec` / `w_rel` | 0.25 / 0.15 / 0.1 / 0.05 / 0.45 | 相关度优先；强度其次；近期项只做话题衔接 | 是 |
| `tau_ticks` | 1000 条用户消息 | 近期项的衰减尺度 | 是 |
| `ev_cap` / `use_cap` | 10 / 50 | 防止高频条目分数无限增长 | 是 |
| `use_relevance_threshold` | 0.5 | 用户消息触发的召回相关度超过此值才计入 `use_count` | 是 |
| `sibling_max_per_item` | 3 | 一个直接召回的条目最多带几条同伴；0 关闭 | 是 |
| `sibling_max_total` | 5 | 每轮同伴总数上限；0 关闭 | 是 |
| `sibling_open_roots` | false | 普通条目是否也带普通同伴；私密条目总是带（默认关闭：10 个问法上条目数 11 → 33，太吵） | 是 |
| `injection_log_retention_ticks` | 约 30 天的交互量 | 注入日志滚动清理；关联反馈的不清理 | 是 |

## 编译与状态

| 参数 | 默认 | 依据 | 待校准 |
|---|---|---|---|
| `negative_confirm_evidence` | 2 | 负面判断需要两次独立证据 | 是 |
| `tentative_archive_after_ticks` | 2000 条用户消息 | 推断在这么多交互后仍无佐证则归档 | 是 |
| `archive_strength_threshold` | 0.1 | 强度长期低于此值归档 | 是 |
| `reinduce_exception_count` | 3 | 例外累计到此数时重写父条目（软阈值） | 是 |
| `skill_fail_streak_reset` | 2 | 连续失败后重新探索 | 是 |
| `contested_resolution` | `ask` | `passive` / `ask` / `research` | 否 |

## 记忆行为旋钮（[05 §5.9](../05_lifecycle.md#59-记忆行为旋钮)）

| 参数 | 取值 | 默认 |
|---|---|---|
| `recall_proactivity` | low / mid / high | mid |
| `relation_budget_share` | 0–0.5 | 0.25 |
| `inference_eagerness` | low / mid / high | mid |
| `confirm_style` | direct / casual | casual |
| `intake_threshold` | low / mid / high | mid |

## 隐私

| 参数 | 默认 |
|---|---|
| `record_retention_days` | 跟随宿主；用户可设更短 |
| `encrypt_at_rest` | false |
| `privacy_mode` | balanced（local / balanced / strict） |
| `model_location` | cloud（local / cloud；用户显式设置） |
| `privacy.<category>` | 随预设（open / private / sealed / ask；类别：health、money、intimacy、trauma、others） |

## 测评

| 参数 | 默认 |
|---|---|
| `eval_sample_size` | 30（按题型分层，每类 6 题；2026-11-21 由 60 降到 30，跑通后是否回到 60 由用户决定） |
| `eval_switch_threshold` | 0.90（连续两次达到就换题库；是否提高到 0.95 由用户决定） |
| `eval_model_chain` | Alibaba qwen4-max → 免费 qwen4-max → Grok（全程记录；2026-11-21 试跑后阿里改为首选） |

## 与 v0 的对应

v0 中的 `silence_threshold`、`Top-K=2/5`、`Δ_max=0.15`、`R(t)` 三段阈值（0.6 / 0.25 / 0.05）、存疑判定（相似度 0.80、预测误差 0.75）、30 天保护期、2-hop 扩散、婴儿期 `N_bootstrap` 均已移除或被上表参数取代，原因见 [v0 → v1 变更记录](v0_to_v1.md)。

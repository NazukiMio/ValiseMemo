# 附录：同类方案对照

> 信息来自 2026-11 查阅的官方文档与第三方文章。两个项目迭代很快，具体数值（如字符上限）以各自最新官方文档为准。

## Hermes Agent（Nous Research）

- **常驻记忆**：`MEMORY.md`（助理笔记）和 `USER.md`（用户信息），有字符上限，第三方文章报告约 2,200 和 1,375 字符；会话开始时读入系统提示，并在该会话内冻结。
- **原始记录**：对话存入本地 SQLite，使用 FTS5 全文检索，助理通过 `session_search` 工具查询。
- **外接记忆提供方**：支持 Honcho（用户建模）、Mem0 等外部 provider，与内置记忆并存。

来源：[Hermes 文档：Memory](https://hermes-agent.nousresearch.com/docs/user-guide/features/memory)、[Hermes 文档：Honcho](https://hermes-agent.nousresearch.com/docs/user-guide/features/honcho)、[mem0：How memory works in Hermes Agent](https://mem0.ai/blog/how-memory-works-in-hermes-agent-(and-how-to-improve-it))

## OpenClaw

- **常驻记忆**：`MEMORY.md` 存长期事实、偏好、决定，私聊会话开始时加载。
- **日记**：`memory/YYYY-MM-DD.md` 记录当天的上下文；会话开始时加载今天和昨天的日记，更早的通过 `memory_search` / `memory_get` 检索。
- **提炼**：定期把日记中有价值的内容提炼进 `MEMORY.md`，清理过时条目。
- **压缩前写盘**：上下文压缩前，先运行一个静默轮次，提醒助理把重要内容写入记忆文件；默认开启，可单独为这一轮指定模型。
- **检索**：可以对记忆文件建立向量索引，支持语义检索。

来源：[OpenClaw 文档：Memory](https://docs.openclaw.ai/concepts/memory.md)、[mem0：OpenClaw memory & compaction](https://mem0.ai/blog/openclaw-memory-management-live-data-compaction-and-best-practices)

## 已被验证、ValiseMemo 采纳的做法

| 做法 | 来自 | 在 ValiseMemo 中 |
|---|---|---|
| 小常驻核心 + 硬上限 | 两者 | 常驻画像预算 |
| 会话内冻结快照 | Hermes | `session_start` 快照 |
| 完整原始记录 + 检索工具 | 两者 | Records + `archive_lookup` |
| 日记 → 定期提炼 | OpenClaw | 每日编译 |
| 压缩前写盘 | OpenClaw | `pre_compact` |
| 外接 provider 与内置记忆并存 | Hermes | 形态 B 的接入方式 |

## 这类助理的常见问题与 ValiseMemo 的对策

| 常见问题 | 原因 | 对策 |
|---|---|---|
| 记了琐碎、重复、过时的内容 | 助理在对话中途直接改写记忆文件 | 对话中只提交候选，编译统一去重合并（[05 §5.4](../05_lifecycle.md#54-睡眠编译)） |
| 上限一满，重要内容被挤掉 | 单个扁平文件 | 分区 + 重要度排序 + 画像由编译重写 |
| 不知道偏好已经变了 | 没有时间和冲突概念 | 有效期、`superseded`、例外子条目、`contested` |
| 用户画像与助理自我认知混在一起 | 没有所有者概念 | 按分区存储 |
| 外部信息被当成事实 | 没有来源概念 | 溯源 + 采集区隔离 |
| 有检索工具却不用 | 完全依赖模型主动调用 | `pre_turn` 自动轻量检索 |
| 用户看不到、改不了 | 记忆只是文件 | 用户控制面（[06 §6.5](../06_privacy_security.md#65-用户控制面)） |

以上常见问题最初是基于架构的推断。作者自有 Hermes 助理的导出数据已经印证了其中大部分：反复纠正、重复与矛盾、错层、过期内容、巨型会话、时间感错误都有实例（见 [07 §7.4](../07_evaluation.md#74-数据来源)）。这仍是单个用户的样本，尚未经过社区反馈的系统验证。

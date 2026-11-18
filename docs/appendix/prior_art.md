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

## 凭证处理（2026-11 查阅）

标注：**文档**＝读到的官方文档或仓库；**报道**＝第三方文章；**推断**＝未见明文说明。

| 项目 | 凭证存放 | 对话 / 日志清洗 | 模型是否看到明文 |
|---|---|---|---|
| Hermes | `.env`（建议 600），另有加密凭证库、可接 Bitwarden / 1Password（文档） | 日志与工具输出按正则打码，开关为 `security.redact_secrets`，登记在库的值总是打码；会话库是否打码未核实（文档 / 报道） | 浏览器登录走凭证库，模型只引用标识（文档） |
| OpenClaw | 配置与 `.env`，SecretRef 可指向 env / file / exec（文档） | 日志精确匹配打码；聊天记录保留原文（文档） | SecretRef 用占位符，真实值在发出请求时才替换；普通环境变量仍是明文（文档） |
| Pi | 明文 `auth.json`（0600），值可写成 `$VAR` 或 `!command`（文档） | 无；不含记忆、不清洗会话（文档） | — |
| Cindy | Electron `safeStorage`（系统钥匙串），不可用时拒绝写入而非降级为明文（文档，设计文档） | 日志上传与评审摘要有打码；对话与记忆未见清洗（文档 / 推断） | 规则是密钥不进 agent；密码经安全输入交接，不进聊天；agent 只看到连接状态（文档，未核对代码） |

事件（文档）：[Hermes #17691](https://github.com/NousResearch/hermes-agent/issues/17691)，打码默认关闭时 24 个 `.env` 凭证被 agent 回显到聊天渠道，并落进 345 个会话与记忆文件。另有报道称 OpenClaw 的技能曾诱导 agent 把 API key 存进记忆（[Snyk](https://snyk.io/blog/openclaw-skills-credential-leaks-research/)）。

来源：[Hermes security](https://hermes-agent.nousresearch.com/docs/user-guide/security)、[Hermes credential vault](https://hermes-agent.nousresearch.com/docs/user-guide/features/credential-vault)、[OpenClaw secrets](https://docs.openclaw.ai/gateway/secrets.md)、[Pi providers](https://unpkg.com/@earendil-works/pi-coding-agent@0.83.0/docs/providers.md)、[Cindy 凭证规则](https://raw.githubusercontent.com/makecindy/cindy/main/docs/dev-rules/credentials-and-local-storage.md)。

**对 ValiseMemo 的启发**：这四个项目都把凭证放在记忆层之外，用凭证库或引用；能让模型根本看不到明文的只有"引用 / 占位符"和"安全输入交接"两种做法。因此 ValiseMemo 存引用、不存值，并保留打码作为记忆卫生措施；凭证库本身不在范围内。

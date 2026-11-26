# ValiseMemo 中文说明

[English README](../../README.md) · [设计索引](../README.md) · [测试报告](../testing/report.md) · [已知限制](known-limitations.md) · [变更记录](../../CHANGELOG.md)

ValiseMemo 是给个人助理和伴侣型 Agent 使用的长期记忆层。它记录对话，将有依据的事实、偏好和边界编译成记忆，并为每一轮选择要放入上下文的内容。SQLite 保存记录、记忆证据和注入日志，可以通过 CLI 查看、调整可见性和遗忘。当前是 beta（`0.1.0-beta.1`）。

## 安装

需要 Node.js 24 或以上、npm，以及一个宿主（Claude Code 或 Hermes）。Hermes 需要已装好的 Hermes（它自己的 Python 环境）和一个用来整理记忆的模型端点。包没有发布到仓库，宿主直接从这份检出里加载，装好后请不要移动它。

```sh
git clone <本仓库地址> ValiseMemo
cd ValiseMemo
npm ci
npx valise doctor
```

`valise doctor` 在你配置任何东西之前检查这台机器：Node 版本、`node:sqlite`、一个临时服务能否启动和停止。每项显示 `PASS`、`WARN`、`FAIL` 或 `SKIP`，失败时给一行修复提示，从不打印密钥，有失败时退出码为 1。加上 `--db <库路径>` 或 `--profile <Hermes 配置目录>`，还会检查 `valise.json`、整理密钥的变量名（只看名字）、嵌入服务，以及 Hermes 的绑定入口、模式和是否被"影子"扣住。`npx valise --help` 列出全部命令。

## 预设

安装时用 `valise setup` 选一个预设，之后随时可以用 `valise preset <名字>` 切换，每次切换都写进审计日志。预设决定私密记忆怎么用、关照区、额外的模型调用、预算，以及 `forget` 做什么。`valise privacy show` 列出当前设置的实际效果，`valise privacy explain` 逐类说明每种记忆会去哪里。

| 预设 | 做什么 | 代价 |
| --- | --- | --- |
| `warm`（贴心，默认） | 你确认过的健康、边界和常驻指令保持可见（以 150 token 的关照区放得下为限）；其他私密事项在你的话碰到它们时出现。忘掉的内容放进只有你能打开的笔记本（`valise notebook`）；说"删除"才彻底删掉 | 有时不需要也会带出私密记忆；每批整理多两次模型调用 |
| `careful`（谨慎） | 私密事项在你的话碰到它们之前不出现。忘掉就是彻底删除（会先问你） | 没说出口的约束（过敏、病情）要等你提起才会被用上；没开向量召回时，"碰到"指字面上有相同的词 |
| `light`（轻量） | 每批整理只调用一次模型，画像更短（500 token）、每轮更短（1000）、关照区更小（100）。忘掉就是彻底删除（会先问你） | 相关请求找到的记忆更少；不再学习哪些记忆有用 |

所有预设下，健康、金钱、亲密关系、心理创伤都存为私密（类别由整理模型判断，会有误判）。记忆会进入助理的上下文，也就会发给助理所用模型的提供方；你说的话会发给你配置的整理模型；子代理和其他人永远拿不到私密记忆。

高级：预设设定的每一项都能在库旁边的 `valise.json` 里单独设置（`privacy.main_policy`、`compile.cues`、`compile.use`、`budgets.*`、`forget.mode`），显式写的键优先于预设，`valise status` 会列出这些覆盖。其他设置和默认值：

| 设置 | 默认 | 代价 |
| --- | --- | --- |
| 整理模型 | 关，直到设好端点和模型（端点需要密钥时再设密钥变量名） | 之前新事实只存成原文，不会被召回 |
| `compile_min_turns`、空闲整理、空闲退出 | 2 个用户回合、120 秒、600 秒 | 整理等对话停顿；服务空闲后退出 |
| 向量召回 | 关（在 `valise.json` 加 `embedding` 块开启） | 关时只有字面召回。开启后本地模型做嵌入，需要装了 torch 的 Python |
| `agents.<宿主>.model_location` | `cloud` | 助理自己的模型在哪里运行。设为 `cloud` 时，记忆工具（`memory_view`、`archive_lookup`）不返回私密内容；每轮注入的记忆两种设置下一样。只有宿主的模型确实在本机时才改成 `local` |

`valise --help` 列出日常命令，`valise help advanced` 列出其余命令。

## 在 Hermes 中使用

插件是记忆服务（`valised`）的薄客户端，与 Claude Code 用同一个服务。它只响应一个 Telegram 私聊（你的精确聊天 id 和发送者 id）和同一配置的 Hermes 命令行，两个入口共用一个记忆库。群聊、其他发送者、定时任务、子代理和集成既拿不到记忆，也不留记录。

**1. 新建独立试用配置。** 目录必须是新的或空的；命令只写这个目录，非空就停下，所以不会改动你现有的 Hermes 配置。

```sh
VALISE_PROFILE=/绝对路径/new-test-profile
npx valise hermes init --profile-dir "$VALISE_PROFILE"
```

它写入：`config.yaml`（来自[模板](../../packages/hermes/profile-overlay.yaml)）、`valisememo/valise.json`（服务设置）、以及指向 `packages/hermes` 的链接 `plugins/valisememo`。

**2. 编辑 `$VALISE_PROFILE/config.yaml`。** `valisememo:` 下只放宿主绑定。先用 `shadow`，之后再改 `active`（第 5 步）：

- `mode`：`shadow` 只记录回合；`active` 还会加入记忆和记忆工具。
- `telegram.chat_id`、`telegram.user_id`：你的数字 id。
- `cli`：这个配置的 Hermes 命令行是否用同一份记忆（默认 `true`）。
- `store`、`node`、`calendar_read_tool`：可选。

**3. 设置整理模型和隐私：**

```sh
npx valise --db "$VALISE_PROFILE/valisememo/memory.db" setup
```

`setup` 先问预设（回车保持 `warm`），再问整理模型的端点（HTTPS，或回环地址的 HTTP；回车表示以后再设），填了端点才会接着问 `model` 和**存放密钥的环境变量名**。密钥本身不写进任何文件，请放进那个变量里（在环境中，或 Hermes 的 `.env` 里）；插件只把这一个变量传给服务。本地模型不需要密钥时，在密钥那一问直接回车。填了端点后还会问一句：这个端点是否在本机或你自己控制的机器上运行。只有你答“是”，这条路由（端点、模型、密钥变量名三者）才登记为本地；否则一律当作云端，回环地址也一样。三者改动任何一项，登记作废。之后可用 `valise model` 查看，`valise model local` 登记当前路由（会先确认），`valise model cloud` 取消登记。其余服务设置（预算、`embedding`、`timezone`、`compile.use`、`compile.cues`、`agents.hermes.model_location`）都在 `valisememo/valise.json` 里，不在 `config.yaml`。

影子模式下，即使设了整理路由，也不会有任何内容发给整理模型：只要有影子宿主存在未整理的回合，服务就扣住批量整理、线索和使用判断，`valise status` 会显示 `compile held`。

**4. 检查：**

```sh
npx valise doctor --profile "$VALISE_PROFILE"
npx valise --db "$VALISE_PROFILE/valisememo/memory.db" status
/绝对路径/hermes-agent/venv/bin/python -B packages/hermes/verify_installed.py /绝对路径/hermes-agent
```

- `doctor --profile` 检查机器、`valise.json`、整理密钥变量（只看名字）、嵌入设置、插件链接、绑定的入口、模式，以及库是否在影子里被扣住。启动 Hermes 之前先把每个 `FAIL` 修好。
- `status` 显示库、整理路由、预设，以及一行 `host: hermes`（入口、模式、会话和回合数）。
- `verify_installed.py` 用回环的桩模型和临时配置跑一遍已安装的 Hermes，不发真实模型请求。

启动 Hermes 时把 `HERMES_HOME` 指向这个配置，例如 `HERMES_HOME="$VALISE_PROFILE" hermes gateway run`。

**5. 先影子，再启用。** 先在 `shadow` 下跑几天：Hermes 的行为不变，ValiseMemo 只记录，没有任何内容发给整理模型。准备好后把 `config.yaml` 里的 `mode` 改成 `active`，重启 Hermes，再跑一次 `doctor --profile`。影子期间收集的回合会从此开始被整理。

**换 Telegram id。** 库记住它看到的第一份入口列表。改了 id 之后，新 id 的回合会被拒绝，Hermes 记一条警告，库不变。要有意重新绑定：

```sh
npx valise hermes bind --profile-dir "$VALISE_PROFILE" --entry telegram:CHAT_ID:USER_ID --entry cli
```

**与 Claude Code 共用一个库** 可行，但不是默认。把 `valisememo.store` 设成 Claude Code 库的绝对路径即可。

**回退。** 用原来的配置重新启动 Hermes（`HERMES_HOME` 不设，或指向旧目录）；ValiseMemo 从不改它。只想停用记忆但继续记录，把 `mode` 改回 `shadow`。试用配置、它的库（`valisememo/memory.db`）和 `valisememo/schedule.md` 留在试用目录里，直到你删掉它。

## 在 Claude Code 中使用

插件与 `valised` 通信，它是拥有一个库文件的本地小服务。你不用自己启动：第一次钩子触发就会启动，空闲十分钟后退出。

```sh
export VALISE_STORE="$HOME/.valisememo/memory.db"
export VALISE_COMPILE_API_KEY=...        # 整理模型的密钥；变量名随意
npm link -w packages/core                # 把 valise 和 valised 放进 PATH
valise setup                             # 预设和整理模型（在终端里回答问题）
claude --plugin-dir "$PWD/packages/claude-code"
valise doctor --db "$VALISE_STORE" && valise status
```

密钥只通过环境变量传递，服务读的是启动 Claude Code 那个环境。服务失败时 Claude Code 照常继续，不带记忆，不会阻塞回合。

## 从当前代理迁移

当前使用的代理可以把自己的历史交给新的 ValiseMemo 库。把 `packages/core/skills/migrate/SKILL.md` 里的技能交给它（`valise migrate skill-path` 会打印路径）。代理导出对话、记忆文件和已知的记忆失误，再用 `valise migrate pack` 打包。打包按固定规则脱敏：邮箱、IP、电话、账号、用户名、密钥和令牌。这一步不调用模型。

```sh
npx valise --db "$VALISE_DB" migrate import ./export --dry-run
npx valise --db "$VALISE_DB" migrate import ./export --confirm TOKEN
npx valise --db "$VALISE_DB" migrate verify
```

试运行会打印条数、脱敏命中、预计的编译调用次数和一个确认码。正式导入需要这个确认码，或者 `valise.json` 里的 `migrate.max_calls` 足以覆盖预计次数。线索默认开启，线索调用不在预计次数里，所以只靠 `max_calls` 不够：用确认码，或导入时把 `compile.cues` 设为 `false`。对话会成为原始记录，保留原来的时间，并像正常对话一样在后台编译。严格隐私模式配合云端模型时，敏感记录照样会被扣住。重复导入不会新增内容。记忆文件和失误记录只进入 intake，审阅之前既不会被召回，也不会被编译：

```sh
npx valise --db "$VALISE_DB" intake list --conflicts-only
npx valise --db "$VALISE_DB" intake accept INTAKE_ID
npx valise --db "$VALISE_DB" intake reject INTAKE_ID
```

`--conflicts-only` 会隐藏已编译条目已经覆盖的内容。接受失误记录时要用 `--gist "更正后的事实"` 写明正确内容。请导入到新库：已在日常使用的库会被拒绝，除非加上 `--after-use`。切换到新配置由你自己操作，旧配置保持原样。

## 已知限制

这是 beta。用个人数据之前请先读[已知限制](known-limitations.md)：实时对话的脱敏不遮蔽邮箱、IP、手机号、账号和用户名；别人的事实会存成你的；"谈别人"的判断会漏；词干只支持英文。

## 查看和遗忘

```sh
npx valise --db "$VALISE_DB" inspect items
npx valise --db "$VALISE_DB" inspect injections --limit 5
```

从 `inspect items` 找到条目 ID。忘掉和删除是两回事：

```sh
npx valise --db "$VALISE_DB" forget item "ITEM_ID"   # warm：放进笔记本；careful/light：删除
npx valise --db "$VALISE_DB" notebook                # 看忘掉了什么；notebook restore ID 原样找回
npx valise --db "$VALISE_DB" delete item "ITEM_ID"   # 彻底删除，连同那一轮助理的回复
```

`warm` 下忘掉的记忆不再给助理看、不再被整理、搜不到，但留在只有你能打开的笔记本里，`notebook restore` 能原样找回。`delete`（以及 `notebook delete`）是彻底删除：先列出要删的内容并询问，连同来源消息和那几轮助理的回复一起删。对助理说"忘掉"时同样按预设处理：`warm` 直接放进笔记本；你说"删除"，或者用 `careful`/`light` 时，助理会先给你看预览，等你回复"确认删除"。

遗忘操作覆盖 ValiseMemo 的原生存储。宿主的对话转录、手动导出和其他独立副本有各自的管理路径。

## 目录和评测

| 目录 | 用途 |
| --- | --- |
| [`packages/core/`](../../packages/core/) 和 [`packages/prompts/`](../../packages/prompts/) | 记忆主体、核心单测、运行时编译模板和示例 |
| [`packages/claude-code/`](../../packages/claude-code/)、[`packages/hermes/`](../../packages/hermes/) | 各 harness 的接入插件 |
| `eval/`（在私有实验仓库，不在本仓库） | 测试架、合成用例和结构化实测证据 |
| [`docs/`](../) | 人类使用说明、设计与测试报告 |

[测试报告](../testing/report.md)可以回查题目、判分、计量和删除结果。结构化证据索引（见私有实验仓库 `eval/results/index.json`）按运行保存数据，[归档说明](../testing/evidence.md)记录后续追加方式。

## 许可

ValiseMemo 以 [GNU Affero 通用公共许可证 3.0（仅此版本）](../../LICENSE)（`AGPL-3.0-only`）发布。如果你修改后通过网络向他人提供服务，需要向他们提供源代码。

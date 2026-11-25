# ValiseMemo 中文说明

[English README](../../README.md) · [设计索引](../README.md) · [测试报告](../testing/report.md) · [已知限制](known-limitations.md) · [变更记录](../../CHANGELOG.md)

ValiseMemo 是给个人助理和伴侣型 Agent 使用的长期记忆层。它记录对话，将有依据的事实、偏好和边界编译成记忆，并为每一轮选择要放入上下文的内容。SQLite 保存记录、记忆证据和注入日志，可以通过 CLI 查看、调整可见性和遗忘。当前是 beta（`0.1.0-beta.1`）。

## 安装

需要 Node.js 24 或以上、npm，以及一个宿主（Claude Code、Hermes 或 Pi）。Hermes 需要已装好的 Hermes（它自己的 Python 环境）和一个用来整理记忆的模型端点。包没有发布到仓库，宿主直接从这份检出里加载，装好后请不要移动它。

```sh
git clone <本仓库地址> ValiseMemo
cd ValiseMemo
npm ci
npx valise doctor
```

`valise doctor` 在你配置任何东西之前检查这台机器：Node 版本、`node:sqlite`、一个临时服务能否启动和停止。每项显示 `PASS`、`WARN`、`FAIL` 或 `SKIP`，失败时给一行修复提示，从不打印密钥，有失败时退出码为 1。加上 `--db <库路径>` 或 `--profile <Hermes 配置目录>`，还会检查 `valise.json`、整理密钥的变量名（只看名字）、嵌入服务，以及 Hermes 的绑定入口、模式和是否被"影子"扣住。`npx valise --help` 列出全部命令。

## 默认值

下面是这个版本的默认值。每一项都能在 `valise.json`（和库放在一起）里改，或用 `valise privacy set` 改，没有隐藏设置。

| 设置 | 默认 | 代价 |
| --- | --- | --- |
| 整理模型 | 关，直到设置 `compile.base_url`、`compile.model` 和 `compile.api_key_env` | 之前新事实只存成原文，不会被召回。记忆的代价是每批一次模型调用 |
| `privacy_mode`（级别 `standard`） | `balanced` | 健康、金钱、亲密关系、心理创伤存为私密，其余开放。类别由整理模型判断，会有误判 |
| `privacy.main_policy` | `care` | 话题相关时带出私密记忆，另有一小块常驻关照区放已确认的健康、创伤、边界和指令类条目。最贴心；有时不需要也会出现 |
| `compile.use` | `true` | 每批多一次调用，判断回答实际用了哪些记忆。设为 `false` 可关，之后有用的记忆不再被学着提权 |
| `compile.cues` | `true` | 每批多一次调用，给开放条目写"什么时候用得上"的线索，让相关请求找到它们。云端路由下私密条目不生成线索，只能靠自己的文字被找到。设为 `false` 可关 |
| 关照区预算 | 150 token | 更大能覆盖更多私密条目，更小会漏掉一些 |
| 画像预算 | 800 token | 会话开头的常驻画像 |
| 每轮预算 | 1500 token（常驻指令最多占 300） | 每轮的召回和提示 |
| `compile_min_turns`、空闲整理、空闲退出 | 2 个用户回合、120 秒、600 秒 | 整理等对话停顿；服务空闲后退出 |
| 向量召回 | 关（在 `valise.json` 加 `embedding` 块开启） | 关时只有字面召回。开启后本地模型做嵌入，需要装了 torch 的 Python |
| `agents.hermes.model_location` | `cloud` | 云端模型看不到私密段；只有 Hermes 的模型确实在本机时才改成 `local` |

三个隐私开关的完整说明见[契约 09 §9.8](../09_contract.md)。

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

`setup` 会问整理模型的 `base_url`（HTTPS，或回环地址的 HTTP）、`model` 和**存放密钥的环境变量名**。密钥本身不写进任何文件，请放进那个变量里（在环境中，或 Hermes 的 `.env` 里）；插件只把这一个变量传给服务。其余服务设置（预算、`embedding`、`timezone`、`compile.use`、`compile.cues`、`agents.hermes.model_location`）都在 `valisememo/valise.json` 里，不在 `config.yaml`。

影子模式下，即使设了整理路由，也不会有任何内容发给整理模型：只要有影子宿主存在未整理的回合，服务就扣住批量整理、线索和使用判断，`valise status` 会显示 `compile held`。

**4. 检查：**

```sh
npx valise doctor --profile "$VALISE_PROFILE"
npx valise --db "$VALISE_PROFILE/valisememo/memory.db" status
/绝对路径/hermes-agent/venv/bin/python -B packages/hermes/verify_installed.py /绝对路径/hermes-agent
```

- `doctor --profile` 检查机器、`valise.json`、整理密钥变量（只看名字）、嵌入设置、插件链接、绑定的入口、模式，以及库是否在影子里被扣住。启动 Hermes 之前先把每个 `FAIL` 修好。
- `status` 显示库、整理路由、隐私级别，以及一行 `host: hermes`（入口、模式、会话和回合数）。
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
valise setup                             # 整理模型和隐私级别（在终端里回答问题）
claude --plugin-dir "$PWD/packages/claude-code"
valise doctor --db "$VALISE_STORE" && valise status
```

密钥只通过环境变量传递，服务读的是启动 Claude Code 那个环境。服务失败时 Claude Code 照常继续，不带记忆，不会阻塞回合。

## 在 Pi 中使用

Pi 用与 Claude Code 相同的 `valised` 服务和库。先按上面的方式设好库、`valise` 命令和整理模型，再加载扩展：

```sh
pi -e "$PWD/packages/pi/index.ts"
```

扩展读取 `VALISE_STORE`（或 `VALISE_DB`），把画像加进 Pi 的系统提示，把每轮记忆放在最后一条消息里，并记录助理回复和工具结果；整理由服务用 `valise.json` 里的整理模型在后台做，不用 Pi 自己的模型。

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

从 `inspect items` 找到条目 ID，再查看并确认遗忘操作。

```sh
npx valise --db "$VALISE_DB" forget item "ITEM_ID"
```

遗忘操作覆盖 ValiseMemo 的原生存储。Pi 的对话转录、手动导出和其他独立副本有各自的管理路径。

## 目录和评测

| 目录 | 用途 |
| --- | --- |
| [`packages/core/`](../../packages/core/) 和 [`packages/prompts/`](../../packages/prompts/) | 记忆主体、核心单测、运行时编译模板和示例 |
| [`packages/claude-code/`](../../packages/claude-code/)、[`packages/hermes/`](../../packages/hermes/)、[`packages/pi/`](../../packages/pi/) | 各 harness 的接入插件 |
| `eval/`（在私有实验仓库，不在本仓库） | 测试架、合成用例和结构化实测证据 |
| [`docs/`](../) | 人类使用说明、设计与测试报告 |

[测试报告](../testing/report.md)可以回查题目、判分、计量和删除结果。结构化证据索引（见私有实验仓库 `eval/results/index.json`）按运行保存数据，[归档说明](../testing/evidence.md)记录后续追加方式。

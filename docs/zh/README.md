# ValiseMemo 中文说明

[English README](../../README.md) · [设计索引](../README.md) · [测试报告](../testing/report.md)

ValiseMemo 是给个人助理和伴侣型 Agent 使用的长期记忆层。它记录对话，将有依据的事实、偏好和边界编译成记忆，并为每一轮选择要放入上下文的内容。SQLite 保存记录、记忆证据和注入日志，可以通过 CLI 查看、调整可见性和遗忘。

## 在 Hermes 中试用

已有 Hermes 的用户，从[隔离配置和自检](../hermes-experience.md#试用配置)开始，命令是 `npx valise hermes init --profile-dir <新目录>`。插件接的是与 Claude Code 相同的记忆服务，一个 Telegram 私聊和同一配置的 Hermes CLI 共用一个记忆库。在 Telegram 说一次无害的长期偏好，再开一个 CLI 会话，第一问就检查它能不能用上。指南里有配置拆分（`config.yaml` 只放宿主绑定，其余在 `valise.json`）、检查和回退步骤。与 Claude Code 共用一个库可行，但不是默认。

模型请求的去向取决于供应商和隐私配置。使用个人数据前，先查看[隐私设计](../06_privacy_security.md)。

## 在 Pi 中做回归验证

安装 Node.js 24 或以上版本，在 Pi 中配置可用的模型。下面的 `eval/harnesses/pi` 启动器在私有实验仓库里，本仓库不含；在实验仓库根目录执行以下命令，用独立的数据库和转录目录开始。

```sh
npm ci --prefix eval/harnesses/pi
scratch=$(mktemp -d)
export VALISE_DB="$scratch/memory.db"
export VALISE_PI_SESSIONS="$scratch/pi-sessions"
bash eval/harnesses/pi/run.sh --model provider/model
```

把 `provider/model` 替换成 Pi 已配置的模型。启动器显式加载实验系统提示和 ValiseMemo 适配器。结束 Pi 会话后再查看库，让待处理的编译有机会完成。

## 从当前代理迁移

当前使用的代理可以把自己的历史交给新的 ValiseMemo 库。把 `packages/core/skills/migrate/SKILL.md` 里的技能交给它（`valise migrate skill-path` 会打印路径）。代理导出对话、记忆文件和已知的记忆失误，再用 `valise migrate pack` 打包。打包按固定规则脱敏：邮箱、IP、电话、账号、用户名、密钥和令牌。这一步不调用模型。

```sh
node packages/core/src/control/valise.ts --db "$VALISE_DB" migrate import ./export --dry-run
node packages/core/src/control/valise.ts --db "$VALISE_DB" migrate import ./export --confirm TOKEN
node packages/core/src/control/valise.ts --db "$VALISE_DB" migrate verify
```

试运行会打印条数、脱敏命中、预计的编译调用次数和一个确认码。正式导入需要这个确认码，或者 `valise.json` 里的 `migrate.max_calls` 足以覆盖预计次数。对话会成为原始记录，保留原来的时间，并像正常对话一样在后台编译。严格隐私模式配合云端模型时，敏感记录照样会被扣住。重复导入不会新增内容。记忆文件和失误记录只进入 intake，审阅之前既不会被召回，也不会被编译：

```sh
node packages/core/src/control/valise.ts --db "$VALISE_DB" intake list --conflicts-only
node packages/core/src/control/valise.ts --db "$VALISE_DB" intake accept INTAKE_ID
node packages/core/src/control/valise.ts --db "$VALISE_DB" intake reject INTAKE_ID
```

`--conflicts-only` 会隐藏已编译条目已经覆盖的内容。接受失误记录时要用 `--gist "更正后的事实"` 写明正确内容。请导入到新库：已在日常使用的库会被拒绝，除非加上 `--after-use`。切换到新配置由你自己操作，旧配置保持原样。

## 查看和遗忘

```sh
node packages/core/src/control/valise.ts --db "$VALISE_DB" inspect items
node packages/core/src/control/valise.ts --db "$VALISE_DB" inspect injections --limit 5
```

从 `inspect items` 找到条目 ID，再查看并确认遗忘操作。

```sh
node packages/core/src/control/valise.ts --db "$VALISE_DB" forget item "ITEM_ID"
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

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

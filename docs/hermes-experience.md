# Hermes 记忆体验重构

> 状态（2026-11-24，HERMES-V2）：Hermes 插件已改接 v2 守护进程 `valised`，`worker.ts` 及插件自带的整理循环已删除。插件通过 Unix 套接字直连服务，与 Claude Code 共用同一套轮前处理、批量整理、关照区、`main_policy`、使用判断和向量通道。入口为一个 Telegram 私聊加同一配置的 Hermes CLI，两者共用一个记忆库。下文的产品决策和体验约定仍然有效，「试用配置」一节已按新结构重写。

## 产品决策

Hermes／Telegram 是日常体验宿主，Pi 留作回归。试用配置里 ValiseMemo 提供长期记忆，Hermes 保留当前会话、模型、技能和工具。试用停用原生 `MEMORY.md`、`USER.md` 的读写与注入，以及 `session_search`。原生文件保留。本机 Hermes 用隔离配置验收。日常网关及 Telegram 机器人由作者后续配置，日常流量开启真实注入后才计入两周实测。

SQLite 保留经凭证打码的原始账本、条目和来源。凭证只允许引用。画像在逻辑会话内冻结，动态块只进入当前模型请求。明确指令当轮生效。压缩前先落盘，切分续接卡承接未完成目标、下一步及有效指令，原文通过工具按需查看。

新编译采用同一条目流，以主题、条件和来源召回，沿用旧字段读历史库。停止维护数据库人设与采集区，人设走静态宿主提示。冻结 CLI、遗忘、打码、审计与隐私控制面的扩充。近期不推进多宿主抽象、多代理回流或 PostgreSQL。

## 实施约定

- Hermes 使用请求副本注入。保持系统画像前缀稳定，检查工具循环、重试和压缩后的请求与持久化历史。短时影子模式用于核实捕获管道。
- 中文字词 FTS5 和本地嵌入共同生成候选。重排可空召回，保留可见性、预算和画像去重。先在 dev 校准，冻结参数后跑 holdout。
- 高强度编译后台批量运行。一次模型调用输出带来源的新增与版本变更及可选画像。事务提交后推进水位。保留决定、理由和适用条件。低置信度条目可在动态块中自然试探；只有已确认的长期内容入画像。
- 自然纠正用用户当轮原话定位已注入的条目。明确推翻停止沿用并保留历史链。临时例外只覆盖当前任务。无法唯一定位时向用户简短确认。原文回查与遗忘经宿主工具调用现有核心，遵守可见性与模型位置。

## 试用配置

**安装。** 需要已有 Hermes 和 Node.js 24 或以上版本。在 ValiseMemo 仓库根目录运行以下命令，并把路径换成一个新的试用目录。目录必须为空。`init` 只写这个目录，遇到已有内容即退出。

```sh
VALISE_PROFILE=/absolute/path/to/new-test-profile
npx valise hermes init --profile-dir "$VALISE_PROFILE"
npx valise --db "$VALISE_PROFILE/valisememo/memory.db" setup
```

`init` 写入以下三项：

- `config.yaml`（来自[配置模板](../packages/hermes/profile-overlay.yaml)）；
- 服务设置 `valisememo/valise.json`；
- 插件链接。

`setup` 设置整理路由和隐私级别，与 Claude Code 相同。配置分两处：

- `config.yaml` 的 `valisememo:` 只放宿主绑定：
  - `mode`：`shadow` 只收集，`active` 注入记忆并提供记忆工具；
  - 私聊和发送者 ID `telegram.chat_id`、`telegram.user_id`；
  - `cli`：本配置的 Hermes CLI 是否共用记忆，默认开启；
  - 可选的 `store`、`node`、`calendar_read_tool`。
- 其余设置都在 `valise.json`：
  - 整理路由；
  - `privacy.main_policy`；
  - 预算；
  - `embedding`（替代旧的 `embeddings_url` 与 `sqlite_vec_path`）；
  - `timezone`；
  - `compile.use`；
  - `agents.hermes.model_location`（默认 `cloud`，只有 Hermes 自己的模型跑在本机时才设 `local`）。

密钥只放进 `api_key_env` 指定的环境变量，插件只把这一个变量传给服务。

shadow 期间即使设了整理路由，也不会有任何内容发给整理模型：只要处于 shadow 的宿主还有未整理的轮次，服务就暂停批量整理、检索线索和使用判断，`valise status` 显示 `compile held`。切到 `active` 后，shadow 期间收集的轮次从那时起照常整理。

**共用一个库。** 让 Hermes 和 Claude Code 共用一个库是可行的，但不是默认：把 `valisememo.store` 设为 Claude Code 记忆库的绝对路径即可。

**检查。** `status` 显示以下信息：

- 记忆库、整理路由和隐私级别；
- 一行 `host: hermes`，列出已绑定的入口、模式、会话数和用户轮数。

`verify_installed.py` 用临时配置、本机桩模型和合成消息检查已安装的 Hermes，不发真实模型请求，可以在接入 Telegram 之前运行。

```sh
HERMES_SOURCE=/absolute/path/to/hermes-agent
npx valise --db "$VALISE_PROFILE/valisememo/memory.db" status
"$HERMES_SOURCE/venv/bin/python" -B packages/hermes/verify_installed.py "$HERMES_SOURCE"
```

**启用。** 准备好测试机器人后：

1. 填入自己的 Telegram ID，把 `mode` 切到 `active`。
2. 启动时明确选中试用目录，例如 `HERMES_HOME="$VALISE_PROFILE" hermes gateway run`，CLI 则用 `HERMES_HOME="$VALISE_PROFILE" hermes`。
3. 在 Telegram 说一句无害的长期偏好，再开一个新的 CLI 会话，第一问就核实能否用上。

**换 ID。** 库会记住第一次看到的入口列表。换了 Telegram ID 后，新 ID 的轮次会被拒绝，Hermes 记一条警告，库不变。确认要换时运行：

```sh
npx valise hermes bind --profile-dir "$VALISE_PROFILE" --entry telegram:<chat_id>:<user_id> --entry cli
```

**回退。** 切回原 Hermes 配置即可。试用库 `valisememo/memory.db` 和 `valisememo/schedule.md` 留在试用目录。HERMES-V2 之前的试用库 `valisememo.sqlite` 和 `config.yaml` 里的旧设置，新插件都不再读取，需要新建试用配置。

**日历。** 本机 Hermes 没接日历时，日程直接用 `schedule.md`。已有日历读取工具且能返回规定格式时，可用 `valisememo.calendar_read_tool` 指定该工具。ValiseMemo 根据同一轮的真实工具结果核对日期、冲突和唯一事件，日历修改仍由已有工具执行。日历回执格式与本机验收见私有实验仓库 `handoff/reports/H-reliability-3.md`。

## 下一轮体验约定

- 明确说要长期记住的事在当轮写入，成功后才向用户确认。普通聊天仍由后台整理。后台按用户说了几轮判断何时整理，工具日志不会挤掉这些轮次。超时或限流后自动重试，待整理的原话与进度保存在本地。
- 助手刚引用过唯一一条相关记忆时，「不对，是周五」就够了。纯否定停止沿用旧值。用户只改这次时，常规安排照旧。多个目标都说得通时，只问指的是哪一件事。
- 「忘掉排练地址」让相关记忆及旧版本退出回答、画像、原文回查和后续整理，同一句里的「喝茶不要糖」仍然可用。明确要求删掉原话时才尝试物理删除。如果删除原话会牵连其他信息，先让用户确认影响。宿主自己的聊天历史由 Hermes 管理。
- 日程按消息时间和 Hermes 时区换算为具体日期，一周从周一开始。有日历时先查日历，无日历时从同一份可手工编辑的 `schedule.md` 读取。常规安排和改期分表保存。首次记录「明天下午三点去复诊」这类独立安排时会追加单次日程表。普通陈述只写本地。同一个日程在日历还显示旧时间时，以用户刚确认的时间为准，并提醒日历尚未更新。只有用户明确要求改日历且事件唯一，才允许调用已有日历的修改工具。
- 私密记忆在进入模型请求前先核对对象和用途。问别人、翻译或编辑引用材料时，不附带用户自己的私事。需要精确回答但对象还不确定时，问一句即可。

## 验收

隔离配置先通过跨会话改期、原文回查、自然遗忘、长会话续接。实际请求不得重复动态块或夹带第二份长期记忆。日常切换若出现动态回流、双份注入或压缩丢记录，回退原配置，修复复验后重新计时。

两周只记录三种体感失败。漏用已有且明确相关的记忆每十次机会至少两次；无关旧事扰乱任务两次或无关私事进入答复一次；临时例外跨任务延续一次或同一纠正需要说第二次。记录分子和机会数，机会不足时保留原始计数。运行期间用户照常聊天。

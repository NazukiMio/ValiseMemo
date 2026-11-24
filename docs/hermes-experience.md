# Hermes 记忆体验重构

> 状态（2026-11-24）：本文描述 Hermes 插件**当前的实现**：插件自起 Node 子进程 `packages/hermes/worker.ts`，走 v1 的 `hooks.ts` 轮前处理和批量整理，不经过 v2 守护进程 `valised`。所以关照区、`main_policy`、使用判断、检索线索、v2 向量通道这些 v2 功能，Hermes 目前用不上。beta 计划的 HERMES-V2 会把插件改接守护进程并删除 `worker.ts`，届时本文会重写。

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

已有 Hermes 和 Node.js 24 或以上版本时，在 ValiseMemo 仓库根目录运行以下命令。将两个路径换成本机 Hermes 源码目录和一个新的试用目录。`init` 写入模板和插件链接，遇到已有配置时会退出。

```sh
HERMES_SOURCE=/absolute/path/to/hermes-agent
VALISE_PROFILE=/absolute/path/to/new-test-profile
"$HERMES_SOURCE/venv/bin/python" packages/hermes/trial.py init "$VALISE_PROFILE"
```

在试用目录的 `config.yaml` 设置 Hermes 时区、本机嵌入端点、`sqlite-vec` 路径及一条支持高推理强度的整理路由。密钥以环境变量提供。需要添加常用工具时，合并现有 Telegram 工具列表并保留 `context_engine`。模板已关掉 Hermes 原生长期记忆和 `session_search`。 [配置模板](../packages/hermes/profile-overlay.yaml) · 本机中文嵌入的资产与启动命令（见私有实验仓库 `handoff/reports/H-experience-2.md#runtime-and-verification`）

```sh
"$HERMES_SOURCE/venv/bin/python" packages/hermes/trial.py status "$VALISE_PROFILE"
"$HERMES_SOURCE/venv/bin/python" packages/hermes/trial.py verify "$HERMES_SOURCE" \
  --embeddings http://127.0.0.1:<端口>/v1/embeddings \
  --sqlite-vec /absolute/path/to/vec0.dylib
```

`status` 检查这份配置是只收集、等待处理、遇到依赖问题，还是已经走通一次跨会话记忆。`verify` 用临时配置和合成消息检查已安装的 Hermes，可以在接入 Telegram 之前运行。准备好测试机器人后，在试用配置填入自己的私聊和发送者 ID，并将 `valisememo.mode` 切到 `active`。启动测试网关时明确选中这个试用目录，例如 `HERMES_HOME="$VALISE_PROFILE" hermes gateway run`。用一句无害的长期偏好，在新会话第一问核实记忆。回退时切回原 Hermes 配置即可。试用库和 `schedule.md` 留在试用目录。

本机 Hermes 没接日历时，日程直接使用 `schedule.md`。已有日历读取工具且能返回规定格式时，可用 `valisememo.calendar_read_tool` 指定该工具。ValiseMemo 根据同一轮的真实工具结果核对日期、冲突与唯一事件，日历修改仍由已有工具执行。 日历回执格式与本机验收（见私有实验仓库 `handoff/reports/H-reliability-3.md`）

## 下一轮体验约定

- 明确说要长期记住的事在当轮写入，成功后才向用户确认。普通聊天仍由后台整理。后台按用户说了几轮判断何时整理，工具日志不会挤掉这些轮次。超时或限流后自动重试，待整理的原话与进度保存在本地。
- 助手刚引用过唯一一条相关记忆时，「不对，是周五」就够了。纯否定停止沿用旧值。用户只改这次时，常规安排照旧。多个目标都说得通时，只问指的是哪一件事。
- 「忘掉排练地址」让相关记忆及旧版本退出回答、画像、原文回查和后续整理，同一句里的「喝茶不要糖」仍然可用。明确要求删掉原话时才尝试物理删除。如果删除原话会牵连其他信息，先让用户确认影响。宿主自己的聊天历史由 Hermes 管理。
- 日程按消息时间和 Hermes 时区换算为具体日期，一周从周一开始。有日历时先查日历，无日历时从同一份可手工编辑的 `schedule.md` 读取。常规安排和改期分表保存。首次记录「明天下午三点去复诊」这类独立安排时会追加单次日程表。普通陈述只写本地。同一个日程在日历还显示旧时间时，以用户刚确认的时间为准，并提醒日历尚未更新。只有用户明确要求改日历且事件唯一，才允许调用已有日历的修改工具。
- 私密记忆在进入模型请求前先核对对象和用途。问别人、翻译或编辑引用材料时，不附带用户自己的私事。需要精确回答但对象还不确定时，问一句即可。

## 验收

隔离配置先通过跨会话改期、原文回查、自然遗忘、长会话续接。实际请求不得重复动态块或夹带第二份长期记忆。日常切换若出现动态回流、双份注入或压缩丢记录，回退原配置，修复复验后重新计时。

两周只记录三种体感失败。漏用已有且明确相关的记忆每十次机会至少两次；无关旧事扰乱任务两次或无关私事进入答复一次；临时例外跨任务延续一次或同一纠正需要说第二次。记录分子和机会数，机会不足时保留原始计数。运行期间用户照常聊天。

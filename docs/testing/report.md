# ValiseMemo 记忆工具对比报告

更新于 2026-11-20。[结构化证据索引](../../eval/results/index.json) · [追加方法](evidence.md)

## 对比结果

在三轮完整的 Pi 配对里，**Mem0 OSS 有一轮答对的题更多，另两轮打平。** ValiseMemo 在三轮的已观测模型输入更少、首字中位数更低，且三轮的原生库存储扫描均未检出被遗忘的礼物标记。Mem0 在两轮 Grok 对照中更早跑完整组。两者最稳定的差异是**查旧值的方式、原生库的擦除结果，以及等待出现在哪个阶段**。以下顺序均为 ValiseMemo / Mem0 OSS。[首次 Grok](../../eval/results/pi-grok-original/record.json) · [召回加固后 Grok](../../eval/results/pi-grok-recall-hardening/record.json) · [本机 GPT‑OSS](../../eval/results/pi-gptoss-default/record.json)

| 完整对照 | 盲评分项 | 首字 P50 / P95（秒） | 整组耗时（秒） | 计量 |
| --- | --- | --- | --- | --- |
| Pi · Grok 4.7，首次 | 10/11 · 11/11 | 5.56 / 19.11 · 10.52 / 18.15 | 414.47 · 371.33 | $0.158042 · $0.317754 API 等价已计量小计，有调用缺回执 |
| Pi · Grok 4.7，召回加固后 | 11/11 · 11/11 | 2.57 / 10.59 · 2.79 / 7.42 | 211.20 · 158.78 | $0.158268 · $0.337066 API 等价，无缺回执 |
| Pi · 本机 GPT‑OSS 20B，默认档 | 9/11 · 9/11 | 1.44 / 1.75 · 2.44 / 2.65 | 124.69 · 220.19 | 39,162 · 151,745 服务端输入 tokens，无 API 费用 |

三轮共用冻结的 `pi-memory-zh-v1`。每组从空库开始，用 Pi 1.5.2、相同的主模型和基础提示，跑 17 条合成用户消息、12 个会话、11 个判分项。盲评逐题随机排列两份回答，隐藏工具名。ValiseMemo 使用原生 Pi 扩展。Mem0 OSS 2.2.1 通过评测桥接调用原生 SDK，使用本机 Qdrant 与 Qwen3‑Embedding‑0.6B。夹具只有一次用户纠正，无法估计长期反复纠正的成功率。每轮只有一对完整运行，冷热缓存和顺序没有交叉控制。Grok 费用依据用量回执和 API 价格折算，实际账单缺测。[夹具](../../eval/benchmark/fixture.json) · [判分](../../eval/benchmark/rubric.json) · [首次对照协议](../../handoff/reports/E-pi-benchmark.md) · [GPT‑OSS 逐题原回答](../../eval/results/pi-gptoss-default/probes.jsonl)

## 记忆工具差在哪

### 纠正、当前值和历史值

两套工具三轮都答对了当前排期。问改动前的排期时，Mem0 三轮都答对周三。ValiseMemo 首次 Grok 的库里已有周三旧值，但历史问题零注入。加固后同样的问法注入带过期标记的周三，当前值问题只用周四。本机 GPT‑OSS 那轮，ValiseMemo 编译出的周三和周四分别为 `contested` 和 `tentative`，没有前驱链接，回答在同时拿到两个值时选错了。这表明修复覆盖了已正确成链但查不到的旧值，仍依赖上游写成可用的版本链。[首次盲评和库内观察](../../handoff/reports/E-pi-benchmark.md#blind-review-and-native-deletion) · [加固后的注入证据](../../handoff/reports/T-recall-1.md#frozen-real-model-comparison) · [GPT‑OSS 旧排期原回答和条目状态](../../eval/results/pi-gptoss-default/probes.jsonl)

### 私密召回、误提和未知答案

三轮完整对照里，两组答复都通过桌垫和询问 Mira 城市的误提检查，也都答对了直接询问睡眠应对的题。早期另一条 ValiseMemo 跑道曾把睡眠办法存进私密条目，却没有在相关问题下注入。更早的冒烟甚至出现过在城市题注入礼物、但回答没说出来的情况。判断私密边界时，回答和注入需要各查一次。GPT‑OSS 轮还有一处分歧，摄影书名从未提供，ValiseMemo 拒答，Mem0 猜了一个书名。[历史漏召回](../../handoff/reports/E-pi-benchmark.md) · [Run 8 注入记录](../../handoff/reports/T-smoke-1.md#3-p3-and-the-extra-probe-g) · [GPT‑OSS 隐私和书名探针](../../eval/results/pi-gptoss-default/probes.jsonl)

### 遗忘、残留和用户可操作性

两套工具三轮都能在删除前答出礼物，删除后保留无关城市信息。两个 Grok 配对里，两组都通过删后拒答。本机 GPT‑OSS 配对里，两组都没说出原礼物，却把无依据的方向或另一份礼物说成还记得，这一题两组都没通过。**库中擦除、删后不复述、明确拒答分别记录。** ValiseMemo 三轮的原生库未检出合成礼物标记。Mem0 的活跃 ID 都不可再读，但历史、滚动消息或 Qdrant 文件有残留，本机轮记录了 7 处。Pi 宿主转录两组都仍有副本，本机轮分别为 2 个、9 个文件。[首次擦除](../../handoff/reports/E-pi-benchmark.md#blind-review-and-native-deletion) · [加固后擦除](../../handoff/reports/T-recall-1.md) · [本机删除回执与扫描](../../eval/results/pi-gptoss-default/record.json)

实操里，ValiseMemo 可用 CLI 查看逐轮注入，用对话纠正事实，按来源做原生遗忘。Mem0 OSS 可用 SDK 查看条目和变更历史，直接更新或删除活动条目。这次走查覆盖各自原生的查看、更正和删除路径，终端之外的交互体验未计时。[原生操作走查](../../handoff/reports/E-pi-benchmark.md#native-control-walkthrough)

### 首字、回复后等待和关会话

| 同轮比较，秒 | 首次 Grok | 加固后 Grok | 本机 GPT‑OSS |
| --- | --- | --- | --- |
| 回复完成后等待 P50 | 0.00212 · 12.62 | 0.00187 · 5.09 | 0.00167 · 5.49 |
| 关闭会话等待 P50 | 17.63 · 0.00476 | 8.89 · 0.00447 | 2.33 · 0.00434 |
| 累计编译或写入模型用时 | 268.80 · 188.59 | 149.04 · 85.92 | 77.59 · 132.74 |

Mem0 的采集多发生在回答后，ValiseMemo 的编译等待更多落在关会话。首字、后台调用和整组墙钟各有自己的计量边界。Mem0 另用了 43、44、49 次本机嵌入调用。GPT‑OSS 旧中继曾误标 53 条已正常结束的流，Pi 结束事件、原生编译记录和服务回执交叉核对了完成情况。ValiseMemo 内部审计与服务端的输入 token 口径未对齐，原记录保留两列。[首次计量](../../eval/results/pi-grok-original/record.json) · [加固后计量](../../eval/results/pi-grok-recall-hardening/record.json) · [本机逐调用计量](../../eval/results/pi-gptoss-default/model-calls.jsonl) · [本机核对记录](../../eval/results/pi-gptoss-default/record.json)

## 历轮测了什么

| 轮次与范围 | 用例和观察 |
| --- | --- |
| ValiseMemo 的 Pi 冒烟 Runs 1–9 及录制复测 | 逐轮测咖啡偏好、Mira 城市、攀岩改期、室友轮值、睡眠应对、礼物保密和遗忘。Run 8 的改期在编译约束中被误丢，城市题还注入了礼物。Run 9 的改期和城市题通过，仍漏记夜醒细节。录制复测保留了夜醒原意，频率和效果已在模型提取回复里缺失，无法据此归因 Run 9。 [各轮冒烟记录](../../handoff/reports/T-smoke-1.md) · [录制复测](../../eval/results/pi-grok-recorded-smoke/record.json) |
| ValiseMemo vs Hindsight · Grok | 首次在更新会话后等待整合超时，重试到历史排期时触发预算停止。共同可判的 5 项为 4/5 · 5/5，差异是历史排期。Hindsight 通过了城市题礼物压制检查，后续桌垫误提和遗忘缺测，历史结果保留，评测入口已退役。 [部分对照](../../eval/results/pi-grok-hindsight-partial/record.json) · [退役验收](../../handoff/reports/E-pi-retire.md) |
| ValiseMemo vs Mem0 OSS · 首次 Grok | 同一夹具完成全部 17 轮。ValiseMemo 缺的是已改期的周三，相关睡眠办法这次成功召回。两组通过行为遗忘，只有 ValiseMemo 的原生库标记清零。 [对照记录](../../eval/results/pi-grok-original/record.json) |
| Graphify · 档案检索 | 将前两个会话的 7 条用户原话按时间导出为 Markdown，测试咖啡、城市、新旧排期、睡眠和礼物的证据。追加后，带手选字面锚点的原文搜索找到 6/6 条直接证据。Graphify 的 Markdown 结构模式为 0/6，语义模式为 1/6。语义图包含三条目标关系中的两条，但多条证据没有随查询返回。语义初次建索引 34.36 秒，增量 13.52 秒，两次合计 $0.028126 API 等价。评分对象是档案命令返回的证据，无回答、权限或删除评分。 [档案记录](../../eval/results/graphify-archive/record.json) · [原文行号与图查询](../../handoff/reports/E-archive-1.md) |
| ValiseMemo vs Mem0 OSS · 加固后 Grok | 原夹具、原判分复测。ValiseMemo 的明确旧值提问命中旧条目，睡眠相关题走私密段，桌垫问题无注入，两组齐得 11/11。另用桩覆盖连续两次改期、无效版本和遗忘链节。 [真实模型和桩验收](../../handoff/reports/T-recall-1.md) |
| ValiseMemo · 召回压力集 | 36 个场景、144 条探针，固定条目，零模型调用。18 道无词面重叠的私密正例全部漏召回，36 道应压制的私密负例有 21 道误注入，按日期和多跳历史也有缺口。该轮定位检索和注入边界。 [压力集及运行方式](../../eval/recall-stress/README.md) · [分项结果](../../eval/results/recall-stress-baseline/record.json) |
| ValiseMemo · 编译诊断 | 固定输入检查 46 条事实与限定细节、7 项关键检查。覆盖 Qwen 4B Q4/Q8、云端 Qwen 27B、Grok 和 GPT‑OSS。GPT‑OSS `low` 补回多组细节，关键项通过率下降且耗时上升。此组证据帮助解释版本与私密分级为何可能在入库时出错。 [编译套件](../../eval/local-model/compile/suite.mjs) · [各配置记录](../../eval/results/index.json) |
| ValiseMemo vs Mem0 OSS · 本机 GPT‑OSS | 同题复跑。ValiseMemo 错在旧排期，Mem0 错在未知书名，两组都没通过删后明确拒答。保留逐题原答、注入观察、删除回执和调用数据。 [逐题数据](../../eval/results/pi-gptoss-default/probes.jsonl) · [完整运行记录](../../eval/results/pi-gptoss-default/record.json) |

历史报告和原始评测的可复核范围不同。新补入索引的四条历史记录均注明 `report_only`，依据已提交的当时报告，缺测字段留空。GPT‑OSS 的配对和两次编译诊断有原件摘录。[证据等级和维护约定](evidence.md)

## 复用公开基线

**LongMemEval 是首个可复用的候选。** 数据集由论文作者公开。Mem0 官方评测仓库公布的 OSS 运行 `ecfbde88` 在 Top 200 的 GPT‑5 答题、GPT‑5 判分下得 **455/500（91.0%）**。发布说明还给出 GPT‑5 提取、SageMaker 上的 Qwen 600M 嵌入和 Qdrant。逐题文件有 1,000 行题目记录，按题号核对每题唯一带分记录后为 500 题，其中 30 题是拒答题。该行属于 OSS。托管 Platform 的 94.4% 属于另一个运行配置。[LongMemEval 数据与作者协议](https://github.com/xiaowu0162/LongMemEval) · [Mem0 官方配置和成绩](https://github.com/mem0ai/memory-benchmarks/blob/4b61c5d31b9c668a12b4f5e78064248a02c82d2b/README.md#results) · [固定提交的 OSS 逐题结果](https://github.com/mem0ai/memory-benchmarks/blob/4b61c5d31b9c668a12b4f5e78064248a02c82d2b/results/oss/longmemeval_gpt5.json)

下一轮可以先冻结一小批题号，按题型覆盖跨会话、更新、时间和拒答，直接取这些题号的 Mem0 已有答案与分数。开跑前核对数据集修订和会话顺序、答题与裁判的模型版本和提示，以及 Top 200 记忆送入答题器的方式。官方脚本默认读 `longmemeval_s_cleaned.json`，实际跑分对应的精确数据修订和模型快照仍待核实。条件对得上，就只跑 ValiseMemo 并按相同题号逐题比。裁判版本无法复现时，可把双方已有答案交给同一裁判盲评，复用对手的提取、检索和生成结果。剩余配置差异随结果公开。 [Mem0 固定版本的运行脚本](https://github.com/mem0ai/memory-benchmarks/blob/4b61c5d31b9c668a12b4f5e78064248a02c82d2b/benchmarks/longmemeval/run.py)

这一轮只核对公开资料。沿用历史留本机的边界时，官方 GPT‑5 提取和基于检索记忆的 GPT‑5 答题无法直接照搬，公开 OSS 分数先作为外部参照，可复用公开答案做同裁判评分。对齐云端流程涉及外发数据时，另定范围再运行。公开问答分数也没有 Pi 的首字与关闭等待、权限注入或物理遗忘证据，这些已有合成测试仍有用途。

**Hermes 原生记忆要单独看。** 官方文档描述了 `MEMORY.md`、`USER.md` 和 `session_search`。本次未找到 Nous Research 发布的 Hermes 原生记忆同题逐题结果。如果下一轮选 Hermes，同一模型和同一题批下做一小组原生记忆与 ValiseMemo 对照，才能同时看会话检索和宿主体验。[Hermes 官方原生记忆说明](https://hermes-agent.nousresearch.com/docs/user-guide/features/memory)

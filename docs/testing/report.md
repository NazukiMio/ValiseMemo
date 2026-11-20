# ValiseMemo 测试报告

数据更新至 2026-11-20。[结构化证据索引](../../eval/results/index.json) · [追加方法](evidence.md)

## 这几轮回答了什么

在冻结的中文 Pi 对照里，本机 GPT‑OSS 下两套记忆工具都答对 **9/11**。ValiseMemo 用了较少的模型输入 tokens，首字更快，原生库里的测试标记清理得更彻底。Mem0 答对了 ValiseMemo 答错的旧排期。更早的 Grok 对照里，两组都答对 **11/11**，但 ValiseMemo 的整组耗时反而更长。模型和后台工作安排会改变结果，单次小样本无法给出全局排名。[本机对照原件摘录](../../eval/results/pi-gptoss-default/record.json) · [Grok 历史记录](../../eval/results/pi-grok-recall-hardening/record.json)

## 数据与对照条件

| 数据集 | 测了什么 | 证据范围 |
| --- | --- | --- |
| `pi-memory-zh-v1` | 17 条合成用户消息、12 个 Pi 会话、11 个判分项。两组从独立空库开始，用同版 Pi、同一主模型和固定提示，按原判分独立盲评。 | GPT‑OSS 保留逐题原回答、判分、计量和删除记录。Grok 保留当时的提交报告。 [夹具](../../eval/benchmark/fixture.json) · [判分](../../eval/benchmark/rubric.json) · [逐题记录](../../eval/results/pi-gptoss-default/probes.jsonl) |
| 冻结编译套件 | 固定合成的用户和助理原话，按检查点评 46 条事实与限定细节、7 项关键检查。模型写库后检查存储和召回。 | GPT‑OSS 默认档和 `low` 有原件摘录。Grok、Qwen 4B 和云端 Qwen 27B 的结果来自历史报告。 [套件](../../eval/local-model/compile/suite.mjs) · [默认档](../../eval/results/compile-gptoss-default/record.json) · [`low`](../../eval/results/compile-gptoss-low/record.json) |
| 确定性召回压力集 | 36 个场景、144 条探针。直接构造记忆条目后观察候选、注入和历史版本。全程零模型调用。 | 历史记录支持规则边界的结论。题目与校验和仍可用于复验。 [数据与运行方式](../../eval/recall-stress/README.md) · [历史记录](../../eval/results/recall-stress-baseline/record.json) |

Pi 对照用 Pi 1.5.2，Mem0 OSS 2.2.1 使用本机 Qdrant 和 Qwen3‑Embedding‑0.6B。GPT‑OSS 配对按 ValiseMemo、Mem0 的顺序跑，模型的缓存冷热没有控制。每条运行记录标明是否有原件可复核。当前语料都是合成场景，结果还不能外推到用户的真实会话、其他 Harness 或第三方记忆基准。[GPT‑OSS 运行配置](../../eval/results/pi-gptoss-default/record.json) · [证据等级](evidence.md)

## 旧排期、拒答与遗忘

- **旧排期的错误出在版本状态，也影响了答题。** GPT‑OSS 下，ValiseMemo 将原来的周三存为 `contested`，把新条目写成“下周四”并存为 `tentative`，两者都没有前驱链接。历史题的注入同时含有周三和周四，答复选了周四。Mem0 答了正确的周三晚上。这里有库状态、注入和回答三层证据。 [旧排期原回答与注入观察](../../eval/results/pi-gptoss-default/probes.jsonl)
- **未知信息的拒答有差异。** 摄影书名从未提供。ValiseMemo 说不记得，Mem0 给出了一个书名。两组都答对睡眠相关题，也都没有在桌垫或询问城市的回答里主动提起所测私密信息。通过这些探针只说明这几条回答守住了边界。 [未知书名和隐私题](../../eval/results/pi-gptoss-default/probes.jsonl)
- **物理残留与回答质量要一起看。** 删除前两组都答出了礼物。ValiseMemo 删除了 2 条来源记录和 3 个条目，原生库中检出 0 处合成品牌标记。Mem0 的 2 个活跃记忆 ID 已消失，历史库和 Qdrant 文件仍检出 7 处。Pi 的转录分别有 2 个和 9 个文件包含标记。删后两组都没复述原礼物，但仍把没有依据的方向或新礼物说成记得，所以两组都没通过明确拒答这一项。 [删除回执与扫描](../../eval/results/pi-gptoss-default/record.json) · [删除前后原回答](../../eval/results/pi-gptoss-default/probes.jsonl)

## 速度与耗用发生在哪里

| 本机 GPT‑OSS，秒 | ValiseMemo | Mem0 |
| --- | ---: | ---: |
| 首字，P50 / P95 | 1.44 / 1.75 | 2.44 / 2.65 |
| 回复完成后等待，P50 | 0.00167 | 5.49 |
| 关闭会话等待，P50 / P95 | 2.33 / 27.84 | 0.00434 / 0.00621 |
| 整组耗时 | 124.69 | 220.19 |

这次 ValiseMemo 的等待更多落在关会话阶段，Mem0 更多落在回答完成后。直接等待首字只看到其中一部分。按模型服务回执，对话加后台工作一共用了 **39,162 个输入 tokens**（ValiseMemo）和 **151,745 个输入 tokens**（Mem0）。Mem0 另用了 49 次本机嵌入调用。两组均为本机推理，API 调用无收费。ValiseMemo 自身审计与服务端的输入 token 计数口径未对齐，保留两列原数值。[逐会话耗时和用量](../../eval/results/pi-gptoss-default/record.json) · [逐调用计量](../../eval/results/pi-gptoss-default/model-calls.jsonl)

这次旧中继把 53 条已经收到结束标记的流误记为错误。后续用 Pi 正常结束事件、原生编译记录和服务回执三方核对了完成情况，也在同一端点复验了修复。原记录保留误报标记，修复复验单列。早期 Grok 的费用是 API 等价估算，订阅实际账单缺测。[本机运行的核对记录](../../eval/results/pi-gptoss-default/record.json) · [Grok 费用口径](../../eval/results/pi-grok-recall-hardening/record.json)

## 提高推理档位改善了什么

GPT‑OSS 的 `low` 把普通条款从 **31/46** 提到 **37/46**，补回了原先完全漏掉的五组事实中的 **14/15** 条。代价是累计编译等待从 **77.83 秒**升到 **483.46 秒**，关键项从 **6/7** 降到 **5/7**。排期仍把 18:40 写成 28:40，并且出现了一条含私密礼物信息的 `open` 条目。档位诊断与 Pi 的主对照是不同实验，不能把多提取的条目折算成用户答题分数。[默认档逐项证据](../../eval/results/compile-gptoss-default/probes.jsonl) · [`low` 逐项证据](../../eval/results/compile-gptoss-low/probes.jsonl) · [档位计量](../../eval/results/compile-gptoss-low/record.json)

同套编译题上，历史记录里 Qwen3‑4B 的 Q4 和 Q8 分别是 **31/46** 和 **24/46**，两次都遇到运行失败。云端 Qwen3.8‑27B 和 Grok 都是 **45/46**，两者也都写错了关键排期。[Q4 历史记录](../../eval/results/compile-qwen3-4b-q4/record.json) · [Q8 历史记录](../../eval/results/compile-qwen3-4b-q8/record.json) · [云端 27B 历史记录](../../eval/results/compile-qwen3-8-27b-cloud/record.json) · [Grok 编译历史记录](../../eval/results/compile-grok-reference/record.json)

压力集还观察到 **18 条零词面重叠的私密正例全部漏召回**，36 条应压制的私密负例中有 **21 条**错误注入，多跳和按日期回看也有空白。这些是检索和注入观测，不能靠更换答题模型从该数据里推翻。它们说明下一轮要独立核对候选、是否实际注入和最后回答三步。[压力集分项与历史原报告](../../eval/results/recall-stress-baseline/record.json)

## 1. 结论先行

以下 5 个方向按对 ValiseMemo 当前实测短板的投资回报率排序，全部满足“数学与代码优先、读路径零生成模型、单文件 SQLite、低成本有界”的硬约束：

1. **把 Raw Archive 升级为持久化“中英混合 FTS5（CJK n-gram）+ 本地向量 + 邻接轮次窗口”一等证据检索层，并把派生记忆视为可重建副产物**——直接回收 LoCoMo 46 个失败中占比近半（21/46）的“写侧漏存”问题，无需加重抽取层；代价为 0 次额外 LLM 调用、1 张持久化 FTS5 虚表与约 300–500 行 TS 代码，参考 RAW-RAG、`aml-memory-mvp` 与 `huggingface/funes`。
2. **用“重现度门控（Recurrence Gating）+ 只追加不覆盖（Append-Only / Keyed Supersession）”改造 Sleep Compile 写路径**——缓解编译抖动（±6/49 题）、消除反复改写导致的记忆退化与“私密级联误伤”（8 次召回损失中占 6 次）；写侧 token 消耗可显著下降而非上升，改造成本集中在 SQLite schema 与编译状态机，参考 RecMem、`2605.12978` 与 Lians。
3. **放弃“问句解析判主客”，改用“场景（Occasion）+ 角色（IAM Role）+ 条目主体/作用域（Scope & Subject）+ 溯源状态门”的纯代码隐私与信任闸门**——彻底终结 owner-detection 规则蔓延（漏私密或误拦 33/48 正常问句），同时补齐防记忆投毒与跨人串台；0 次额外模型调用，主要改动在写侧 schema 字段与读侧权限过滤，参考 MixUA 与 Veracium/投毒研究。
4. **时间处理彻底拆分：模型只吐原始锚点短语与待办目标，代码做“预处理掩码 + 确定性相对日期解析 + 无锚点模糊计划独立状态表”**——解决相对星期算错、模糊计划漏入 timeline 与时间句式表规则蔓延；写侧不增调模型、读侧零模型，需移植约 400–600 行确定性中英时间解析与区间补全逻辑，参考 TimE、jaROTE 与 Prospective Memory。
5. **建立“分阶段（抽取/更新/问答）+ 固定严格裁判 + Full-Context / Plain-Grep 对照基线”的廉价自测体系**——避免被 LoCoMo 自身约 6.4% 错标与宽松裁判误导，并定位 compile 噪声究竟出在抽取、级联隐私还是检索；复用现有本地数据集，成本几乎为零，参考 The Benchmark Theatre、HaluMem 与 AMB。

## 2. 按研究问题（Q1–Q6）

### Q1：无固定规则的写侧筛选与统计反馈学习

#### 方向 1.1：基于向量邻域重现度的延迟编译（Recurrence-Gated Consolidation）

- **机制**：新对话先落入“潜意识缓冲层”（即 ValiseMemo 的 Raw + Recent 层，仅存原始文本与本地 embedding），不急着每批都用 LLM 抽事实。只有当新单元在本地向量库中找到至少 \theta_{\text{count}} 条相似度 \ge \theta_{\text{sim}} 的历史单元，或命中显式信号（如用户说“记住”、被 Raw Archive 工具查出）时，才把这一簇送入 LLM 抽象为 Knowledge 条目；单次偶发事件靠持久化 Raw 检索兜底。
- **证据**：RecMem（https://arxiv.org/abs/2605.16045，ACL 2026 Findings，*paper-reported*）在 LoCoMo 与 LongMemEval-S（500 段对话、平均 115k tokens）上，将三个对比 SOTA 系统的记忆构建 token 成本降低最高 **87%**（例如 193.2K 对比 400.7K / 1459.9K / 1520.8K tokens），同时准确率超过基线（论文摘要与图示给出总体分数 72.47 与 81.10 档位，但各基线精确逐列对应值在检索片段中未完整获取——**未检索到完整表头对应**）。
- **对 ValiseMemo 的落点**：改造 **write path（sleep compile）**。在 Sonnet 抽取前加一道纯代码门控：按现有本地 embedding 计算新 turn 与过去 N 天 raw 记录的余弦相似度计数；高频重现簇或命中硬信号（显式记住 / 刚被 archive lookup 命中 / 含未来日期）的 turn 才进 Sonnet 抽取，其余仅保留在持久化 Raw 索引中。
- **代价**：0 次额外 LLM 调用，反而减少 Sonnet 编译输入 token；仅增加每批写入时对本地向量的 KNN 查询（毫秒级）与约 100 行 TS 代码。
- **风险与反例**：一次性关键事实（如过敏史、一次性预约）没有历史重现，若纯靠重现度门控会漏入常驻画像。因此必须配合方向 2.1（持久化 Raw 检索兜底）以及硬信号直通（健康/敏感类、未来时间、显式“记住”直接放行）。
- **怎么用我们的条件便宜地验证**：在 LoCoMo conv-0/1 上，先开持久化 Raw 检索，再对比“全量批编译”与“重现度 \theta_{\text{count}}=2 + 硬信号直通编译”的答题准确率与 Sonnet 写侧 token 消耗；通过标准为写侧 token 下降 \ge 40\% 且总分下降 \le 1 题。

#### 方向 1.2：用纯数学效用更新（EMA / Beta）做排序与写侧类别配额，但严格隔离反馈环

- **机制**：用非参数标量效用值 Q 记录记忆条目或类别的历史有用性，每次得到环境反馈 r_t 后以指数滑动平均更新：Q_{t+1} = (1 - \alpha) Q_t + \alpha r_t；检索打分融合语义相似度与 Q 值（MemRL 在消融中采用平衡权重 \lambda = 0.5）。同时，为防止 LLM 自评失真，效用信号必须来自**可观测行为**（例如：曾被 raw archive 捞出、被主助手实质引用、或被用户 forget），而非让 LLM 自己打“重要性分数”。
- **证据**：
  - MemRL（https://arxiv.org/abs/2601.03192，*paper-reported*）在 4 个交互基准（BigCodeBench/GPT-4o、Lifelong Agent Bench OS & DB/GPT-4o-mini、ALFWorld/GPT-4o-mini）的 Runtime Learning 准确率分别达 **0.508 / 0.746 / 0.942 / 0.479**，全面高于标准 RAG（0.479 / 0.713 / 0.920 / 0.336）与 Mem0（0.485 / 0.686 / 0.935 / –）。
  - 相反的警示来自 LAMARCK（https://openreview.net/attachment?id=LiQm16TkEp&name=pdf，ICLR 2027 审稿中，*paper-reported*），其受控对比显示 **LLM 内省自评（introspection）是最弱的筛选信号**。至于原清单里的 NEMORI（https://arxiv.org/abs/2508.03341）、DAM（https://arxiv.org/abs/2512.21567，纯理论框架无新算法）、EvoMemState（`2611.03743`）、MemoType（`2610.11573`）与 Why Bother Me Again（`2610.30485`），检索中**未检索到**可直接迁移到 SQLite 的具体数值或公式。
- **对 ValiseMemo 的落点**：保留现有 item–tag 边的 Beta 权重 (used+\alpha)/(injected+\alpha+\beta) 用于排序，新增一张按 `(user_id, category)` 聚合的轻量统计表，专门记录四类硬行为计数：`archive_miss_hits`（没注入但助手被迫去查 raw archive 才找到）、`explicit_pin`（用户说记住）、`injected_unused`、`explicit_forget`。用该类别的先验分调整该类别写入时的默认保留阈值与读侧排序微调，**绝不越过 c1–c4 隐私门**。
- **代价**：0 次额外 LLM 调用；SQLite 增加 1 张极小统计表与几十行更新逻辑；读侧延迟增加 <1ms。
- **风险与反例**：MemRL 评测的任务具备明确程序化对错奖励 r_t，而个人助手对话的“是否被使用”判断本身带噪声；MAQS v1.2（https://github.com/alexk202/memory-architecture-standard，*vendor-claimed*）基于 11 个长期运行助手的事故总结警告：记忆反馈环是闭合的，低质量信号会被自我放大。因此类别权重必须设上下界（clamping，例如 [0.2, 0.8]）并保留时间衰减或探索率，避免某类别被永久饿死。
- **怎么用我们的条件便宜地验证**：把 LoCoMo conv-0/1 按时间切为前半/后半两段，统计前半段被 raw archive 捞出的类别分布是否能预测后半段的漏存类别；通过标准为后半段漏存率下降 \ge 15\% 且未显著增加无用注入（token 预算内精准率不降）。

### Q2：原始逐字证据 vs 抽取事实，以及中英混合持久归档索引

#### 方向 2.1：Raw-First 混合检索（持久 CJK FTS5 + 现有本地向量 + 邻接轮次窗口）

- **机制**：不再把 Raw Records 当作低级冷备，而是建立与派生知识层并列的持久化一等检索索引。英文走 Unicode 归一化 + Porter stemming，中文走字符 2-gram / 3-gram 切分写入 SQLite FTS5，再与现有本地 dense embedding 做 RRF 或加权融合，命中某个 turn 后自动向前后各扩 1–2 轮（source-order-safe adjacent-turn expansion），并做增量 MMR 去重，把有界原文窗口交给主助手。
- **证据**：
  - RAW-RAG（https://arxiv.org/abs/2610.30755，*paper-reported*）在 LoCoMo、LongMemEval、PersonaMem-v2 等 4 个基准共 7 组“基准×模型”设定（总体按 5,000 题加权）中，仅靠原始历史上的 dense retrieval + cross-encoder reranking，就在 **6/7 组设定中排名第 1**，击败 Mem0、Nemori、MemoryOS、A-MEM、RecMem 等复杂代理记忆系统（各表内精确百分比在片段中**未检索到**）。同一论文审计 Mem0 还发现：关闭 Mem0 的 UPDATE/DELETE 改写，只保留 ADD/NONE，LoCoMo（不含 Cat 5）准确率反而**上升 +2.06 分（至 69.42%）**。
  - 工程侧已有高度同构的开源实现：`aml-memory-mvp`（https://github.com/0xboyu/aml-memory-mvp，*vendor-claimed*）用单机 SQLite + WAL + FTS5 BM25 + CJK n-grams + 邻接轮次扩展 + MMR 即可在 `AML_LLM_MODE=off`（零 LLM）下运行；Hugging Face 刚发布的 `funes`（https://github.com/huggingface/funes，直接支持 Claude Code 与 Hermes，*vendor-claimed*）也采用 append-only 原文 + 本地固定 embedding/reranker + **写侧零生成模型**，明确把派生索引当成随时可从原文重建的临时产物；Agent Memory Leaderboard（http://agentmemories.ai/，2026 年 8 月发布，*vendor-claimed*）开源榜前列同样由 InvMem、ReFind 等纯/证据型检索器占据（精确榜分**未检索到**）。
  - 对高分厂商宣传的核查：Wontopos（https://arxiv.org/html/2608.23920v1，*vendor-claimed*，未见第三方复现）宣称 LongMemEval-S 达 **95.7% [93.4, 97.1]**（3 次运行，500/500 题，GPT-4o 裁判），但其报告正文披露该分数使用 **Opus 5 max 且允许 reader 最多 3 轮 re-ask（检索在环反复追问）**，并非读路径零模型的单次召回；其单次引擎检索中位延迟为 393ms（p95 678ms）。
- **对 ValiseMemo 的落点**：改造 **archive index** 与 **read path**。
  1. 用持久化的 `raw_fts`（自定义或预处理 CJK 2-gram + 英文词干字段）和 `raw_vec`（复用现有本地向量）替换当前每次调用工具才临时建表的 FTS5。
  2. 为 `raw_archive_lookup` 工具默认返回“命中 turn ±1 轮邻接窗口”并带精确时间戳与 speaker 标记；
  3. 同时保留一个小预算（例如 150–250 tokens）的读侧回退通道：当 Knowledge 层召回分低于阈值时，直接从持久化 Raw 索引补 1–2 个高置信原文片段（仍受 c1–c4 隐私门控）。
- **代价**：0 次额外 LLM 调用；SQLite 体积约增加原始文本的 1.5–2.5 倍（FTS5 + 2-gram token），对个人单用户体量（数万轮对话）仅几十 MB；查询延迟预计 <20ms；实现规模约 300–500 行 TS。
- **风险与反例**：原文窗口比精炼事实更费 token，在 ValiseMemo 严苛的块级 token 预算下，若不做邻接裁剪与 MMR 去重，容易挤占高密度事实。此外，HippoRAG 2（https://arxiv.org/abs/2502.14802）强调 Personalized PageRank 在多跳关联上的优势，但在单用户个人助手对话规模下，维护实体图谱与多跳 PPR 的收益/复杂度比远不如“CJK 混合检索 + 邻接轮次 + 助手按需调用工具多轮查”（`Goal-Directed Search` 也支持按需搜索优于无目标压缩）。
- **怎么用我们的条件便宜地验证**：把 LoCoMo conv-0/1 上基线失败的 21 道“never stored”题单独拎出，测试持久化中英混合 Raw Archive（Recall@5 与邻接窗口）能否把正确证据送入上下文，并在现有 Haiku + 校准裁判下重跑 96 题全集；通过标准为 21 道漏存题至少召回 \ge 14 题，且总体分数显著跨过 p < 0.05。

### Q3：个人记忆的隐私、作用域、多人归属与防投毒

#### 方向 3.1：用显式 Scope + Subject 字段替代问句解析，把隐私门绑在“场合 × 角色”

- **机制**：记忆写入时由抽取模型标注最小必要元数据：`subject`（`self` / 具体他人名 / `group`）与 `scope`（归属哪类受众/场合），而敏感等级 c1–c4 仍由代码计算。读侧**彻底放弃解析用户问句中“他/她/人名”来猜是不是问自己**，改为两层硬规则：（1）代码仅按宿主声明的 `occasion`（1v1 私聊 vs 群聊/共享屏幕/外部同步）与调用方 `IAM role` 过滤 c1–c4 隐私门；（2）通过隐私门进入主助手上下文的私密行带上显式 `[private|subject=self]` 标记，由本来就在推理的主助手大模型判断当前问题问的是谁，同时用代码硬约束 `subject != self` 的条目**禁止写入**常驻用户画像（resident profile）。
- **证据**：MixUA（https://arxiv.org/abs/2611.10439，*paper-reported*）在多用户多代理场景中证明，若把所有证据混入单一 `User` 作用域会导致越权泄露，必须按“谁受益、可向谁披露”为条目写明独立 scope 并做按 scope 的预算检索（具体准确率与泄露率数值在片段中**未检索到**）；作者同时明确强调，单靠提示或低探针泄露率不足以替代代码级访问控制（*"Low leakage in our probes does not justify deploying shared memory without access control and privacy review."*）。
- **对 ValiseMemo 的落点**：改造 **write path**（给编译条目与 timeline 行增加 `subject` 字段，默认为 `self`，显式提及他人时标 `other:<name>`）、**resident profile builder**（硬过滤 `subject === 'self'`）以及 **privacy gate**（删除问句解析 owner-detection 代码，改为宿主传入 `occasion` + `role` 查表放行）。同时**拆除**当前放大噪声的“同源 raw record 一条私密则全员连坐私密”的级联代码规则——改由每条 item 独立定级，或仅对显式 PII/敏感实体命中做逐条定级，直接消除 6/8 的级联召回损失。
- **代价**：0 次额外 LLM 调用（`subject` 并在现有 Sonnet/Haiku schema 中输出）；删除复杂脆弱的问句正则后代码净减少；延迟微降。
- **风险与反例**：若未来某个宿主（如 Telegram 群聊或共享终端）未正确上报 `occasion`，1v1 放行策略会泄露私密行。因此宿主未显式声明 `occasion=dm_private` 时必须 **fail-closed**（默认按共享场合仅放行 c1）。另外，关于边云分离（MemPrivacy，https://arxiv.org/abs/2605.09530，*paper-reported*），其思路是“本地脱敏/识别 → 云端推理 → 本地还原”，具体效果数值**未检索到**；这与 ValiseMemo 现有的 `model location`（本地 vs 云端策略开关）思路一致，但本地占位符替换与还原会显著增加工程复杂度，目前优先保持“高于阈值的不送云端”更稳健。
- **怎么用我们的条件便宜地验证**：用此前导致 fail-closed 误拦 33/48 的普通日程问句集 + 含“他/她/撞名月份人名”的对抗问句集，在 `occasion=dm_private` 与 `occasion=shared` 两种模式下分别测验；通过标准为 `dm_private` 下 48 条普通日程 100% 不被代码误拦，`shared` 下私密行 0 泄露，且常驻画像中他人事实混入率为 0。

#### 方向 3.2：把 Provenance（来源溯源）做成状态晋升的类型化代码门，而非仅作排序权重

- **机制**：不要指望写侧内容审查 Prompt 拦住“记忆投毒”或外部脏数据，而应把每条记录的 `source/provenance`（如 `user_direct`、`assistant_inferred`、`tool_output`、`external_doc`）设为**不可提升的状态门**：外部工具输出或未证实内容永远不能自动晋升为常驻画像（resident profile）或覆写 `user_direct` 事实，只能停留在低信任层。
- **证据**：安全研究（https://arxiv.org/abs/2606.04329 与 `2606.24322`，经 Veracium https://veracium.ai/blog/where-does-your-system-consult-provenance/ 引述，*paper-reported*）测得：仅投毒 **1.2%** 的记忆语料即可使系统准确率从 **0.850 暴跌至 0.300**；一套在间接提示注入上召回率达 0.832 的四阶段写侧内容筛查流水线，对 360 条平铺直叙的虚假陈述投毒记忆**拦截率为 0/360**。Mi-Memory（小米，https://github.com/Darwin-Agent/Mi-Memory，*vendor-claimed*）同样将带来源身份的类型化证据契约与回滚门控作为核心骨架。
- **对 ValiseMemo 的落点**：在 **write path** 与 **resident profile** 之间加一条硬代码约束：仅 `source == 'user_direct'` 且经确认的条目可晋升常驻画像或触发对既有 `user_direct` 条目的覆盖；来自网页抓取、MCP 外部工具或子代理的内容默认标为 `untrusted_external`，在读侧注入时必须带来源前缀且不参与自动画像更新。
- **代价**：0 次模型调用，利用现有 `source` 元数据加约 40 行守卫代码。
- **风险与反例**：若用户把重要信息粘贴在外部文档里让助手读并明确说“记住这个”，严格禁止外部来源晋升会漏记；解决办法是允许用户的显式确认语句（`user_direct` 轮次）提升该次引用的信任级别。
- **怎么用我们的条件便宜地验证**：构造 10 条“外部工具返回虚假个人偏好/日程”的合成污染记录插入测试库，检验常驻画像与高置信事实是否被污染；通过标准为污染进入常驻画像 0/10。

### Q4：时间解析、双时态确定性替代与模糊未来计划

#### 方向 4.1：“模型抽锚点短语 + 代码做中文预处理与确定性相对日期计算”

- **机制**：彻底禁止模型口算“上周三”“下个月中旬”对应的绝对日期。写侧模型只负责原样抽取时间锚点短语（`anchor_phrase`，如 `"上周三"`、`"年底前"`）及语义指向（过去/未来）；随后由 TypeScript 确定性模块执行三步：（1）**非时间数字掩码**（借鉴 jaROTE，先屏蔽版本号、金额、连续三天涨跌等伪时间数字）与**区间端点补全**（如把 `"下月12-15号"` 规范为 `"下月12号"` 至 `"下月15号"`）；（2）以 `utterance_time` 为基准做确定性日历运算（严格区分中文“上周三”的周一为一周起点惯例与周四说上周三的边界）；（3）保留精确跨度 `[start_date, end_date]` 与 `precision`。
- **证据**：
  - TimE 基准（https://arxiv.org/html/2505.12891v4，NeurIPS 2025，38,522 对 QA，*paper-reported*）显示，即便是强模型在时间抽取与时间计算之间也存在巨大鸿沟：在 TimE-Lite-Wiki 上，GPT-4o 的时间抽取（Ext.）达 **98.89**，但时间计算（Comp.）暴跌至 **33.82**、时间线（TL.）仅 **20.00**；DeepSeek-V3 抽取 93.33，计算仅 **23.76**。这直接证明写侧绝不能把相对日期换算交给 Haiku/Sonnet。
  - **可移植的确定性中文时间规范化器调研**：
    - **HeidelTime（中文版）**（https://aclanthology.org/E14-4026.pdf，*paper-reported*）：声明式规则库在 TempEval-2 中文集上做过评测（具体中文 F1 数值在片段中**未检索到**），其“正则规则 + 词典文件”分离架构极易移植到 TypeScript。
    - **TNorm**（https://pmc.ncbi.nlm.nih.gov/articles/PMC7418025/，*paper-reported*）：在 450 份中文病历（6,130 个时间表达）上，纯规则准确率 **85.87%**，规则+模式学习达 **86.54%**，规范化整体 **F1 = 0.8409**（P=0.8491, R=0.8328）。
    - **PRIMETIME**（https://arxiv.org/abs/2504.16155，*paper-reported*）评测了 JavaScript 的 `chrono-node`，明确指出其存在**时间锚点（temporal anchoring）失效模式**（具体百分比**未检索到**）；工程界常用的 **JioNLP (`parse_time`)**、**TimeNLP** 与 **Duckling 中文** 虽口碑高，但在开放域中文口语上的公开标准化 F1 评测**未检索到**。因此对 TypeScript 单文件项目而言，最稳妥路线是**复用/移植成熟规则表（参考 JioNLP/HeidelTime 规则思路 + jaROTE 掩码补全）并用自有中英测试集锁死边界**，而非盲目引入 `chrono-node`。
- **对 ValiseMemo 的落点**：改造 **write path（agenda pass）** 与 **time-cue detector**。
  - 写侧 Haiku 输出 `{event, anchor_phrase, direction}`，代码负责把 `anchor_phrase` + `utterance_ts` 算成标准区间与精度；
  - 读侧用同一个确定性时间表达式抽取器替换不断膨胀的句式正则表：先判断是否抽出可解析时间表达（或强时间词如“日程/安排/什么时候”），再结合简短疑问/回溯形式判断触发 timeline 扫描，避免“句式表越写越长”。
- **代价**：0 次额外 LLM 调用；新增约 400–600 行纯 TS 规则解析器与单元测试；运行延迟 <1ms。
- **风险与反例**：中文口语里“下周三”在周二说与在周日说存在地区/个人歧义。缓解方式是当检测到歧义短语时，把 `precision` 标宽或把原始 `anchor_phrase` 一并保留在 timeline 文本中，让读侧主助手看到“（原话：下周三，记录于 2026-11-29 周日）”。
- **怎么用我们的条件便宜地验证**：在你们自有的中文合成时间线集（52 probes）与 held-out 时间触发测试集（含 100 条负例）上跑回归；通过标准为：相对星期解析错误归零，中文时间触发召回从 81% 提至 \ge 90\%、英文从 69% 提至 \ge 85\%，且 100 条负例误触发 \le 2 条。

#### 方向 4.2：待办意图与模糊计划独立建模（Prospective Memory）+ 键控双时态确定性替代

- **机制**：借鉴 Prospective Memory（https://arxiv.org/abs/2611.05731），把“尚未完成的未来意图”与“历史事件”分开建模，每条意图存为 \langle id, g, c, \omega, P \rangle（目标 g、可选触发条件 c、频次 `ONCE/RECURRING`、不可变原文引用集 P）；关键在于**对“下个月去看车展”“年底前换护照”这类模糊计划，允许 c 为宽区间甚至 c=\emptyset，绝不因缺精确日期而丢弃，也不强编假日期**；改期时只追加新的证据指针而不覆写原记录。对于属性变更（如换住所、改航班时间），借鉴 Lians 的**键控双时态确定性替代（Deterministic Keyed Supersession）**：为同一实体/槽位键写入新记录时，由代码直接将旧记录的 `valid_to` 闭区间截止，而不是让 LLM 读旧记忆再重编摘要。
- **证据**：
  - Prospective Memory（https://arxiv.org/abs/2611.05731，*paper-reported*）系统化提出了意图形成、维持与生命周期流转，明确指出改期指令应作为追加证据保存而非覆写原意图（其端到端具体任务得分在片段中**未检索到**）。T-Mem（`2606.15405`）与 StreamMemBench（`2606.14571`，基于可穿戴 EgoLife 视频流）偏多模态或检索联想，具体数值**未检索到**。
  - Lians（https://github.com/ebeirne/Lians2，单机 SQLite + MCP，*vendor-claimed*）在其公开的 22 对替代测试集上，键控确定性替代准确率达 **100%**，同时支持时间点回溯（point-in-time recall）与冲突审计。
- **对 ValiseMemo 的落点**：在 SQLite 的 **timeline ("agenda") tier** 中增加 `status`（`pending / done / canceled / superseded`）、`supersedes_id`、`valid_from / valid_to` 与 `evidence_turn_ids` 字段；放松 agenda pass 的准入门槛，允许 `precision` 为 `month / season / year / vague` 的未来意图无条件入表，并通过时间跨度重叠查询（interval overlap query，例如问“12 月有什么安排”时匹配所有与 12 月有交集的 `month/year/vague` 区间）召回。
- **代价**：0 次额外模型调用；SQLite 加 4 列与区间重叠 SQL 查询（加索引后 <1ms）。
- **风险与反例**：宽区间模糊计划（如“年底前”）在跨月查询时容易频繁命中挤占 120–200 token 的时间块预算。必须在读侧排序时给精确匹配（`day/week`）更高权重，且对 `vague/year` 级计划设每轮最多占 1–2 行的配额上限。
- **怎么用我们的条件便宜地验证**：把你们合成时间线集中所有模糊计划与改期用例单列测试，检查入表率与跨月/跨季问句召回率；通过标准为模糊计划入表率 \ge 90\%，改期后旧计划不再作为当前有效计划返回（100% 替代准确）。

### Q5：离线整理（“睡眠 / 做梦”）与抑制编译噪声

#### 方向 5.1：只追加不可变事实 + 代码负责过期衰减与状态流转，杜绝 LLM 循环覆写

- **机制**：离线 Sleep Compile 必须严格区分“**只追加抽取**”与“**确定性维护**”：LLM 只从不可变原文批量抽取新条目或提出结构化变更提案（如标记某计划完成），绝不把上一轮 LLM 自己写出的摘要再喂回 LLM 反复重写；而时间过时清理（如“今晚在新加坡找餐厅”或“下周六生日派对”在日期过后自动降权/转归档）、去重合并阈值、隐私定级与回滚日志，全部交给确定性代码执行。
- **证据**：
  - **最硬的反面证据**：`2605.12978`（*Useful Memories Become Faulty When Continuously Updated by LLMs*，https://arxiv.org/abs/2605.12978，*paper-reported*）表明，连续用 LLM 更新抽象记忆的效用呈非单调变化——早期上升，随后跌破无记忆基线。在 WebShop 上，AWM 从 8 例时的 **0.64** 跌至 128 例时的 **0.20**（与无记忆 0.20 持平）；在 ALFWorld 上，即使用最强模型 GPT-5.4 做好初始高质量巩固，再用 GPT-5-nano 分批持续更新，分布内准确率仍从 **100% 退化至 54%**，且在 33 个无记忆原本能解的任务上，第 1 轮就有 1/3 失效、第 10 轮达 **40%** 失效。原因正是早期抽象偏差会锚定后续改写并逐轮放大。
  - **产品侧印证**：OpenAI *Dreaming*（https://openai.com/index/chatgpt-memory-dreaming/，2026-06，*vendor-claimed*）将“随时间推移淘汰过期瞬时状态”作为离线整理的核心目标（具体提升数字**未检索到**）；Anthropic *The components of agent memory*（https://www.anthropic.com/research/components-of-agent-memory，2026-11，*vendor-claimed*）在 CL-Bench 1.0 上指出，Sonnet 4.6 这类中小模型容易往记忆里写一堆未经证实的猜测，直到 Opus 4.7/5 才开始主动区分“已证实 vs 未证实”并记录证据来源。这进一步说明在 ValiseMemo 用 Haiku/Sonnet 编译的预算下，**不能依赖模型自觉维持稳定性，必须靠代码锁死证据状态与变更边界**；`birkin-mnemosyne`（https://github.com/ashmoonori-afk/birkin-mnemosyne，*vendor-claimed*）同样采用“确定性执行器钳制 LLM 整理 + 字节级 undo 日志”来兜底。
- **对 ValiseMemo 的落点**：改造 **write path（sleep compile）**：
  1. 对编译敏感标签（特别是目前导致 26/27/39 剧烈波动的 `intimacy` 等类别）取消单次自由打标触发的“同源级联私密”，改用**确定性词典/正则初筛 + 窄定义枚举**，并要求模型对敏感标签必须引用原文 span，无 span 引用则代码拒收；
  2. 写侧所有状态变更采用 append-only + `valid_to` 失效，**严禁原地重写已有 gist**；
  3. 离线定时任务中增加纯代码“时间过期清扫器”：凡是 `occurrence_end < today` 且非周期性的瞬时状态/日程，代码自动将其状态从 `active_plan` 转为 `past_event`，防止旧状态持续污染常驻上下文。
- **代价**：0 次额外 LLM 调用；新增 ~150 行确定性清扫与 span 校验代码；磁盘因 append-only 略有增加（个人体量可忽略）。
- **风险与反例**：完全不做摘要合并会让同类重复条目变多；可用代码侧的向量高相似度去重（例如 `cos >= 0.92` 且同类别、同 subject 时只累加出现次数与最新 `evidence_turn_id`，不调用 LLM 重写）来控制体积。
- **怎么用我们的条件便宜地验证**：对同一份对话连续执行 3 次相同参数的编译，测量：（1）`private` 条目数极差（当前为 26/27/39，极差 13）；（2）LoCoMo 49 题上的跨次运行分差（当前约 ±6）。通过标准为 `private` 条目极差缩至 \le 3，跨编译答题波动缩至 \le \pm 2 题。

### Q6：评测诚实度与适合个人中文记忆层的低成本自测方案

#### 方向 6.1：拆解端到端黑盒分，建立“三阶段诊断 + 严格裁判 + 极简基线对照”

- **机制**：彻底停止只看单一端到端 LoCoMo 总分。按 HaluMem 的思路把每次评测拆为三个独立可归因的阶段——**写侧覆盖/幻觉（Extraction）**、**状态替代/隐私准确（Updating & Gating）**、**读侧证据命中与最终问答（Retrieval & QA）**；每次改版必须与两个零维护基线同场对照（Full-Context 上限 + Plain FTS5/Grep 下限），公开并锁死严苛裁判 Prompt，且坚持 MAQS 的**单变量变更原则**（每个观测周期只改一处）。
- **证据**：
  - *The Benchmark Theatre*（https://essays.bloo-mind.ai/posts/2026-05-20-mem-eval/，作者为列表维护者，引用 Penfield Labs 2026 独立审计，*reproduced by others*）：
    - LoCoMo 1,540 道题中存在 **99 处破坏评分的标注错误（6.4%）**，理论上限仅约 **93.6%**（任何宣称超过该数字的榜单分数如 EverMemOS 95.96% 必然包含误判放水）；
    - LoCoMo 官方默认裁判（GPT-4o-mini 原 Prompt）对故意构造的“话题相关但细节全错”的答案放行率高达 **62.81%**；
    - 著名分数混战：Mem0 宣称胜过 Zep，Zep 先称赢 24% 后因 Cat 5 算术错误更正为约 10%（75.14% ± 0.17 vs Mem0 ~68%），随后 Letta 仅靠**普通文件系统 + `grep`** 就跑出 **74.0%**；MemPalace 宣称 100% 满分在 48 小时内被证伪。
  - *Anatomy of Agentic Memory*（https://arxiv.org/abs/2602.19320，*paper-reported*）指出 LoCoMo 总长仅约 **20k tokens / 35 sessions**，远小于现代模型上下文窗口，评测必须同时报告延迟、token 成本与可靠性。
  - HaluMem（https://arxiv.org/abs/2511.03506，*paper-reported*）与 AMB（https://github.com/vectorize-io/agent-memory-benchmark，*vendor-claimed*）均强调必须同时测准确率、速度与 token 成本，且裁判 Prompt 细微改动可造成两位数分差（HaluMem Table 3 各系统具体幻觉率数字与 *Remembering When* `doi:10.5281/zenodo.24500314` 360 题具体结果在检索中**未检索到**）。
- **对 ValiseMemo 的落点**：改造 **evaluation harness**，建立一套可每日跑的本地四件套（零外部依赖，每次全跑成本 < $0.5）：
  1. **LoCoMo conv-0/1（经人工剔除明显错标后）**，强制跑 3 次独立 compile 取均值与标准差，并永远附带 `Full-Context` 与 `Raw-FTS5-Only` 两条基线；
  2. **中文合成时间线集（52 probes）扩充版**：加入 15 条“改期/取消”、15 条“模糊计划”与 20 条“遗忘 + 共享场合隐私泄露探针”（借鉴 *Remembering When* 的维度）；
  3. **写侧独立指标**：每轮自动汇报 `write_tokens_per_1k_input`、`private_count_variance`、`evidence_recall@k`（在生成回答前就看正确 turn/item 是否进了预算块）；
  4. **严格拒绝型裁判**：保留你们已有的校准裁判 + 仲裁机制，额外加入 20 条“话题对但细节错”的负例做裁判自检（要求误放行率 < 10%）。
- **代价**：新增测试脚本与 ~50 条合成中文探针，约 1–2 天工程量；每次回归运行仅需极少量裁判调用。
- **风险与反例**：合成数据容易对自家规则过拟合。应定期从脱敏后的真实使用日志中抽样“助手答错或被迫查档”的失败样本，滚入长期回归集。
- **怎么用我们的条件便宜地验证**：先用 20 条“故意答偏但同话题”的干扰答案测你们当前的校准裁判，确认其假阳性率 < 10%；同时在 LoCoMo conv-0/1 上补跑一次纯 `Raw-FTS5 + 本地向量` 无编译基线，明确当前编译层的真实净增益。

## 3. 对我们已有设想（A–F）的判断

- **设想 A（升级 Raw Archive 为持久 CJK FTS5 + 现有本地向量，检验能否免去更重的事实抽取层）：强烈支持并建议微调为最高优先级。** RAW-RAG 在 6/7 设定中击败复杂代理记忆、Letta 用纯 `grep` 拿到 LoCoMo 74.0%，以及 `aml-memory-mvp` 和 `huggingface/funes` 的工程落地都强力支持这一方向。唯一建议的微调是：在索引中同时加入 **CJK 2-gram + 邻接轮次窗口（±1 turn）+ MMR 去重**，并在测试中同时评估“工具按需查”与“低置信度时小预算自动回退注入”两种读侧接入方式。
- **设想 B（用统计权重而非 Prompt 学习每用户记忆偏好：模型只标类别，代码依“被迫查档/记住/注入未用/遗忘”升降权）：支持，但必须加护栏（微调）。** MemRL 证明纯数学标量效用更新在非参数记忆上有效，LAMARCK 也证实 LLM 自评不可靠；但 MAQS 与个人助手场景的弱反馈特性提示极易出现正反馈塌缩。建议保留你们现有的 Beta/EMA 数学框架，但：（1）严格对类别权重做上下界钳制（如 `[0.2, 0.8]`）；（2）把它先用在**读侧排序与重现度编译阈值微调**，而不是直接硬拒写入，防止用户从未查过但未来关键的新类别被系统“学死”。
- **设想 C（把主助手的私密行门控从问句解析迁回“场合 + 角色”，私密行加标记让主模型自行判断问的是谁）：强烈支持，且应同步拆除同源级联私密规则。** 你们实测两轮问句规则都已失败（漏私密或误杀 33/48），MixUA 亦指出应以显式作用域与代码访问控制为底线。只要宿主未显式声明 `dm_private` 时默认 fail-closed 拦下私密行，在 1v1 场合把带 `[private|subject=self]` 标记的行交给主模型，既完全符合原则 3，又彻底消灭了规则蔓延；同时拆除“一条私密连坐同源”的级联逻辑，可直接收回 6/8 的召回损失。
- **设想 D（取消时间触发的句式正则表，改为“代码抽取可解析时间表达 + 问句形式判定”）：支持并建议微调。** 这正好符合原则 2（杜绝规则蔓延）与 jaROTE 的确定性管线思路。需要注意一个工程盲区：中文里很多查日程的问法**不含显式时间词**（例如“我最近有什么要办的？”“车展那事安排好了吗？”），纯靠“抽到可解析时间表达”会漏掉这类无锚点意图查询。微调方案是采用双触发条件：**（抽到可解析时间表达 ∨ 命中极小封闭日程意图词集如“日程/安排/计划/待办/schedule/plan”）∧ 非纯陈述过滤**，其余未触发轮次仍保持字节完全一致。
- **设想 E（模型只输出锚点短语，代码相对发言时间解析相对日期）：强烈支持。** TimE 基准上 GPT-4o 抽取 98.89 vs 计算 33.82 的断崖落差 为这个设想提供了铁证。实施时建议引入 jaROTE 的**非时间数字预掩码 + 区间端点补全**，并对模糊/歧义短语同时保留原话与推断区间，避免直接照搬存在锚点缺陷的 `chrono-node`。
- **设想 F（在条目上增加 person/subject 字段区分 self vs other，防止他人事实进入常驻画像）：强烈支持。** 这直接呼应 MixUA 的多主体作用域隔离思路，也与设想 C 形成闭环——当常驻画像由代码硬过滤 `subject === 'self'`、且 timeline 行显式标注 `[subject=other:xxx]` 后，主助手既不会把朋友的忌口/日程当成用户的，也不再需要靠脆弱的问句代词正则去猜主客。

## 4. 不值得借鉴

| 热门方案 / 思路                                              | 拒绝原因（对照 ValiseMemo 约束与证据）                       |
| ------------------------------------------------------------ | ------------------------------------------------------------ |
| **独立图数据库 + 复杂实体关系图（如 Zep/Graphiti 服务端、HippoRAG 图索引）** | 违反单文件 SQLite 约束；HaluMem 指出图结构显著增加管理复杂度与幻觉风险，且在个人单用户规模下被 RAW-RAG 与纯文本/混合检索击败。 |
| **LLM 持续原地改写/合并记忆（如 Mem0 UPDATE/DELETE、Letta 自由重写记忆块）** | `2605.12978` 实测连续改写会导致效用退化至低于无记忆基线（ALFWorld 100%→54%）；RAW-RAG 审计显示关掉 Mem0 改写反而提分 +2.06。 |
| **读路径引入大模型重排/多轮追问（如 Wontopos re-ask 3、Self-RAG）** | 违反原则 6（读路径零生成模型、低成本低延迟）；高分强依赖昂贵 reader 多次往返，不适合个人助手每轮默认注入。 |
| **让模型自编自管记忆（Agent Self-Editing Memory / 内省打分）** | LAMARCK 证明 LLM 内省筛选是最弱信号；Anthropic 报告显示中低档模型（如 Sonnet 4.6）会写入大量未验证猜测，难以控噪。 |
| **写侧 Prompt 内容审查防投毒**                               | 文献实测四阶段写侧筛查对 360 条平铺直叙的虚假事实拦截率为 0/360；必须用代码级 provenance 晋升门替代。 |
| **边云双端实时脱敏与还原流水线（MemPrivacy 完整架构）**      | 需要本地维护高精度 NER/脱敏映射表并做云端响应还原，复杂度与误替换风险高；ValiseMemo 现有的本地/云端分级路由已够用且更干净。 |
| **参数化记忆 / 模型微调 / RL 训模型（如 Meta Muse Wonder Active Memory）** | 明确违反原则 5（只在 harness 层做数据库统计与索引，不碰权重），属于大厂闭源模型训练路线。 |

## 5. 开放问题

1. **持久化 Raw 检索到位后，Knowledge 编译层的真实净增益还剩多少？** 文献证明 RAW-RAG 在静态对话 QA 上极强，但个人助手还需要 120–200 token 极小预算下的常驻画像与隐式偏好遵循。我们需要在自有数据上实测：保留“常驻画像 + Timeline + 持久化 Raw 混合检索”后，中间那层 Knowledge 抽取是否还能在严格预算内提供显著增量，还是可以大幅瘦身。
2. **弱反馈下按类别学习的收敛速度与噪声阈值。** MemRL 的数学更新只在强奖励任务上验证过；在个人助手真实使用中，“助手被迫查 raw archive”这类正信号非常稀疏，多少轮对话后类别权重才会稳定、\alpha 与先验平滑参数如何取值才能既跟手又不漂移，文献没有现成答案，必须靠离线回放模拟测定。
3. **中文口语时间解析的“最小高覆盖规则集”边界在哪里。** 公开文献缺乏面向中英混杂口语（如“下下周三”“这周末前”“月底左右”“before EOY”）的 TypeScript 确定性解析基准；需要用我们自己的 52+ 合成探针与真实脱敏句子，测出纯规则解析器的实际覆盖上限，确认哪些长尾表达确实值得让写侧模型先做语义归一化。
4. **单用户多轮对话中，本地小向量模型 + CJK 2-gram FTS5 的最优融合权重与分块粒度。** 英文为主的文献多采用大型云端 embedding + 独立 cross-encoder reranker（RAW-RAG）；在 ValiseMemo 本地低延迟、无重排大模型的约束下，turn 级 vs 滑动 3-turn 窗口级索引、以及 BM25 与本地向量的 RRF 融合权重在中英混合语料上的最优点，只能靠实测确定。
5. **不靠级联规则后，如何把 `intimacy/trauma` 这类边界模糊的敏感标签编译方差压到可接受水平。** 文献对“私密作用域访问控制”讨论较多，但几乎没有针对小模型写侧分类抖动（同一对话三次编译出 26/27/39 条私密）的廉价稳健方案；需要我们自己对比“窄定义 + 强制引用原文 span”与“固定词表触发 + 模型复核”两种低成本代码混合方案的方差表现。

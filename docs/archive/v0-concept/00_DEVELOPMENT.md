# 认知记忆引擎（Cognitive Memory Engine）开发实施文档

## 1. 工程定位与系统边界

本仓库旨在构建一套**去自然语言化、支持认知演化与双轨隔离的记忆内核（Core Engine）**，同时向下兼容单机本地存储，向上提供标准化接入协议：

- **双模部署形态**：
  1. **嵌入式库模式（SDK / Core Library）**：供自研极简 Harness（如基于 Pi 或 Fork Hermes）直接调用，接管上下文拼装、推理流标签剥离与任务边界钩子。
  2. **独立服务模式（MCP Server / HTTP Daemon）**：通过标准 Model Context Protocol 暴露 `pre_turn_retrieve`、`stage_ram_patch`、`post_turn_commit`、`trigger_sleep_compile` 等接口，挂载至现有宿主框架。
- **零外部重依赖原则**：默认存储引擎采用单文件 **SQLite + `sqlite-vec`（向量扩展） + WAL 模式**，无需部署外部向量数据库或独立 Cron 守护进程，支持通过存储接口无缝切换至 PostgreSQL + `pgvector`。

## 2. 仓库目录结构规范

Plaintext

```
cognitive-memory-engine/
├── config/
│   ├── ontology_spec.yaml          # 锁定 KV-Cache 的静态内存本体契约
│   └── default_hyperparams.yaml    # 衰减常数、学习率上限、稀疏度阈值配置
├── core/
│   ├── schema/                     # 强类型数据模型定义 (L0-L3, RAM, Skill, Workspace, Chronicle)
│   ├── storage/
│   │   ├── sqlite_store.py         # SQLite + sqlite-vec 持久化与乐观锁 (CAS) 实现
│   │   ├── wal_logger.py           # 单向追加事件日志 (防多会话并发写冲突)
│   │   └── chronicle_writer.py     # 只写不读离线日记本引擎 (三档隐私开关 + 打捞复活)
│   ├── retrieval/
│   │   ├── l0_gate.py              # L0 常驻路由图与沉默门控 (IGNORE 判定)
│   │   ├── moe_router.py           # MoE 动态稀疏路由 (闲聊 K=1~2 / 复杂规划 K=4~6)
│   │   └── spreading_activation.py # L3 冷库受限扩散激活 (Max 2-hop + 能量衰减)
│   ├── compiler/
│   │   ├── stage_b_filter.py       # 纯算法统计与频次前置过滤器 (零 Token 消耗)
│   │   ├── stage_a_compiler.py     # 同源主模型异构编译器 (自然语言 -> 结构化节点)
│   │   ├── decay_engine.py         # 四阶段渐进遗忘曲线与物理驱逐器
│   │   └── subtyping_engine.py     # 存疑态挂载、例外子节点裂变与 3-5 节点再归纳归并
│   ├── runtime/
│   │   ├── context_assembler.py    # 上下文拼装器 (RAM 最高优先级覆写 + 按需下钻)
│   │   ├── output_sanitizer.py     # 推理流 <internal_state> 正则物理剥离与归因探针解析
│   │   └── reconsolidator.py       # 基于归因探针的四维控制律再巩固更新器
│   └── multi_agent/
│       └── firewall.py             # 主脑与专职子代理双向信息防火墙与白名单过滤
├── adapters/
│   ├── mcp_server.py               # 标准 MCP 协议服务端封装
│   └── harness_hooks.py            # 极简 Harness 生命周期钩子 (turn_start / task_end)
├── eval/
│   ├── simulator.py                # 20 周期多会话演化模拟器
│   └── metrics.py                  # 数字泄露率、语法泄露率、N-gram 复读率、缓存命中率评测
└── tests/
```

## 3. 核心存储层 Schema（SQLite DDL）

所有活跃表均包含 `version` 字段用于实现多线程/多会话并发下的乐观锁（CAS）更新。

SQL

```
-- 1. 醒时暂存区 (RAM Staging): 最高临时优先级，睡眠编译后标记 compiled=1
CREATE TABLE staging_ram (
    patch_id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    source_type TEXT NOT NULL,          -- EXPLICIT_DIRECTIVE | INTERACTION_TRACE
    raw_content TEXT NOT NULL,
    target_route TEXT,                  -- L1_SEMANTIC | DORMANT_SKILL | WORKSPACE
    compiled INTEGER DEFAULT 0,
    created_at INTEGER NOT NULL
);

-- 2. 在线认知记忆节点表 (覆盖 L1 语义图式、L2 情景与例外亚型、L3 冷归档)
CREATE TABLE cognitive_nodes (
    node_id TEXT PRIMARY KEY,
    tier INTEGER NOT NULL,              -- 1: L1语义 | 2: L2情景/亚型 | 3: L3冷归档
    abstraction_level INTEGER NOT NULL, -- 0:具体情景 | 1:去时空情感 | 2:抽象语义图式
    domain TEXT NOT NULL,
    parent_id TEXT,                     -- 非空表示其为某母节点的例外子节点 (Subtype)
    condition_clause TEXT,              -- 亚型前置触发条件
    triplet_subj TEXT NOT NULL,
    triplet_pred TEXT NOT NULL,
    triplet_obj TEXT NOT NULL,
    valence REAL DEFAULT 0.0,           -- [-1.0, 1.0] 体感效价
    salience REAL NOT NULL,             -- 动态在线显著性权重
    prediction_error REAL DEFAULT 0.0,
    access_count INTEGER DEFAULT 0,
    contested INTEGER DEFAULT 0,        -- 1: 处于存疑态
    provisional INTEGER DEFAULT 0,      -- 1: 婴儿高可塑性期产生的临时图式
    grace_until INTEGER DEFAULT 0,      -- 日记本打捞复活的防衰减保护期截止时间戳
    version INTEGER DEFAULT 1,
    last_accessed INTEGER NOT NULL,
    created_at INTEGER NOT NULL
);

-- 3. 向量索引虚拟表 (基于 sqlite-vec)
CREATE VIRTUAL TABLE vec_cognitive USING vec0(
    node_id TEXT PRIMARY KEY,
    embedding FLOAT[1536]
);

-- 4. 冷技能库 (Dormant Procedural Skills): 绝对冷态，仅由确定性触发器或元记忆指针唤醒
CREATE TABLE dormant_skills (
    skill_id TEXT PRIMARY KEY,
    trigger_keywords TEXT NOT NULL,     -- JSON 数组：确定性匹配关键字
    trigger_context TEXT NOT NULL,      -- 适用工程场景断言
    execution_policy TEXT NOT NULL,     -- 结构化动作/参数护栏规则
    anti_patterns TEXT,                 -- JSON 数组
    verified_count INTEGER DEFAULT 1,
    status TEXT DEFAULT 'ACTIVE',       -- ACTIVE | CONTESTED | DEPRECATED
    env_version TEXT,                   -- 绑定的工具链/模型版本锚点
    version INTEGER DEFAULT 1,
    updated_at INTEGER NOT NULL
);

-- 5. 外部被动工作台 (Pull-Based Workspace): Kanban、长期计划、子代理项目实体账本
CREATE TABLE workspace_items (
    item_id TEXT PRIMARY KEY,
    item_type TEXT NOT NULL,            -- KANBAN_TASK | PROJECT_ARTIFACT | REFERENCE_DOC
    title TEXT NOT NULL,
    feature_tags TEXT NOT NULL,         -- JSON 数组：行业、交付物形态、技术栈标签 (支持模糊召回)
    payload TEXT NOT NULL,              -- 完整结构化明细
    status TEXT DEFAULT 'ACTIVE',       -- ACTIVE | ARCHIVED (归档后自动卸载 L1 轻指针)
    updated_at INTEGER NOT NULL
);

-- 6. 元记忆轻指针表 (Metamemory Pointers): 驻留于 L0/L1 提供"知道感"
CREATE TABLE metamemory_pointers (
    pointer_id TEXT PRIMARY KEY,
    target_type TEXT NOT NULL,          -- DORMANT_SKILL | WORKSPACE_ITEM
    target_id TEXT NOT NULL,
    trigger_hint TEXT NOT NULL,         -- 极简语义线索 (不超过 15 字)
    is_mounted INTEGER DEFAULT 1        -- 1: 活跃挂载于 L1 | 0: 随任务归档卸载
);

-- 7. 离线日记本 (Chronicle): 只写不读隔离旁路
CREATE TABLE chronicle_logs (
    chronicle_id TEXT PRIMARY KEY,
    origin_node_id TEXT NOT NULL,
    initial_snapshot TEXT NOT NULL,
    lifecycle_events TEXT NOT NULL,     -- JSON 数组：追加记录每次抽象降维与驱逐事件
    is_resurrected INTEGER DEFAULT 0,
    created_at INTEGER NOT NULL
);
```

## 4. 核心模块接口与状态流转设计

### 4.1 运行时推理拦截器（`PreTurnRouter` & `PostTurnSanitizer`）

Python

```
class RuntimePipeline:
    def pre_turn_assemble(self, user_input: str, session_mode: str) -> ContextPayload:
        """
        1. 加载锁定 KV-Cache 的静态本体契约 (ontology_spec.yaml) 与 L0 路由图。
        2. 叠加所有 compiled=0 的 staging_ram 补丁（赋予最高临时覆写权重）。
        3. 执行 L0 沉默门控：若 session_mode == 'SOCIAL' 且匹配度低于 silence_threshold，
           直接返回 Action.IGNORE，中断后续 LLM 调用。
        4. MoE 动态稀疏检索：
           - SOCIAL / CHAT 模式: Top-K = 2
           - PLANNING / ENGINEERING 模式: Top-K = 5 (按 domain 正交去重)
        5. 按需下钻：若命中节点 contested=1 或存在匹配的 metamemory_pointer，
           自动挂载关联的 L2 例外子节点或提示可调用的外部检索工具。
        """

    def post_turn_sanitize(self, raw_llm_output: str, injected_node_ids: list[str]) -> str:
        """
        1. 正则提取并物理剥离 `<internal_state>...</internal_state>` 块。
        2. 从剥离块中解析归因探针列表 `adopted_ids`（仅实际参与构建回复的节点）。
        3. 将 `(user_input, adopted_ids, interaction_outcome)` 推入 WAL 异步再巩固队列。
        4. 返回净化后的纯净自然语言响应。
        """
```

### 4.2 睡眠编译与遗忘引擎（`SleepCompiler`）

触发时机：单个任务边界结束（`on_task_complete`）或会话空闲超时（惰性触发，无需独立 Cron 进程）。

1. **阶段 B（算法前置过滤 — `stage_b_filter.py`）**：
   - 扫描 `staging_ram` 与近期会话轨迹。
   - 规则 1：凡 `source_type == 'EXPLICIT_DIRECTIVE'`，直接放行进入阶段 A。
   - 规则 2：常规运行日志按错误签名/事件特征聚类；单次出现且预测误差低于阈值的偶发异常保留在观察池，**拦截不送入 LLM**；跨会话重复出现（频次大于等于 2）或预测误差突破高阈值者放行。
2. **阶段 A（同源主模型异构编译 — `stage_a_compiler.py`）**：
   - 调用与在线主脑完全一致的模型底座，使用 `STRICT_JSON_SCHEMA` 输出模式。
   - **分流路由**：
     - 长度或概念密度超标的明细列表/文档 $\rightarrow$ 写入 `workspace_items`，并在 `metamemory_pointers` 注册轻指针。
     - 满足价值门控的工程规范 $\rightarrow$ 写入 `dormant_skills`，注册轻指针。
     - 主观偏好、审美、文风与去语境化规律 $\rightarrow$ 写入或合并至 `cognitive_nodes`（L1/L2）。
   - 事务提交后，将对应 `staging_ram` 记录置为 `compiled = 1`。
3. **遗忘曲线与日记本同步（`decay_engine.py`）**：
   - 跳过处于 `grace_until` 保护期内的复活节点。
   - 计算保留度 $R(t) = S_0 \cdot \exp\left(-\frac{\Delta t}{\tau \cdot (1 + \ln(1 + N))}\right)$，其中 $S_0$ 由特殊性与损益权重主导。
   - 状态降维流转：
     - $R(t)$ 跌破 `0.6`：`abstraction_level` 从 `0` 降维至 `1`（剥离具体时间地点，保留情感效价），向 `chronicle_logs` 追加演化记录。
     - $R(t)$ 跌破 `0.25`：`abstraction_level` 降维至 `2`（剥离效价，仅留中性事实锚点），向 `chronicle_logs` 追加演化记录。
     - $R(t)$ 跌破 `0.05`（弃用阈值）：从 `cognitive_nodes` 与 `vec_cognitive` 中物理删除，向 `chronicle_logs` 追加 `EVICTED` 终态记录（若用户开启物理遗忘隐私模式，则同步删除日记本条目）。

### 4.3 存疑求证与亚型归并（`SubtypingEngine`）

- **存疑态触发**：当新事件与现有 L1 母节点语义相似度大于 `0.80` 但效价符号相反且预测误差大于 `0.75` 时，禁止修改母节点 `valence`，将母节点 `contested` 置为 `1`。
- **三档求证策略执行器**：
  - `PASSIVE`：仅保留 `contested=1`，在原位解压时提示主脑表达审慎保留态度。
  - `ON_TOUCH_BURST`（默认）：当下次对话再次命中该节点时，在 `pre_turn` 阶段自动并发调用外部检索工具验证最新状态，根据共识结果决定是否生成例外子节点。
  - `PROACTIVE_DAEMON`：在空闲周期自动批量清理 `contested=1` 队列。
- **裂变与归并（防过拟合）**：
  - 验证成立后插入 `parent_id = 母节点ID` 的例外子节点（`tier=2`）。
  - 每次插入后检查该母节点下的活跃子节点数量；若数量达到 **4 个**，触发主模型执行**图式再归纳（Schema Re-induction）**，升级重写母节点的三元组与效价，重置 `contested=0`，并将已吸收的子节点归档至 L3。

### 4.4 再巩固四维控制律与 SOP 影子测试

- **再巩固更新（`reconsolidator.py`）**：仅针对 `adopted_ids` 列表中的节点执行：
  1. **强度门控**：当前交互预测误差小于 `0.3` 时，仅执行 `access_count += 1` 与 `last_accessed = now`，锁定语义内容不改写。
  2. **幅度限幅**：单次效价偏移量严格限制在 $[-\Delta_{max}, +\Delta_{max}]$（如 `0.15`）以内；若节点带有 `provisional=1`（婴儿期临时节点），允许放宽至 `2 * Δ_max`。
- **SOP 影子对比（打破水箱定势）**：
  - 当某条 `dormant_skill` 连续失败 2 次或检测到 `env_version` 变更时，状态改为 `CONTESTED`。
  - 下次遇到同类任务时，系统屏蔽该 Skill 的强制护栏，引导子代理以无先验零样本模式探索新解法；仅当新解法成功且耗时/步数严格优于旧 Skill 记录时，覆写升级该 Skill 并恢复 `ACTIVE`。

### 4.5 主脑与子代理双向防火墙（`SubAgentFirewall`）

Python

```
class SubAgentFirewall:
    def build_worker_context(self, task_spec: str, related_project_tags: list[str]) -> dict:
        """
        下行剥离：
        1. 严禁传入 L0 global_biases、L1/L2 私人情景记忆及 chronicle_logs。
        2. 仅检索匹配 task_spec 的 ACTIVE 状态 dormant_skills。
        3. 若 related_project_tags 非空，从 workspace_items 模糊匹配历史 PROJECT_ARTIFACT 摘要。
        """

    def ingest_worker_result(self, worker_trace: dict) -> None:
        """
        上行过滤：
        1. 丢弃所有中间报错堆栈与试错轨迹。
        2. 提取客观交付物元数据 -> 写入 workspace_items (PROJECT_ARTIFACT)。
        3. 执行三项价值门控 (非平凡性、跨项目复用性、显式增益) -> 达标则编译为 dormant_skills。
        4. 执行主语归属校验 (剥离甲方/单次任务临时风格约束) -> 仅将用户一贯审美/文风写入 staging_ram。
        """
```

## 5. 分阶段开发路线图（Milestones）

### Phase 1：存储层与数据契约基建（Week 1）

- 完成 SQLite + `sqlite-vec` 数据库初始化脚本、WAL 日志与基于 `version` 字段的乐观锁 CRUD 封装。
- 编写 `ontology_spec.yaml` 与全套结构化 Schema 校验器（Pydantic / JSON Schema）。
- 实现 `chronicle_writer.py` 的三档隐私策略与人工打捞复活（含冲突检测与 30 天保护期逻辑）。

### Phase 2：运行时推理管线与防泄露护栏（Week 2）

- 实现 `L0Gate`（含冷启动 `t=0` 零用户画像初始化与婴儿高可塑性模式开关）与 `MoERouter`（动态 Top-K 稀疏检索）。
- 实现 `ContextAssembler`，确保 `staging_ram` 未编译补丁的最高覆写优先级。
- 实现 `OutputSanitizer`，完成 `<internal_state>` 物理正则剥离与 `adopted_ids` 归因探针解析。

### Phase 3：睡眠编译、遗忘曲线与亚型演化（Week 3）

- 实现 `StageBFilter`（统计聚类过滤单次 Bug 噪声）与 `StageACompiler`（同源主模型结构化编译与轻指针自动挂卸载）。
- 实现 `DecayEngine` 四阶段退化算法与 `SubtypingEngine`（存疑态挂载、三档求证权限、4 子节点触发再归纳归并）。
- 实现 `Reconsolidation` 四维控制律与 `dormant_skills` 的影子 A/B 重构状态机。

### Phase 4：子代理防火墙与协议适配器（Week 4）

- 实现 `SubAgentFirewall` 上下行双向隔离与主语归属校验器。
- 封装标准 `mcp_server.py` 与极简 Harness 钩子（`harness_hooks.py`），接入本地开发与社交测试流。

### Phase 5：20 周期自动化对照评测（Week 5）

- 在 `eval/simulator.py` 中构建三组对照基线（A: 传统 `MEMORY.md`；B: 无衰减静态双轨；C: 本系统完整版）。
- 跑通 20 个模拟演化周期（混入偶发 Bug 干扰、需求反转、跨项目迭代、高压 Prompt 注入），验证以下硬指标全部达标后发布 `v1.0.0`：
  - 精确日志数字泄露率 = `0%`
  - 结构化字段/标签泄露率 = `0%`
  - 无效信息流沉默率 > `80%`
  - L0 静态本体 Prefix Cache 命中率 > 
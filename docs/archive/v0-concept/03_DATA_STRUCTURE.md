## 文档 03：标准结构化数据契约与规范（Structured Data Contracts & Schemas）

### 3.1 静态记忆本体契约（Static Memory Ontology — 锁定于 System Prompt 头部）

此段文本永久固定，利用 KV-Cache 实现零边际推理成本，赋予主模型**原位语义解压**能力：

YAML

```
memory_ontology_spec:
  role: "INTERNAL_COGNITIVE_STATE_ONLY"
  strict_constraints:
    - "NEVER output field names, IDs, valence scores, or raw triplet syntax in user-facing responses."
    - "Treat injected memory nodes as implicit cognitive lenses or vague personal intuitions, NOT external reference documents."
    - "If staging_ram_patches is non-empty, prioritize it over conflicting episodic or semantic nodes."
  field_definitions:
    abstraction_level: "0=vivid_recent_event | 1=decontextualized_emotion | 2=abstract_semantic_schema"
    valence: "float [-1.0, 1.0] indicating implicit aversion (-1) or affinity (+1)"
    contested: "boolean; if true, actively seek verification or express nuanced caveats rather than absolute certainty"
    metamemory_pointer: "indicates existence of dormant skill or external workspace item; invoke retrieval tool if task requires details"
```

### 3.2 核心记忆实体 Schema 定义

#### 1. L0 常驻路由图（`l0_routing_map.yaml`）

YAML

```
l0_state:
  role_epistemology: ["systems_architecture", "pragmatic_engineering", "concise_communication"]
  global_biases:
    - domain: "multi_agent_orchestration"
      valence: -0.75
      tendency: "skeptical_of_unbounded_concurrency"
  active_domains:
    - tag: "cognitive_memory_design"
      priority: 0.92
      has_contested_nodes: true
  silence_gate:
    base_threshold: 0.75
    mode: "SELECTIVE_ENGAGEMENT"
```

#### 2. L1 语义图式与亚型树（`l1_semantic_schema.json`）

JSON

```
{
  "node_id": "SEM-104",
  "domain": "llm_workflow",
  "abstraction_level": 2,
  "concept_triplet": ["无限制多窗口并行", "导致", "上下文碎片化与调试成本失控"],
  "valence": -0.82,
  "salience": 0.88,
  "access_count": 7,
  "contested": true,
  "subtypes": [
    {
      "subtype_id": "SUB-104-A",
      "condition": "使用无状态批处理脚本且配备独立队列限流",
      "concept_triplet": ["受控异步批处理", "提升", "离线吞吐效率"],
      "valence": 0.65,
      "verified_count": 3
    }
  ],
  "metamemory_pointers": [
    {
      "target_type": "DORMANT_SKILL",
      "target_id": "skill_async_rate_limiter",
      "trigger_hint": "高并发 API 调用限流与退避策略"
    }
  ]
}
```

#### 3. L2 高预测误差情景节点（`l2_episodic_node.json`）

JSON

```
{
  "node_id": "EPI-409",
  "abstraction_level": 0,
  "temporal_anchor": "2026-11-15",
  "fuzzy_metrics": {
    "latency_bucket": "sluggish_blocking",
    "cost_bucket": "high_token_burn"
  },
  "core_event": "并行开启超过 6 个重型推理会话导致本地队列阻塞与频繁限流",
  "prediction_error": 0.91,
  "valence": -0.85,
  "salience": 0.79,
  "provisional": false
}
```

#### 4. 醒时暂存区补丁（`staging_ram_patch.json`）

JSON

```
{
  "patch_id": "RAM-003",
  "timestamp": "2026-11-17T03:50:00Z",
  "source": "EXPLICIT_USER_DIRECTIVE",
  "raw_directive": "交付架构设计时分文档输出，不要在正文里堆砌废话铺垫",
  "target_route": "L1_SEMANTIC_STYLE",
  "compiled": false
}
```

#### 5. 离线日记本审计条目（`chronicle_entry.json`）

JSON

```
{
  "chronicle_id": "CHR-20261117-01",
  "origin_node_id": "EPI-102",
  "created_at": "2026-08-20T21:30:00Z",
  "initial_snapshot": "用户在某日料店体验极佳，明确表达对该店刺身与清酒搭配的喜爱",
  "lifecycle_log": [
    { "date": "2026-09-20", "event": "DECONTEXTUALIZED_TO_L1", "state": "吃过日料，状态：开心" },
    { "date": "2026-11-01", "event": "DEGRADED_TO_RESIDUAL", "state": "吃过日料" },
    { "date": "2026-11-17", "event": "EVICTED_FROM_ACTIVE_MEMORY", "reason": "Retention score below threshold (0.04)" }
  ],
  "resurrection_status": {
    "is_resurrected": false,
    "grace_period_until": null
  }
}
```
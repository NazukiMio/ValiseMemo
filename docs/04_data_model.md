# 04 数据模型

所有数据存放在一个 SQLite 文件里（WAL 模式）。下面的 DDL 是设计草案，字段名就是接口契约，后续代码和文档以本文为准。

## 4.1 时间：交互刻度与世界时间

系统里有两种时间，用途严格分开：

| 时间 | 定义 | 用途 | 不用于 |
|---|---|---|---|
| **交互刻度（tick）** | 用户本人消息的累计条数（`source = user`，宿主以用户身份插入的系统文本不算） | 记忆强度里的"近期使用"、待确认条目多久没有新证据 | — |
| **世界时间（`*_ts`）** | Unix 时间戳 | 回答"那天"类问题；有效期（计划截止、会过期的事实） | 记忆强度、归档 |

Agent 只在交互时"活着"。如果用交互之外的时钟来衰减记忆，低频使用的用户一回来，助理就失忆了。所以记忆的强弱只看重要度、证据、使用情况和交互刻度；世界时间只用来判断一件事在现实中是否已经过期。

这也意味着，评测"长期"效果需要的是**足够多的对话**，而不是足够长的日历跨度（见 [07 §7.4](07_evaluation.md#74-数据来源)）。

```sql
CREATE TABLE clock (
    id         INTEGER PRIMARY KEY CHECK (id = 1),
    tick       INTEGER NOT NULL DEFAULT 0   -- 当前交互刻度
);
```

## 4.2 原始记录（Records）

一切输入先落在这里，完整保留，是精确回溯与级联删除的依据。

```sql
CREATE TABLE records (
    record_id    TEXT PRIMARY KEY,
    session_id   TEXT NOT NULL,
    ts           INTEGER NOT NULL,
    tick         INTEGER NOT NULL,   -- 写入时的交互刻度
    role         TEXT NOT NULL,      -- 宿主给出的角色：user | assistant | tool | subagent | external
    source       TEXT NOT NULL,      -- 实际来源：user | host | assistant | tool:<name> | subagent:<id> | external:<feed>
    trust        TEXT NOT NULL,      -- high（用户本人） | medium（宿主注入、助理、工具） | low（子代理、外部）
    content      TEXT NOT NULL,      -- 写入前已完成密钥打码
    sensitivity  TEXT NOT NULL DEFAULT 'normal', -- normal | sensitive
    meta         TEXT                -- JSON：工具名、耗时等附加信息
);

CREATE VIRTUAL TABLE records_fts USING fts5(content, content='records', content_rowid='rowid');
```

- 形态确定的密钥、凭证、身份证号和卡号**在写入前打码**，数据库中不存这些明文；口语里写出的密码按最小原则保留（见 [06 §6.2](06_privacy_security.md#62-数据处理规则)）。
- `trust` 由 `source` 决定，不由内容决定。

## 4.3 暂存指令（Staging）

```sql
CREATE TABLE staging (
    staging_id   TEXT PRIMARY KEY,
    session_id   TEXT NOT NULL,
    record_id    TEXT NOT NULL REFERENCES records(record_id),
    directive    TEXT NOT NULL,      -- 用户原话或其精简
    created_ts   INTEGER NOT NULL,
    compiled     INTEGER NOT NULL DEFAULT 0
);
```

只有 `source = 'user'` 的记录能产生暂存指令。

## 4.4 记忆条目（Items）

```sql
CREATE TABLE items (
    item_id        TEXT PRIMARY KEY,
    partition      TEXT NOT NULL,    -- user | relation | self | procedural
    kind           TEXT NOT NULL,    -- 见下表
    gist           TEXT NOT NULL,    -- 一两句自然语言要点，≤ 120 字
    detail         TEXT,             -- 可选补充说明
    status         TEXT NOT NULL,    -- 见 4.5 状态机
    importance     INTEGER NOT NULL DEFAULT 2,  -- 1 低 | 2 普通 | 3 重要 | 4 核心
    source_type    TEXT NOT NULL,    -- user_stated | user_confirmed | assistant_inferred | subagent
    visibility     TEXT NOT NULL DEFAULT 'open',  -- open | private | sealed（见 06 §6.2；sealed 后续实现）
    aliases        TEXT NOT NULL DEFAULT '[]',    -- 检索别名（JSON，≤ 8，已打码）：参与召回索引，不渲染，不写入审计文本；墓碑和遗忘改写会清空
    scope          TEXT NOT NULL DEFAULT 'global',  -- global | project:<id> | person:<代号>
    parent_id      TEXT REFERENCES items(item_id),  -- 非空：是父条目的例外
    condition      TEXT,             -- 例外成立的条件（自然语言）
    supersedes_id  TEXT REFERENCES items(item_id),  -- 本条取代了哪条旧记忆
    valid_from_ts  INTEGER,
    valid_to_ts    INTEGER,          -- 有效期截止（被取代的时间，或计划、事实本身的截止）；早于当前时间即已过时
    tier           TEXT NOT NULL DEFAULT 'memory',  -- memory | agenda（时间线条目，见 13 章；不进画像与常规召回）
    occurs_from_ts INTEGER,          -- 时间线：事情发生的起止（含当天），不是信息成立的时间
    occurs_to_ts   INTEGER,
    occurs_precision TEXT,           -- day | weekend | week | month | season | year | approx
    suppressed     INTEGER NOT NULL DEFAULT 0,      -- 1：用户说过"别再提"，不主动注入
    locked         INTEGER NOT NULL DEFAULT 0,      -- 1：用户编排的正典内容，编译不得修改，只有用户能改
    evidence_count INTEGER NOT NULL DEFAULT 1,
    use_count      INTEGER NOT NULL DEFAULT 0,      -- 真正被用上的次数（规则见 05 §5.3），单纯被注入不计
    last_used_tick INTEGER,
    last_evidence_tick INTEGER NOT NULL,           -- 最近一次获得新证据时的刻度
    created_tick   INTEGER NOT NULL,
    updated_ts     INTEGER NOT NULL,
    version        INTEGER NOT NULL DEFAULT 1       -- 乐观锁
);
```

`account` 条目另有一个可选字段 `secret_ref TEXT`：指向宿主密码管理器、环境变量或命令的引用，**永远不是值**；写入时按 06 §6.2 的打码规则检查。该列等 M2 编译需要产出 `account` 条目时再加入表结构（M0 暂不实现）。

`intake` 分区不在本表，单独存放（4.7），从结构上保证外部信息不会混入。

`kind` 取值：

| kind | 含义 | 常见分区 |
|---|---|---|
| `preference` | 偏好、喜恶 | user |
| `fact` | 关于用户的客观事实 | user |
| `directive` | 用户要求助理以后怎么做 | user / procedural |
| `boundary` | 不要做、不要提的事 | user / relation |
| `plan` | 进行中的计划、事项 | user |
| `event` | 共同经历、发生过的事 | relation |
| `persona` | 助理人设与自我认知 | self |
| `style` | 表达风格、审美、工程风格 | user / self / procedural |
| `procedure` | 工具用法、SOP | procedural |
| `commitment` | 助理答应要做、尚未完成的事 | relation |
| `rule` | 周期性事实的规则与锚点（如轮班周期），注入时由程序推算当前值 | user |
| `environment` | 运行环境状态（账号、设备、已装工具、在用模型）；注入时带 `verify` 标签（使用前查证） | procedural |
| `account` | agent 自己的账号（服务、用户名、地址）；密码只存引用，见下 | self / procedural |
| `pointer` | 指向外部内容（skill、文件、任务、链接）的轻索引，`detail` 存目标位置 | 任意 |

示例：

```json
{
  "item_id": "it_8f2c",
  "partition": "user",
  "kind": "preference",
  "gist": "交付设计方案时希望分文档输出，正文不要铺垫",
  "status": "confirmed",
  "importance": 3,
  "source_type": "user_stated",
  "scope": "global",
  "evidence_count": 2,
  "created_tick": 412
}
```

例外子条目：

```json
{
  "item_id": "it_8f2d",
  "parent_id": "it_8f2c",
  "partition": "user",
  "kind": "preference",
  "gist": "临时问答时可以直接在对话里给完整答案，不必拆文档",
  "condition": "用户只是随口提问、没有要交付物时",
  "status": "tentative",
  "source_type": "assistant_inferred"
}
```

注入时渲染为（记忆块格式见 [05 §5.2](05_lifecycle.md#52-注入)）：

```text
- #a3 [preference] 交付设计方案时希望分文档输出，正文不要铺垫
  - #a4 [exception, tentative] 临时问答时可以直接在对话里给完整答案 | if: 用户只是随口提问、没有要交付物时
```

## 4.5 状态机

```
            note() / 编译抽取
                  │
                  ▼
             candidate ──(编译判定无价值)──▶ 丢弃（只留原始记录）
                  │
     ┌────────────┴─────────────┐
     │ 用户原话 / 用户确认       │ 助理推断
     ▼                           ▼
 confirmed ◀──(再次出现或用户确认)── tentative ──(长期无新证据)──▶ archived
     │  ▲
     │  └──(冲突解决)──┐
     ▼                │
 contested ───────────┘
     │
     └──(判定为时间更新)──▶ superseded（valid_to_ts 写入，新条目 supersedes_id 指向它）

 confirmed / tentative ──(时间更新，不经过冲突)──▶ superseded
 任意状态 ──(长期低分)──▶ archived（不注入，仍可 search）
 archived ──(用户或再次出现的新证据)──▶ tentative / confirmed（复活）
 任意状态 ──(用户 forget)──▶ 物理删除 + 级联（见 4.6）
```

存储层对来源的强制规则（M0 已实现，06 §6.3 的威胁对策）：

- `user_stated` 条目需要至少一条 `source = user` 的证据记录；例外：actor 是用户本人（控制面 `edit` 直接创建）时不要求，因为用户创建这个动作本身就是陈述。
- `assistant_inferred` 不能直接 `confirmed`；证据全部是 `trust = low` 的条目，编译和助理不能把它设为 `confirmed`，只有用户可以。
- `role = user` 与 `source = user` 必须同时成立；其余 role / source 组合目前不额外限制，M1 适配器按需要收紧。

| status | 会被注入吗 | 记忆块中的标签 |
|---|---|---|
| `candidate` | 否 | — |
| `tentative` | 是（检索命中时） | `tentative` |
| `confirmed` | 是 | 省略 |
| `contested` | 是 | `contested`，并附相互矛盾的两种说法 |
| `superseded` | 仅在用户明确追问上一版公开事实时，沿可唯一定位的当前条目的版本链检索 | `superseded until <date>` |
| `archived` | 否，`search` 显式要求时 | — |

## 4.6 派生关系（Lineage）与证据

```sql
CREATE TABLE item_evidence (
    item_id    TEXT NOT NULL REFERENCES items(item_id) ON DELETE CASCADE,
    record_id  TEXT NOT NULL REFERENCES records(record_id) ON DELETE CASCADE,
    relation   TEXT NOT NULL,        -- origin | supports | contradicts
    PRIMARY KEY (item_id, record_id)
);
```

用途：

- **保留期过期不级联**：原始记录到期删除时，删记录及其原文副本（暂存、采集区、续接卡、相关注入日志）并断开证据，条目和画像快照保留（没有证据行的条目即"依据已过期"）。只有用户主动遗忘才级联，且 `locked` 条目永远不被非用户 actor 删除。
- **级联删除**：用户要求忘掉某件事时，删除对应原始记录；只由被删记录支撑的条目一并删除；同时由其他记录支撑的条目（包括有独立证据的例外子条目，它脱离父条目、`parent_id` 清空）交给编译重写去掉相关内容，不删除；没有任何证据的例外子条目随父条目一起删除；`locked` 条目进重写队列时 `reason = forget_locked`，由控制面提示用户处理，编译不能改。常驻画像快照随之重建。
- **谱系要覆盖"模型看到过什么"，不只是"模型引用了什么"**（M-final-3 H1）：编译写入条目时，除了模型引用的记录，还要把本次请求里内容被抄进条目的记录也记为证据（`relation = context`）：判定为条目的 `gist` / `detail` / `condition` 与记录逐字共享 ≥ 4 个连续字符，或共享的关键词不少于 `sharesContent` 的阈值。`context` 证据不计入 `evidence_count`，不参与状态规则，只用于遗忘级联。**已知局限**：模型改写（不是逐字抄）而且没有引用的记录追踪不到，这类残留要靠用户在 `inspect` 里发现。
- **遗忘时再扫一遍（遗忘发生那一刻的兜底，M-final-4）**：编译时的上下文连接是启发式，抓不到短的逐字抄写（两个字的人名、短英文名、缩写、全角、被空格拆开的写法）。所以每次用户路径的遗忘，在删除记录之前，先对这些记录的文字做 NFKC 归一化、去空白与标点、大小写折叠，取出共享单元：连续 ≥ 2 个汉字、或 ≥ 2 个字母的英文词、或带数字的词；排除高频虚词表；再排除在库内文档频率过高的单元（出现在超过 `forget_sweep_df_max`（默认 30%）的记录或条目中）。然后在**所有保留下来的条目**（`gist` / `detail` / `condition`）里查找含有这些单元的条目，把它们当作"受牵连条目"走入队占位流程。宁可多占位、多一次重写，也不放过逐字抄写：漏掉是隐私泄漏，多占位只是成本，重写会从剩余证据恢复。
  **只算残留（M-fix-13，2026-11-18 真实冒烟）**：单元只有在其余保留的记录里都不再出现时才用于扫描——残留指"唯一依据就是被遗忘记录"的内容。否则遗忘礼物那一轮会因为共用"Mira"这个名字，把无关的 Mira 条目一起标成待重写。已知取舍：未引用的条目若抄的文字在另一条保留记录里也有，不会被标；那条保留记录本身仍在，可单独遗忘，之后扫描会抓到该条目。
- **历史版本也参与扫描。** 同一批无存活依据的文字单元会检查保存的画像、注入文本和条目编辑的审计文本。命中的画像和注入记录会删除，命中的审计文本会清空。注入文本中的规则标签和轮班位置等生成格式与实际内容分别处理。旧日志只保存扁平文本，手写内容若恰好完整仿照同一位置的轮班格式，可能无法区分。保留的注入若引用了被删除的画像，只删除含有被遗忘文字单元的关联反馈，再清除快照引用。若当前条目已更正且没有其他遗忘依据，历史文本的命中不会把该条目送入重写队列。
- **遗忘的结果里要如实列出牵连条目**：`ForgetResult` 和命令行输出列出被占位的条目数，并提醒"改写（非逐字）的内容不被追踪，可用 `inspect items --text` 自查"。
- **待重写条目立刻去掉被遗忘的原文**：遗忘使某条保留下来的条目进入重写队列时，立即把它的 `gist` / `detail` / `condition` 置为占位（`[pending rewrite]`），证据和元数据保留；占位条目不被召回、不进入常驻画像，直到编译用剩余证据重写为止。这样磁盘上的 0 残留不依赖编译何时运行。
- **可解释**：用户问"你为什么觉得我喜欢 X"，可以指出依据。

## 4.7 采集区（Intake）

```sql
CREATE TABLE intake (
    intake_id     TEXT PRIMARY KEY,
    record_id     TEXT NOT NULL REFERENCES records(record_id),
    feed          TEXT NOT NULL,     -- 来源渠道
    url           TEXT,
    title         TEXT NOT NULL,
    summary       TEXT NOT NULL,
    assessment    TEXT,              -- 助理的评估：和用户有什么关系、值不值得推荐
    status        TEXT NOT NULL,     -- new | assessed | proposed | accepted | rejected | expired
    promoted_item_id TEXT REFERENCES items(item_id),
    created_ts    INTEGER NOT NULL
);
```

只有 `status = accepted`（用户明确同意）时才生成 `items` 条目，`source_type` 记为 `user_confirmed`。

## 4.8 程序性记忆索引

```sql
CREATE TABLE skills_index (
    skill_id      TEXT PRIMARY KEY,
    path          TEXT NOT NULL,     -- 宿主兼容的 skill 目录
    description   TEXT NOT NULL,     -- 常驻的一行描述
    status        TEXT NOT NULL DEFAULT 'active',  -- active | contested | deprecated
    env_version   TEXT,              -- 绑定的工具链版本
    fail_streak   INTEGER NOT NULL DEFAULT 0,
    last_used_tick INTEGER,
    updated_ts    INTEGER NOT NULL
);
```

## 4.9 向量（可选）

```sql
-- 每个 embedding 模型一张表，换模型时新建表、后台重算，再切换
CREATE VIRTUAL TABLE item_vec_<model_key> USING vec0(
    item_id TEXT PRIMARY KEY,
    embedding FLOAT[<dim>]
);

CREATE TABLE embed_models (
    model_key  TEXT PRIMARY KEY,
    model_name TEXT NOT NULL,
    dim        INTEGER NOT NULL,
    active     INTEGER NOT NULL DEFAULT 0
);
```

## 4.10 常驻画像快照

```sql
CREATE TABLE profile_snapshots (
    snapshot_id     TEXT PRIMARY KEY,
    created_ts      INTEGER NOT NULL,
    content         TEXT NOT NULL,   -- 已渲染的常驻画像（自然语言段落）
    token_estimate  INTEGER NOT NULL,
    item_ids        TEXT NOT NULL    -- JSON 数组：由哪些条目生成
);
```

`session_start` 返回最新快照，并在该会话内保持不变。

## 4.11 审计日志

```sql
CREATE TABLE audit_log (
    ts       INTEGER NOT NULL,
    actor    TEXT NOT NULL,          -- user | compiler | assistant
    action   TEXT NOT NULL,          -- create | update | status_change | forget | export | promote ...
    target   TEXT NOT NULL,
    before   TEXT,                   -- JSON；forget 操作不保存被删内容
    after    TEXT
);
```

用户的编辑可以按审计日志撤销；`forget` 操作只记录"删了什么类型、多少条"，不保存被删内容本身。`create` 审计只存元数据，不存要点正文；丢弃候选时清掉它之前的审计行，只留一条 `discard`。按时间段遗忘（`forgetRange`）会把该时段审计行的 `before` / `after` 置空，行本身保留，所以那段时间的编辑不能再撤销。

## 4.12 逻辑会话

记忆层自己维护会话边界，不依赖宿主是否开新会话（原因见 [05 §5.11](05_lifecycle.md#511-会话续接防止巨型会话)）。本文其他地方的 `session_id` 均指逻辑会话。

```sql
CREATE TABLE sessions (
    session_id       TEXT PRIMARY KEY,   -- 逻辑会话
    host_session_id  TEXT,               -- 宿主的会话标识；宿主未轮转时多个逻辑会话共用一个
    start_ts         INTEGER NOT NULL,
    end_ts           INTEGER,
    start_tick       INTEGER NOT NULL,
    end_tick         INTEGER,
    end_reason       TEXT,               -- idle | soft_tokens | hard_tokens | max_turns | day_boundary | user_new | host_new
    host_rotated     INTEGER NOT NULL DEFAULT 0,  -- 1：宿主真正开了新会话；0：只做了逻辑切分
    handoff          TEXT,               -- 带入下一个会话的续接卡（自然语言）
    handoff_expired  INTEGER NOT NULL DEFAULT 0,
    compiled         INTEGER NOT NULL DEFAULT 0
);
```

## 4.13 注入日志与反馈

记忆系统出错时，用户看到的只是"它又忘了"。要追查原因，必须知道当时注入了什么。这两张表是开发期的调试器，也是自用体验期的主要工具（[07 §7.7](07_evaluation.md#77-自用体验期)）。

```sql
CREATE TABLE injections (
    injection_id   TEXT PRIMARY KEY,
    session_id     TEXT NOT NULL,
    record_id      TEXT NOT NULL REFERENCES records(record_id),  -- 触发这次注入的用户消息
    snapshot_id    TEXT REFERENCES profile_snapshots(snapshot_id),
    rendered       TEXT NOT NULL,      -- 本轮实际注入的 <memory> 文本
    staging_ids    TEXT NOT NULL DEFAULT '[]',  -- JSON 数组：本轮 <directives> 用到的暂存指令
    handoff_from   TEXT,               -- 本轮 <handoff> 来自哪个逻辑会话（无则 NULL）
    item_ids       TEXT NOT NULL,      -- JSON 数组：召回的条目及其分数
    token_estimate INTEGER NOT NULL
);

CREATE TABLE feedback (
    feedback_id    TEXT PRIMARY KEY,
    ts             INTEGER NOT NULL,
    session_id     TEXT NOT NULL,
    injection_id   TEXT REFERENCES injections(injection_id),  -- 自动关联最近一次注入
    kind           TEXT,               -- forgot | wrong | should_not_mention | persona_drift | other
    text           TEXT NOT NULL,      -- 用户的一句话
    resolved       INTEGER NOT NULL DEFAULT 0
);
```

`staging_ids` 和 `handoff_from` 是为遗忘准备的：暂存指令和续接卡会在之后的轮次、甚至下一个会话里再次注入，`forget` 要靠这两列找到它们的副本（见 4.14）。遗忘（用户路径）删除某条注入日志时，关联到它的反馈一并删除：反馈是用户对那条记忆说的话，可能带着被遗忘的内容；保留期过期时则保留反馈、`injection_id` 置空，注入日志照删（`injections.record_id` 不可空，与"关联反馈的注入不清理"冲突时，以隐私优先）。注入日志按条数或天数滚动清理，默认保留最近 30 天的交互量即可；与反馈关联的注入记录不清理。

## 4.14 遗忘后的重写队列与标记（M0 新增）

级联删除（4.6）时，仍有其他依据的条目要由编译重写，去掉被遗忘的内容；常驻画像快照被删后要由编译重建。这两件事需要落盘，等编译来处理：

```sql
CREATE TABLE rewrite_queue (
    item_id     TEXT PRIMARY KEY REFERENCES items(item_id) ON DELETE CASCADE,
    reason      TEXT NOT NULL,       -- forget | forget_locked（锁定条目，交用户处理）
    queued_ts   INTEGER NOT NULL
);

CREATE TABLE flags (
    name   TEXT PRIMARY KEY,         -- 如 profile_dirty
    value  TEXT NOT NULL
);
```

队列只存 ID，不存被遗忘的内容；入队的条目当场改为占位文本（见 4.6），所以队列里的条目不再带着原文等待重写。`forget` 还会做这些：删除涉及被删条目、被删暂存指令（`staging_ids`）或被清空续接卡（`handoff_from`）的注入日志与快照（用户路径的遗忘同时删除与这些注入日志关联的反馈；保留期过期则保留反馈、`injection_id` 置空，见 4.13）、清空相关逻辑会话的续接卡、删除被删条目的审计记录，并合并 FTS 索引、开启 `secure_delete`、截断 WAL，保证磁盘上不留明文。待重写条目自身的旧审计记录由 M2 编译重写时一并处理。

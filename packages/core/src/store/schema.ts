// DDL from docs/04_data_model.md. Column names are the interface contract.
// Additions beyond 04 are marked "M0 addition".

export const MIGRATIONS: readonly string[] = [
  /* v1 */ `
CREATE TABLE clock (
    id         INTEGER PRIMARY KEY CHECK (id = 1),
    tick       INTEGER NOT NULL DEFAULT 0
);
INSERT INTO clock (id, tick) VALUES (1, 0);

CREATE TABLE sessions (
    session_id       TEXT PRIMARY KEY,
    host_session_id  TEXT,
    start_ts         INTEGER NOT NULL,
    end_ts           INTEGER,
    start_tick       INTEGER NOT NULL,
    end_tick         INTEGER,
    end_reason       TEXT,
    host_rotated     INTEGER NOT NULL DEFAULT 0,
    handoff          TEXT,
    handoff_expired  INTEGER NOT NULL DEFAULT 0,
    compiled         INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE records (
    record_id    TEXT PRIMARY KEY,
    session_id   TEXT NOT NULL,
    ts           INTEGER NOT NULL,
    tick         INTEGER NOT NULL,
    role         TEXT NOT NULL CHECK (role IN ('user','assistant','tool','subagent','external')),
    source       TEXT NOT NULL,
    trust        TEXT NOT NULL CHECK (trust IN ('high','medium','low')),
    content      TEXT NOT NULL,
    sensitivity  TEXT NOT NULL DEFAULT 'normal' CHECK (sensitivity IN ('normal','sensitive')),
    meta         TEXT
);
CREATE INDEX records_session ON records(session_id);
CREATE INDEX records_ts ON records(ts);

CREATE VIRTUAL TABLE records_fts USING fts5(content, content='records', content_rowid='rowid');
-- M0 addition: keep the external-content FTS index in sync.
CREATE TRIGGER records_ai AFTER INSERT ON records BEGIN
  INSERT INTO records_fts(rowid, content) VALUES (new.rowid, new.content);
END;
CREATE TRIGGER records_ad AFTER DELETE ON records BEGIN
  INSERT INTO records_fts(records_fts, rowid, content) VALUES ('delete', old.rowid, old.content);
END;
CREATE TRIGGER records_au AFTER UPDATE OF content ON records BEGIN
  INSERT INTO records_fts(records_fts, rowid, content) VALUES ('delete', old.rowid, old.content);
  INSERT INTO records_fts(rowid, content) VALUES (new.rowid, new.content);
END;

CREATE TABLE staging (
    staging_id   TEXT PRIMARY KEY,
    session_id   TEXT NOT NULL,
    record_id    TEXT NOT NULL REFERENCES records(record_id),
    directive    TEXT NOT NULL,
    created_ts   INTEGER NOT NULL,
    compiled     INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE items (
    item_id        TEXT PRIMARY KEY,
    partition      TEXT NOT NULL CHECK (partition IN ('user','relation','self','procedural')),
    kind           TEXT NOT NULL,
    gist           TEXT NOT NULL,
    detail         TEXT,
    status         TEXT NOT NULL CHECK (status IN ('candidate','tentative','confirmed','contested','superseded','archived')),
    importance     INTEGER NOT NULL DEFAULT 2 CHECK (importance BETWEEN 1 AND 4),
    source_type    TEXT NOT NULL CHECK (source_type IN ('user_stated','user_confirmed','assistant_inferred','subagent')),
    sensitivity    TEXT NOT NULL DEFAULT 'normal' CHECK (sensitivity IN ('normal','sensitive')),
    scope          TEXT NOT NULL DEFAULT 'global',
    parent_id      TEXT REFERENCES items(item_id),
    condition      TEXT,
    supersedes_id  TEXT REFERENCES items(item_id),
    valid_from_ts  INTEGER,
    valid_to_ts    INTEGER,
    suppressed     INTEGER NOT NULL DEFAULT 0,
    locked         INTEGER NOT NULL DEFAULT 0,
    evidence_count INTEGER NOT NULL DEFAULT 1,
    use_count      INTEGER NOT NULL DEFAULT 0,
    last_used_tick INTEGER,
    last_evidence_tick INTEGER NOT NULL,
    created_tick   INTEGER NOT NULL,
    updated_ts     INTEGER NOT NULL,
    version        INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX items_status ON items(status);
CREATE INDEX items_parent ON items(parent_id);

CREATE TABLE item_evidence (
    item_id    TEXT NOT NULL REFERENCES items(item_id) ON DELETE CASCADE,
    record_id  TEXT NOT NULL REFERENCES records(record_id) ON DELETE CASCADE,
    relation   TEXT NOT NULL CHECK (relation IN ('origin','supports','contradicts')),
    PRIMARY KEY (item_id, record_id)
);
CREATE INDEX item_evidence_record ON item_evidence(record_id);

CREATE TABLE intake (
    intake_id     TEXT PRIMARY KEY,
    record_id     TEXT NOT NULL REFERENCES records(record_id),
    feed          TEXT NOT NULL,
    url           TEXT,
    title         TEXT NOT NULL,
    summary       TEXT NOT NULL,
    assessment    TEXT,
    status        TEXT NOT NULL CHECK (status IN ('new','assessed','proposed','accepted','rejected','expired')),
    promoted_item_id TEXT REFERENCES items(item_id),
    created_ts    INTEGER NOT NULL
);

CREATE TABLE skills_index (
    skill_id      TEXT PRIMARY KEY,
    path          TEXT NOT NULL,
    description   TEXT NOT NULL,
    status        TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','contested','deprecated')),
    env_version   TEXT,
    fail_streak   INTEGER NOT NULL DEFAULT 0,
    last_used_tick INTEGER,
    updated_ts    INTEGER NOT NULL
);

-- Vector tables (item_vec_<model_key>: item_id, row_key, Float32 vec BLOB) are plain tables created when a model is
-- activated (store/vectors.ts); only one model is active and switching drops the old model's table.
CREATE TABLE embed_models (
    model_key  TEXT PRIMARY KEY,
    model_name TEXT NOT NULL,
    dim        INTEGER NOT NULL,
    active     INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE profile_snapshots (
    snapshot_id     TEXT PRIMARY KEY,
    created_ts      INTEGER NOT NULL,
    content         TEXT NOT NULL,
    token_estimate  INTEGER NOT NULL,
    item_ids        TEXT NOT NULL
);

CREATE TABLE audit_log (
    ts       INTEGER NOT NULL,
    actor    TEXT NOT NULL CHECK (actor IN ('user','compiler','assistant')),
    action   TEXT NOT NULL,
    target   TEXT NOT NULL,
    before   TEXT,
    after    TEXT
);
CREATE INDEX audit_target ON audit_log(target);

CREATE TABLE injections (
    injection_id   TEXT PRIMARY KEY,
    session_id     TEXT NOT NULL,
    record_id      TEXT NOT NULL REFERENCES records(record_id),
    snapshot_id    TEXT REFERENCES profile_snapshots(snapshot_id),
    rendered       TEXT NOT NULL,
    item_ids       TEXT NOT NULL,
    token_estimate INTEGER NOT NULL
);
CREATE INDEX injections_session ON injections(session_id);

CREATE TABLE feedback (
    feedback_id    TEXT PRIMARY KEY,
    ts             INTEGER NOT NULL,
    session_id     TEXT NOT NULL,
    injection_id   TEXT REFERENCES injections(injection_id),
    kind           TEXT CHECK (kind IN ('forgot','wrong','should_not_mention','persona_drift','other')),
    text           TEXT NOT NULL,
    resolved       INTEGER NOT NULL DEFAULT 0
);

-- M0 addition: items whose remaining evidence survives a forget and must be rewritten
-- by the compiler to drop the forgotten content (04 §4.6). Holds no content, only ids.
CREATE TABLE rewrite_queue (
    item_id     TEXT PRIMARY KEY REFERENCES items(item_id) ON DELETE CASCADE,
    reason      TEXT NOT NULL,
    queued_ts   INTEGER NOT NULL
);

-- M0 addition: set when snapshots were dropped by a forget; compiler rebuilds the profile.
CREATE TABLE flags (
    name   TEXT PRIMARY KEY,
    value  TEXT NOT NULL
);
`,
  /* v2: injection-log columns for forgetting (04 §4.13, M0-fix-3 H2) */ `
ALTER TABLE injections ADD COLUMN staging_ids TEXT NOT NULL DEFAULT '[]';
ALTER TABLE injections ADD COLUMN handoff_from TEXT;
`,
  /* v3: context evidence (04 §4.6, M-final-3 H1). SQLite cannot widen a CHECK in place: rebuild the table. */ `
CREATE TABLE item_evidence_v3 (
    item_id    TEXT NOT NULL REFERENCES items(item_id) ON DELETE CASCADE,
    record_id  TEXT NOT NULL REFERENCES records(record_id) ON DELETE CASCADE,
    relation   TEXT NOT NULL CHECK (relation IN ('origin','supports','contradicts','context')),
    PRIMARY KEY (item_id, record_id)
);
INSERT INTO item_evidence_v3 (item_id, record_id, relation) SELECT item_id, record_id, relation FROM item_evidence;
DROP TABLE item_evidence;
ALTER TABLE item_evidence_v3 RENAME TO item_evidence;
CREATE INDEX item_evidence_record ON item_evidence(record_id);
`,
  /*
   * v4: visibility tiers replace the item-level sensitivity flag (06 §6.2, M-priv-1). sensitive → private.
   * A candidate held back only for sensitivity → tentative: under the default preset nothing waits on consent.
   * The column CHECK goes with the dropped column.
   */ `
ALTER TABLE items ADD COLUMN visibility TEXT NOT NULL DEFAULT 'open' CHECK (visibility IN ('open','private','sealed'));
UPDATE items SET visibility = 'private' WHERE sensitivity = 'sensitive';
UPDATE items SET status = 'tentative' WHERE sensitivity = 'sensitive' AND status = 'candidate';
ALTER TABLE items DROP COLUMN sensitivity;
`,
  /* v5: retrieval aliases (M-fix-14): a JSON array, indexed for recall, never rendered. */ `
ALTER TABLE items ADD COLUMN aliases TEXT NOT NULL DEFAULT '[]';
`,
  /* v6: verified archive anchors. Existing citations still resolve without an anchor. */ `
ALTER TABLE item_evidence ADD COLUMN quote TEXT;
`,
  /* v7: Hermes logical forget masks and single-use physical deletion previews. */ `
CREATE TABLE experience_forgotten_items (
    item_id TEXT PRIMARY KEY REFERENCES items(item_id) ON DELETE CASCADE
);
CREATE TABLE experience_forgotten_spans (
    record_id TEXT NOT NULL REFERENCES records(record_id) ON DELETE CASCADE,
    start     INTEGER NOT NULL CHECK (start >= 0),
    end       INTEGER NOT NULL CHECK (end > start),
    PRIMARY KEY (record_id, start, end)
);
CREATE TABLE experience_forget_confirmations (
    confirmation_id TEXT PRIMARY KEY,
    session_id      TEXT NOT NULL REFERENCES sessions(session_id),
    item_ids        TEXT NOT NULL,
    impact_hash     TEXT NOT NULL,
    request_tick    INTEGER NOT NULL
);
`,
  /*
   * v8: service (v2 API, docs/09 §9.3). records.source_agent names the host agent; old rows stay NULL.
   * v2_sessions maps (agent, host session) to the logical session and holds its frozen profile and handles;
   * v2_turns holds per-user-turn state; v2_bindings maps a host process id to its host session (MCP binding).
   */ `
ALTER TABLE records ADD COLUMN source_agent TEXT;
CREATE TABLE v2_sessions (
    session_id      TEXT PRIMARY KEY REFERENCES sessions(session_id),
    handle          TEXT NOT NULL,
    agent           TEXT NOT NULL,
    host_session_id TEXT NOT NULL,
    profile         TEXT NOT NULL DEFAULT '',
    snapshot_id     TEXT,
    profile_items   TEXT NOT NULL DEFAULT '[]',
    handles         TEXT NOT NULL DEFAULT '[]',
    generation      INTEGER NOT NULL DEFAULT -1,
    last_active_ts  INTEGER NOT NULL
) STRICT;
CREATE INDEX v2_sessions_handle ON v2_sessions(handle);
CREATE TABLE v2_turns (
    record_id       TEXT PRIMARY KEY REFERENCES records(record_id) ON DELETE CASCADE,
    session_id      TEXT NOT NULL REFERENCES sessions(session_id),
    injection_id    TEXT REFERENCES injections(injection_id) ON DELETE SET NULL,
    remember_status TEXT
) STRICT;
CREATE TABLE v2_bindings (
    agent           TEXT NOT NULL,
    host_pid        INTEGER NOT NULL,
    host_session_id TEXT NOT NULL,
    updated_ts      INTEGER NOT NULL,
    PRIMARY KEY (agent, host_pid)
) STRICT;
CREATE TRIGGER v2_forget_insert AFTER INSERT ON flags WHEN NEW.name = 'forget_generation'
BEGIN UPDATE v2_sessions SET profile = '', snapshot_id = NULL, profile_items = '[]', generation = -1; END;
CREATE TRIGGER v2_forget_update AFTER UPDATE OF value ON flags WHEN NEW.name = 'forget_generation'
BEGIN UPDATE v2_sessions SET profile = '', snapshot_id = NULL, profile_items = '[]', generation = -1; END;
CREATE TRIGGER v2_restrict_item AFTER UPDATE OF visibility, suppressed ON items
WHEN NEW.visibility <> 'open' OR NEW.suppressed <> 0
BEGIN
  UPDATE v2_sessions SET profile = '', snapshot_id = NULL, profile_items = '[]', generation = -1
    WHERE session_id IN (SELECT s.session_id FROM v2_sessions s, json_each(s.profile_items) ids WHERE ids.value = NEW.item_id);
END;
`,
  // P4-cue-1: write-time "applies when" cues per item (derived data: never rendered, audited or exported).
  // Bound to the item's row key (retrieve/hybrid.ts rowKey): an edited or superseded item's cues are never used.
  `
CREATE TABLE item_cues (
    item_id      TEXT PRIMARY KEY,
    row_key      TEXT NOT NULL,
    status       TEXT NOT NULL CHECK (status IN ('ok','failed')),
    attempts     INTEGER NOT NULL DEFAULT 0,
    cues         TEXT NOT NULL DEFAULT '[]',
    prompt_hash  TEXT NOT NULL,
    updated_ts   INTEGER NOT NULL
) STRICT;
`,
  // IAM-1: the privacy category the compile already parses is stored (nullable: items written before IAM-1 keep
  // null, no backfill), and owner-created roles and policy groups (iam/store.ts). Built-in principals are code.
  `
ALTER TABLE items ADD COLUMN category TEXT CHECK (category IS NULL OR category IN ('health','money','intimacy','trauma','others'));
CREATE TABLE iam_policy_groups (
    name        TEXT PRIMARY KEY,
    body        TEXT NOT NULL,
    created_by  TEXT NOT NULL,
    created_ts  INTEGER NOT NULL
) STRICT;
CREATE TABLE iam_roles (
    name        TEXT PRIMARY KEY,
    created_by  TEXT NOT NULL,
    created_ts  INTEGER NOT NULL
) STRICT;
CREATE TABLE iam_role_policies (
    role        TEXT NOT NULL REFERENCES iam_roles(name) ON DELETE CASCADE,
    policy      TEXT NOT NULL REFERENCES iam_policy_groups(name) ON DELETE CASCADE,
    attached_by TEXT NOT NULL,
    attached_ts INTEGER NOT NULL,
    PRIMARY KEY (role, policy)
) STRICT;
`,
  // USE-1: the items each user turn was shown besides its own recall (the session's frozen profile and the care
  // area, as ids), so the use pass can judge a reply against exactly what was injected. Nullable: older turns
  // keep null and are judged on their recall injection only.
  `
ALTER TABLE v2_sessions ADD COLUMN care_items TEXT NOT NULL DEFAULT '[]';
ALTER TABLE v2_turns ADD COLUMN frozen_ids TEXT;
`,
  // USE-2: standing items (style, directive, boundary) are credited at most once per session. The cap keeps its
  // own ids-only table so pruning or scrubbing audit rows cannot reopen it; a forgotten item drops its rows.
  `
CREATE TABLE use_session_credits (
    session_id TEXT NOT NULL,
    item_id    TEXT NOT NULL REFERENCES items(item_id) ON DELETE CASCADE,
    PRIMARY KEY (session_id, item_id)
) STRICT;
`,
  // HERMES-V2: host message ids (one row per host message the service recorded) make turn.user and
  // turn.assistant idempotent per host message and name the host messages whose record was deleted, so the host
  // can mask them in its own transcript. A turn that rolled over carries the handoff source record.
  `
CREATE TABLE host_messages (
    agent           TEXT NOT NULL,
    host_message_id TEXT NOT NULL,
    session_id      TEXT NOT NULL,
    record_id       TEXT REFERENCES records(record_id) ON DELETE SET NULL,
    PRIMARY KEY (agent, host_message_id)
) STRICT;
CREATE INDEX host_messages_session ON host_messages(session_id);
ALTER TABLE v2_turns ADD COLUMN handoff_record TEXT;
`,
  // MIGRATE-1: what a migration import already wrote, by a hash of the source line (never its text), so a re-import
  // adds nothing. A forget keeps the hash with record_id NULL, so forgotten text is never imported again.
  `
CREATE TABLE migrate_imports (
    hash        TEXT PRIMARY KEY,
    kind        TEXT NOT NULL CHECK (kind IN ('message','memory','failure')),
    record_id   TEXT REFERENCES records(record_id) ON DELETE SET NULL,
    created_ts  INTEGER NOT NULL
) STRICT;
CREATE INDEX migrate_imports_record ON migrate_imports(record_id);
`,
  // PERSON-1: structured item subject ('user' or 'person:<person_id>') and person cards (docs/10).
  `
ALTER TABLE items ADD COLUMN subject TEXT NOT NULL DEFAULT 'user' CHECK (subject = 'user' OR subject LIKE 'person:%');
CREATE INDEX items_subject ON items(subject);
CREATE TABLE people (
    person_id     TEXT PRIMARY KEY,
    display_name  TEXT NOT NULL,
    aliases       TEXT NOT NULL DEFAULT '[]',
    relation      TEXT,
    status        TEXT NOT NULL DEFAULT 'tentative' CHECK (status IN ('tentative', 'confirmed')),
    mention_count INTEGER NOT NULL DEFAULT 1,
    first_ts      INTEGER NOT NULL,
    last_ts       INTEGER NOT NULL,
    last_tick     INTEGER NOT NULL,
    session_ids   TEXT NOT NULL DEFAULT '[]',
    entity_id     TEXT
) STRICT;
CREATE INDEX people_status ON people(status, mention_count DESC);
`,
  // AG-1: timeline tier (docs/13 §13.3). Agenda rows are dated events and plans kept apart from memory; occurs_* is
  // when the thing happens (not when the information holds). createItem requires both dates and a precision on an
  // agenda row. Existing rows become tier 'memory' with null occurs_*.
  `
ALTER TABLE items ADD COLUMN tier TEXT NOT NULL DEFAULT 'memory' CHECK (tier IN ('memory', 'agenda'));
ALTER TABLE items ADD COLUMN occurs_from_ts INTEGER;
ALTER TABLE items ADD COLUMN occurs_to_ts INTEGER
  CHECK (occurs_to_ts IS NULL OR occurs_from_ts IS NULL OR occurs_from_ts <= occurs_to_ts);
ALTER TABLE items ADD COLUMN occurs_precision TEXT
  CHECK (occurs_precision IS NULL OR occurs_precision IN ('day', 'weekend', 'week', 'month', 'season', 'year', 'approx'));
CREATE INDEX items_agenda_occurs ON items(occurs_from_ts, occurs_to_ts) WHERE tier = 'agenda';
`,
  // AG-3 round 4: the principal a turn was rendered for. A replay of a repeated host message reuses the stored context
  // only for the same principal; rows from before this migration (NULL) never replay (fail-closed).
  `
ALTER TABLE v2_turns ADD COLUMN principal TEXT;
`,
  // TE-1: keep agenda anchors with their redacted source quote, under the same evidence lifecycle.
  `
ALTER TABLE item_evidence ADD COLUMN agenda_anchor TEXT;
ALTER TABLE item_evidence ADD COLUMN agenda_anchor_vague INTEGER NOT NULL DEFAULT 0 CHECK (agenda_anchor_vague IN (0, 1));
`,
];

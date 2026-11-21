import { createInterface } from 'node:readline';
import { dirname, join, resolve } from 'node:path';
import {
  appendRecord, checkRollover, closeSession, detectNewSessionRequest, forgetGeneration,
  frozenExperienceProfile, getFlag, getRecord, HandleMap, openSession, openStore,
  preTurn, renderMemoryBlock, renderProfile, resolveConfig, rollover, setFlag, STATIC_INSTRUCTIONS, tx,
  secrecyRequested,
  type Db, type FrozenProfile, type RecordRow, type RetrieveConfig, type RolloverConfig,
} from '../../packages/core/src/index.ts';
import { neutralizeTags, oneLine } from '../../packages/core/src/retrieve/render.ts';
import { buildHybridCandidates } from '../../packages/core/src/retrieve/hybrid.ts';
import {
  applyExperienceBatch, pendingExperienceUserTurns, prepareExperienceBatch, type PreparedExperienceBatch,
} from '../../packages/core/src/compile/experience.ts';
import {
  correctExperience, experienceCorrectionDirectives, forgetExperience, lookupExperience, rememberExperience,
  type ExperienceAccess,
} from '../../packages/core/src/control/experience.ts';
import { detectExperienceRemember, markExperienceControl } from '../../packages/core/src/capture/experience.ts';
import { experienceRecordPrivacy, experienceVisibleRecordText } from '../../packages/core/src/store/experience.ts';
import { reconcileScheduleCalendar, runSchedule, type ScheduleCalendarEvent, type ScheduleRequest } from './schedule.ts';

interface Config {
  database: string;
  owner: string;
  mode: 'shadow' | 'active';
  embeddingsUrl?: string;
  sqliteVecPath?: string;
  modelLocation: 'local' | 'cloud';
  compileLocation: 'local' | 'cloud';
  compileEnabled?: boolean;
  compileMinTurns: number;
  timezone?: string;
  rollover?: Partial<RolloverConfig>;
}

interface HostMessage {
  uid: string;
  platformId?: string;
  role: 'user' | 'assistant' | 'tool';
  text: string;
  ts: number;
  toolName?: string;
  toolCalls?: unknown[];
  toolOccurrence?: string;
}

interface FrozenState {
  session_id: string;
  profile: string;
  snapshot_id: string | null;
  profile_items: string;
  handles: string;
  generation: number;
}

function excerpt(text: string, length: number): string {
  return [...oneLine(text).replace(/<(\/?)(corrections|temporary-override)\b/gi, '&lt;$1$2')].slice(0, length).join('');
}

const NEXT_ACTION = /(?:^|[。.!?！？]\s*)(?:下一步[，,:： ]?|接下来我会|我接下来会|Next(?: step)?[,:]\s*|I(?:'ll| will) next\s+)[^。!?！？\n]{2,150}/i;
const TEMPORARY = /\b(?:just this time|this time only|for this (?:task|message))\b|仅此一次|这次|本次|当前任务/i;

interface SeenMessage {
  session_id: string;
  record_id: string | null;
  injection_id: string | null;
  handoff_record: string | null;
  model_location: Config['modelLocation'] | null;
  remember_status: string | null;
}

interface TurnRequest {
  host: string;
  current: HostMessage;
  contextTokens?: number;
  contextWindow?: number;
  modelLocation?: Config['modelLocation'];
}

interface RecoveryAnchor extends Pick<HostMessage, 'uid' | 'platformId'> {
  tailUids: string[];
}

function initialize(db: Db, cfg: Config) {
  tx(db, () => {
    const owner = getFlag(db, 'hermes_owner');
    if (owner && owner !== cfg.owner) throw new Error('OwnerMismatch');
    if (!owner && db.prepare('SELECT 1 FROM records LIMIT 1').get()) throw new Error('UnownedStore');
    setFlag(db, 'hermes_owner', cfg.owner);
    if (cfg.mode === 'active' && cfg.compileEnabled === false) {
      setFlag(db, 'hermes_compile_state', JSON.stringify({ state: 'disabled', attempts: 0 }));
    }
    db.exec(`
      CREATE TABLE IF NOT EXISTS hermes_hosts (
        host_id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES sessions(session_id)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS hermes_frozen (
        session_id TEXT PRIMARY KEY REFERENCES sessions(session_id),
        profile TEXT NOT NULL,
        snapshot_id TEXT,
        profile_items TEXT NOT NULL,
        handles TEXT NOT NULL DEFAULT '[]',
        generation INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS hermes_messages (
        uid TEXT PRIMARY KEY,
        platform_id TEXT UNIQUE,
        session_id TEXT NOT NULL REFERENCES sessions(session_id),
        record_id TEXT REFERENCES records(record_id) ON DELETE SET NULL,
        injection_id TEXT REFERENCES injections(injection_id) ON DELETE SET NULL,
        handoff_record TEXT REFERENCES records(record_id) ON DELETE SET NULL,
        sent INTEGER NOT NULL DEFAULT 0,
        sent_profile_items TEXT NOT NULL DEFAULT '[]',
        model_location TEXT,
        remember_status TEXT
      ) STRICT;
      CREATE TRIGGER IF NOT EXISTS hermes_forget_insert AFTER INSERT ON flags
      WHEN NEW.name = 'forget_generation'
      BEGIN
        UPDATE hermes_frozen SET profile = '', snapshot_id = NULL, profile_items = '[]', generation = -1;
      END;
      CREATE TRIGGER IF NOT EXISTS hermes_forget_update AFTER UPDATE OF value ON flags
      WHEN NEW.name = 'forget_generation'
      BEGIN
        UPDATE hermes_frozen SET profile = '', snapshot_id = NULL, profile_items = '[]', generation = -1;
      END;
      CREATE TRIGGER IF NOT EXISTS hermes_restrict_item AFTER UPDATE OF visibility, suppressed ON items
      WHEN NEW.visibility <> 'open' OR NEW.suppressed <> 0
      BEGIN
        UPDATE hermes_frozen SET profile = '', snapshot_id = NULL, profile_items = '[]', generation = -1
          WHERE session_id IN (
            SELECT f.session_id FROM hermes_frozen f, json_each(f.profile_items) ids WHERE ids.value = NEW.item_id
          );
      END;
    `);
    const fields = db.prepare('PRAGMA table_info(hermes_messages)').all() as { name: string }[];
    for (const [name, definition] of Object.entries({
      sent_profile_items: "TEXT NOT NULL DEFAULT '[]'", model_location: 'TEXT', remember_status: 'TEXT',
    })) {
      if (!fields.some((field) => field.name === name)) db.exec(`ALTER TABLE hermes_messages ADD COLUMN ${name} ${definition}`);
    }
  });
}

class Worker {
  readonly #db: Db;
  readonly #cfg: Config;
  readonly #retrieveConfig: Partial<RetrieveConfig>;
  #pendingBatch: PreparedExperienceBatch | null = null;

  constructor(cfg: Config) {
    this.#cfg = cfg;
    this.#db = openStore(resolve(cfg.database));
    initialize(this.#db, cfg);
    this.#retrieveConfig = { model_location: cfg.modelLocation, ...(cfg.timezone && { timezone: cfg.timezone }) };
  }

  #saveProfile(id: string, profile: FrozenProfile) {
    this.#db.prepare(`
      INSERT INTO hermes_frozen (session_id, profile, snapshot_id, profile_items, generation)
      VALUES (?, ?, ?, ?, ?) ON CONFLICT(session_id) DO UPDATE SET
        profile=excluded.profile, snapshot_id=excluded.snapshot_id,
        profile_items=excluded.profile_items, generation=excluded.generation
    `).run(id, renderProfile(neutralizeTags(profile.profile)), profile.snapshot_id,
      JSON.stringify(profile.profileItemIds), forgetGeneration(this.#db));
  }

  #frozen(sessionId: string): FrozenState {
    const read = () => this.#db.prepare('SELECT * FROM hermes_frozen WHERE session_id = ?').get(sessionId) as FrozenState | undefined;
    const previous = read();
    if (previous?.generation === forgetGeneration(this.#db)) return previous;
    this.#saveProfile(sessionId, frozenExperienceProfile(this.#db));
    return read()!;
  }

  #session(host: string, now: number): { id: string; closed: boolean } {
    const existing = this.#db.prepare(`
      SELECT s.session_id FROM hermes_hosts h JOIN sessions s USING (session_id)
      WHERE h.host_id = ? AND s.end_ts IS NULL
    `).get(host) as { session_id: string } | undefined;
    if (existing) return { id: existing.session_id, closed: false };
    const open = this.#db.prepare(`
      SELECT s.session_id, s.start_ts FROM hermes_hosts h JOIN sessions s USING (session_id)
      WHERE s.end_ts IS NULL
    `).all() as { session_id: string; start_ts: number }[];
    for (const row of open) closeSession(this.#db, row.session_id, 'host_new', undefined, true, Math.max(now, row.start_ts));
    const id = openSession(this.#db, host, now);
    this.#db.prepare(`
      INSERT INTO hermes_hosts VALUES (?, ?) ON CONFLICT(host_id) DO UPDATE SET session_id=excluded.session_id
    `).run(host, id);
    return { id, closed: open.length > 0 };
  }

  #seen(msg: Pick<HostMessage, 'uid' | 'platformId'>): SeenMessage | undefined {
    return this.#db.prepare(`
      SELECT session_id, record_id, injection_id, handoff_record, model_location, remember_status FROM hermes_messages
      WHERE uid = ? OR platform_id = ?
    `).get(msg.uid, msg.platformId ?? null) as SeenMessage | undefined;
  }

  #remember(
    msg: HostMessage, record: RecordRow, injectionId: string | null = null, handoffRecord: string | null = null,
    modelLocation: Config['modelLocation'] | null = null,
  ) {
    this.#db.prepare(`
      INSERT INTO hermes_messages (uid, platform_id, session_id, record_id, injection_id, handoff_record, model_location)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(msg.uid, msg.platformId ?? null, record.session_id, record.record_id, injectionId, handoffRecord, modelLocation);
  }

  #capture(sessionId: string, messages: HostMessage[]) {
    for (const msg of messages) {
      if (this.#seen(msg)) continue;
      const meta = {
        ...(msg.toolCalls?.length && { tool_calls: msg.toolCalls }),
        ...(msg.toolOccurrence && { tool_call_uid: msg.toolOccurrence }),
      };
      const source = msg.role === 'tool' ? `tool:${msg.toolName ?? 'unknown'}` : msg.role;
      const record = appendRecord(this.#db, {
        session_id: sessionId, role: msg.role, source, content: msg.text, ts: msg.ts,
        ...(Object.keys(meta).length && { meta }),
      });
      this.#remember(msg, record);
    }
  }

  #handoff(previous: string, reason: string) {
    if (!['hard_tokens', 'soft_tokens', 'max_turns'].includes(reason)) return null;
    const prior = this.#db.prepare(`
      SELECT record_id FROM records
      WHERE session_id = ? AND source = 'user' AND content <> ''
      ORDER BY rowid DESC LIMIT 1
    `).get(previous) as { record_id: string } | undefined;
    return prior?.record_id ?? null;
  }

  #canCarry(record: Pick<RecordRow, 'record_id' | 'sensitivity' | 'content'>) {
    if (record.sensitivity === 'sensitive' || secrecyRequested([record.content])) return false;
    const source = getRecord(this.#db, record.record_id);
    if (!source || experienceRecordPrivacy(this.#db, source) !== 'open') return false;
    return !this.#db.prepare(`
      SELECT 1 FROM item_evidence e JOIN items i USING (item_id)
      WHERE e.record_id = ? AND (i.visibility <> 'open' OR i.scope <> 'global' OR i.suppressed = 1
        OR i.item_id IN (SELECT item_id FROM rewrite_queue)) LIMIT 1
    `).get(record.record_id);
  }

  capture(host: string, messages: HostMessage[], anchor: string, platformId?: string) {
    return tx(this.#db, () => {
      const seen = this.#seen({ uid: anchor, platformId });
      const current = this.#db.prepare('SELECT session_id FROM hermes_hosts WHERE host_id = ?').get(host) as
        { session_id: string } | undefined;
      if (seen?.record_id && current?.session_id === seen.session_id) this.#capture(seen.session_id, messages);
      return !!seen;
    });
  }

  missing(anchors: RecoveryAnchor[]) {
    const uids = anchors.flatMap((anchor) => anchor.tailUids);
    const captured = this.#db.prepare('SELECT uid FROM hermes_messages WHERE uid IN (SELECT value FROM json_each(?))')
      .all(JSON.stringify(uids)) as { uid: string }[];
    const have = new Set(captured.map((row) => row.uid));
    return anchors.flatMap((anchor) => {
      const missing = anchor.tailUids.filter((uid) => !have.has(uid));
      return missing.length && this.#seen(anchor)?.record_id ? [[anchor.uid, missing]] : [];
    });
  }

  async turn(input: TurnRequest) {
    const { current } = input;
    const seen = this.#seen(current);
    const modelLocation = input.modelLocation ?? 'cloud';
    let lexicalOnly = false;
    let extraCandidates: Awaited<ReturnType<typeof buildHybridCandidates>> = [];
    if (!seen && this.#cfg.mode === 'active') {
      try {
        extraCandidates = await buildHybridCandidates(this.#db, current.text, {
          endpoint: this.#cfg.embeddingsUrl, sqliteVecPath: this.#cfg.sqliteVecPath, now: current.ts,
        });
      } catch {
        lexicalOnly = true;
      }
    }
    const selection = tx(this.#db, () => {
      const existing = this.#seen(current);
      if (existing) return { batchRecommended: false };
      const opened = this.#session(input.host, current.ts);
      let sessionId = opened.id;

      const reason = checkRollover(this.#db, sessionId, {
        now: current.ts, config: this.#retrieveConfig, rollover: this.#cfg.rollover,
        requestedNew: detectNewSessionRequest(current.text),
        contextTokens: input.contextTokens, contextWindow: input.contextWindow,
      });
      const handoffRecord = reason ? this.#handoff(sessionId, reason) : null;
      if (reason) {
        sessionId = rollover(this.#db, sessionId, reason, current.ts);
        this.#db.prepare('UPDATE hermes_hosts SET session_id = ? WHERE host_id = ?').run(sessionId, input.host);
      }
      if (this.#cfg.mode === 'shadow') {
        this.#capture(sessionId, [current]);
        return null;
      }
      setFlag(this.#db, 'hermes_recall_state', lexicalOnly ? 'lexical' : 'hybrid');

      const frozen = this.#frozen(sessionId);
      const handles = HandleMap.from(JSON.parse(frozen.handles) as string[]);
      const profileItemIds = JSON.parse(frozen.profile_items) as string[];
      const previousUserRecordId = this.#previousSent(sessionId)?.record_id;
      const result = preTurn(this.#db, {
        session_id: sessionId, text: current.text, now: current.ts, snapshot_id: frozen.snapshot_id,
        profileItemIds, handles, config: this.#retrieveConfig, skipRolloverCheck: true,
        recallOptions: { hybrid: {}, extraCandidates, experience: { authorized: true, modelLocation, previousUserRecordId } },
      });
      this.#db.prepare('UPDATE hermes_frozen SET handles = ? WHERE session_id = ?').run(JSON.stringify(handles.export()), sessionId);
      this.#remember(current, result.record, result.injection_id, handoffRecord, modelLocation);
      return { batchRecommended: opened.closed || !!reason };
    });
    if (!selection || this.#cfg.mode !== 'active') return null;
    this.#autoRemember(this.#seen(current)!, modelLocation);
    return { ...this.context(current.uid, current.platformId, modelLocation), ...selection, lexicalOnly };
  }

  #previousSent(session: string, before?: string) {
    return this.#db.prepare(`
      SELECT m.record_id, m.sent_profile_items FROM hermes_messages m JOIN records r USING (record_id)
      WHERE m.session_id = ? AND m.sent = 1 AND r.role = 'user' AND
        (? IS NULL OR r.rowid < (SELECT rowid FROM records WHERE record_id = ?))
      ORDER BY r.rowid DESC LIMIT 1
    `).get(session, before ?? null, before ?? null) as
      { record_id: string; sent_profile_items: string } | undefined;
  }

  #autoRemember(seen: SeenMessage, modelLocation: Config['modelLocation']) {
    if (!seen.record_id || !seen.injection_id || seen.remember_status) return;
    const record = getRecord(this.#db, seen.record_id);
    const candidate = record && detectExperienceRemember(experienceVisibleRecordText(this.#db, record));
    if (!candidate) return;
    const recordId = seen.record_id;
    const store = (status: string) => this.#db.prepare('UPDATE hermes_messages SET remember_status = ? WHERE record_id = ?').run(status, recordId);
    try {
      tx(this.#db, () => {
        const access = this.#access(seen, [], modelLocation)!;
        store(rememberExperience(this.#db, access, candidate).status);
      });
    } catch {
      store('unavailable');
    }
  }

  #access(seen: SeenMessage, injectionIds?: string[], modelLocation?: Config['modelLocation']): ExperienceAccess | null {
    if (!seen.record_id) return null;
    const state = this.#frozen(seen.session_id);
    const previous = this.#previousSent(seen.session_id, seen.record_id);
    const archiveSessions = this.#db.prepare('SELECT DISTINCT session_id FROM hermes_messages WHERE record_id IS NOT NULL')
      .all() as { session_id: string }[];
    return {
      authorized: true, session_id: seen.session_id, record_id: seen.record_id,
      handles: HandleMap.from(JSON.parse(state.handles) as string[]),
      profileItemIds: JSON.parse(state.profile_items) as string[],
      previousProfileItemIds: previous ? JSON.parse(previous.sent_profile_items) as string[] : [],
      previousUserRecordId: previous?.record_id,
      archiveSessionIds: archiveSessions.map((row) => row.session_id),
      config: { ...this.#retrieveConfig, ...(modelLocation && { model_location: modelLocation }) },
      ...(injectionIds && { injectionIds }),
    };
  }

  #renderHandoff(record: RecordRow): string {
    const rows = this.#db.prepare(`
      SELECT r.record_id, r.content, r.sensitivity FROM records r
      WHERE r.session_id = ? AND r.role = 'assistant' AND r.rowid > (
        SELECT rowid FROM records WHERE record_id = ?
      ) ORDER BY r.rowid DESC LIMIT 4
    `).all(record.session_id, record.record_id) as Pick<RecordRow, 'record_id' | 'content' | 'sensitivity'>[];
    const directives = this.#db.prepare(`
      SELECT s.record_id, s.directive, r.content, r.sensitivity FROM staging s JOIN records r USING (record_id)
      WHERE s.session_id = ? AND s.compiled = 0 ORDER BY s.rowid DESC LIMIT 4
    `).all(record.session_id) as (Pick<RecordRow, 'record_id' | 'content' | 'sensitivity'> & { directive: string })[];
    const lines = [`Last user request [${record.record_id}]: ${excerpt(experienceVisibleRecordText(this.#db, record), 220)}`];
    for (const row of rows) {
      if (!this.#canCarry(row)) continue;
      const next = NEXT_ACTION.exec(experienceVisibleRecordText(this.#db, row))?.[0];
      if (next) {
        lines.push(`Previously stated next action [${row.record_id}]: ${excerpt(next, 140)}`);
        break;
      }
    }
    for (const directive of directives.filter((row) =>
      !TEMPORARY.test(row.directive) && this.#canCarry(row) && experienceVisibleRecordText(this.#db, row).includes(row.directive),
    ).slice(0, 3).reverse()) {
      lines.push(`Active instruction [${directive.record_id}]: ${excerpt(directive.directive, 100)}`);
    }
    return '<handoff>\n' + lines.join('\n') + '\n</handoff>\n';
  }

  #context(seen: SeenMessage, modelLocation?: Config['modelLocation']) {
    if (this.#cfg.mode !== 'active') return null;
    const state = this.#frozen(seen.session_id);
    const injection = seen.injection_id ? this.#db.prepare(
      'SELECT rendered FROM injections WHERE injection_id = ?',
    ).get(seen.injection_id) as { rendered: string } | undefined : undefined;
    const access = this.#access(seen, undefined, modelLocation);
    const corrections = access ? experienceCorrectionDirectives(this.#db, access) : [];
    const handoff = seen.handoff_record ? getRecord(this.#db, seen.handoff_record) : undefined;
    const carry = handoff && this.#canCarry(handoff) ? this.#renderHandoff(handoff) : '';
    const notes = corrections.length ? '<corrections>\n' + corrections.map((directive) => (
      `- ${excerpt(directive.text, 300)}${directive.condition ? ` | if: ${excerpt(directive.condition, 160)}` : ''}`
    )).join('\n') + '\n</corrections>\n' : '';
    let raw = injection?.rendered || renderMemoryBlock({
      now: Math.floor(Date.now() / 1000), config: resolveConfig(this.#retrieveConfig), handles: new HandleMap(),
    }).text;
    if (modelLocation !== 'local' && seen.model_location !== 'cloud') raw = raw.replace(/<memory-private>[\s\S]*?<\/memory-private>\n?/g, '');
    const rememberReceipt = seen.remember_status === 'remembered' ? '<memory-action>Explicit remember was saved.</memory-action>\n' :
      seen.remember_status ? '<memory-action>Explicit remember is unconfirmed. Use memory_remember if the request is unambiguous.</memory-action>\n' : '';
    const block = raw.replace('</memory>', `${carry}${notes}${rememberReceipt}</memory>`);
    return {
      anchor: seen.record_id, session: seen.session_id, injection: injection ? seen.injection_id : null,
      profile: `${STATIC_INSTRUCTIONS}\n\n${state.profile}`, profileItems: JSON.parse(state.profile_items) as string[], block,
    };
  }

  context(anchor: string, platformId?: string, modelLocation?: Config['modelLocation']) {
    const seen = this.#seen({ uid: anchor, platformId });
    return seen ? tx(this.#db, () => this.#context(seen, modelLocation)) : null;
  }

  sent(anchor: string, platformId?: string, profileItems: string[] = []) {
    this.#db.prepare('UPDATE hermes_messages SET sent = 1, sent_profile_items = ? WHERE uid = ? OR platform_id = ?')
      .run(JSON.stringify(profileItems), anchor, platformId ?? null);
  }

  observeDelivery(anchor: string, platformId?: string) {
    if (getFlag(this.#db, 'hermes_verified_cross_session') === '1') return;
    const seen = this.#seen({ uid: anchor, platformId });
    if (!seen?.record_id) return;
    const evidence = this.#db.prepare(`
      WITH shown(item_id) AS (
        SELECT p.value FROM hermes_messages m, json_each(m.sent_profile_items) p WHERE m.record_id = ? AND m.sent = 1
        UNION
        SELECT json_extract(p.value, '$.item_id') FROM hermes_messages m JOIN injections i USING (injection_id),
          json_each(i.item_ids) p WHERE m.record_id = ? AND m.sent = 1
      )
      SELECT 1 FROM shown JOIN items i USING (item_id) JOIN item_evidence e USING (item_id)
        JOIN records r USING (record_id)
      WHERE i.status = 'confirmed' AND i.visibility = 'open' AND i.suppressed = 0 AND e.relation = 'origin'
        AND r.session_id <> ? AND r.source = 'user' LIMIT 1
    `).get(seen.record_id, seen.record_id, seen.session_id);
    if (evidence) setFlag(this.#db, 'hermes_verified_cross_session', '1');
  }

  historyMasks(host: string) {
    const spans = this.#db.prepare(`
      SELECT r.content, f.start, f.end FROM experience_forgotten_spans f JOIN records r USING (record_id)
      JOIN sessions s ON s.session_id = r.session_id WHERE s.host_session_id = ?
    `).all(host) as { content: string; start: number; end: number }[];
    const erased = this.#db.prepare(`
      SELECT m.uid FROM hermes_messages m JOIN sessions s USING (session_id)
      WHERE m.record_id IS NULL AND s.host_session_id = ?
    `).all(host) as { uid: string }[];
    return {
      spans: [...new Set(spans.map((row) => row.content.slice(row.start, row.end).trim()).filter(Boolean))],
      erased: erased.map((row) => row.uid),
    };
  }

  control(
    anchor: string, name: string, args: unknown, platformId?: string, modelLocation?: Config['modelLocation'],
    calendar?: { events: ScheduleCalendarEvent[]; complete: boolean },
  ) {
    const seen = this.#seen({ uid: anchor, platformId });
    if (!seen || this.#cfg.mode !== 'active') return { status: 'denied' };
    const sent = this.#db.prepare(`
      SELECT m.injection_id, i.rendered, m.record_id, m.sent_profile_items FROM hermes_messages m
      LEFT JOIN injections i USING (injection_id)
      JOIN records r ON r.record_id = m.record_id
      WHERE m.session_id = ? AND m.sent = 1
        AND r.rowid <= (SELECT rowid FROM records WHERE record_id = ?)
      ORDER BY r.rowid DESC LIMIT 2
    `).all(seen.session_id, seen.record_id) as {
      injection_id: string | null; rendered: string | null; record_id: string; sent_profile_items: string;
    }[];
    const access = this.#access(seen, sent.flatMap((row) => row.injection_id ? [row.injection_id] : []), modelLocation);
    if (!access) return { status: 'denied' };
    switch (name) {
      case 'memory_view': {
        const { turn } = args as { turn?: string };
        const hit = turn === 'previous' ? sent.find((row) => row.record_id !== seen.record_id) :
          sent.find((row) => row.record_id === seen.record_id);
        if (!hit?.rendered) return { status: 'empty' };
        const memory = turn === 'previous' || modelLocation !== 'local' ?
          hit.rendered.replace(/<memory-private>[\s\S]*?<\/memory-private>\n?/g, '') : hit.rendered;
        return { status: 'found', memory };
      }
      case 'memory_correct': return correctExperience(this.#db, access, args as Parameters<typeof correctExperience>[2]);
      case 'memory_remember':
        if (seen.remember_status === 'remembered') return { status: 'remembered', scope: 'exact_current_user_words' };
        return rememberExperience(this.#db, access, args as Parameters<typeof rememberExperience>[2]);
      case 'archive_lookup': return lookupExperience(this.#db, access, args as Parameters<typeof lookupExperience>[2]);
      case 'memory_forget': return forgetExperience(this.#db, access, args as Parameters<typeof forgetExperience>[2]);
      case 'schedule': {
        const record = getRecord(this.#db, access.record_id);
        const latest = sent[0]?.record_id === access.record_id && this.#db.prepare(`
          SELECT r.record_id FROM records r JOIN sessions s USING (session_id)
          WHERE r.session_id = ? AND r.source = 'user' AND s.end_ts IS NULL ORDER BY r.rowid DESC LIMIT 1
        `).get(access.session_id) as { record_id: string } | undefined;
        if (!record || !latest || latest.record_id !== record.record_id) return { status: 'unauthorized' };
        const request = args as ScheduleRequest;
        const result = runSchedule(join(dirname(this.#cfg.database), 'schedule.md'), {
          authorized: true, recordId: record.record_id, text: experienceVisibleRecordText(this.#db, record),
          timestamp: record.ts, timezone: resolveConfig(this.#retrieveConfig).timezone,
        }, request);
        if ((result.status === 'updated' || result.status === 'unchanged') &&
            (request.action === 'set_recurring' || request.action === 'set_override' || request.action === 'add_event')) {
          markExperienceControl(this.#db, record, 'scheduled', request.evidence);
        }
        return reconcileScheduleCalendar(result, calendar, record.record_id);
      }
      default: return { status: 'denied' };
    }
  }

  prepare(force = false) {
    if (this.#cfg.mode !== 'active') return null;
    const config = { ...this.#retrieveConfig, model_location: this.#cfg.compileLocation };
    const ready = force || pendingExperienceUserTurns(this.#db, config) >= this.#cfg.compileMinTurns;
    for (let page = 0; page < 16; page++) {
      const batch = prepareExperienceBatch(this.#db, { config });
      this.#pendingBatch = batch;
      if (!batch) return null;
      if (batch.rewrites.length || (ready && batch.records.length)) return batch.request;
      if (batch.records.length) return null;
      this.apply({ changes: [] });
    }
    return { advance: true };
  }

  apply(reply: unknown) {
    const batch = this.#pendingBatch;
    this.#pendingBatch = null;
    if (!batch) throw new Error('Compile batch was not prepared');
    return applyExperienceBatch(this.#db, batch, reply);
  }

  compileState(state: string, attempts: number, error?: string) {
    setFlag(this.#db, 'hermes_compile_state', JSON.stringify({ state, attempts, ...(error && { error }) }));
  }

  close() { this.#db.close(); }
}

let worker: Worker | undefined;
for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
  let id: number | undefined;
  try {
    const message = JSON.parse(line);
    id = message.id;
    const { op, input } = message;
    if (op === 'init' && !worker) {
      worker = new Worker(input);
      process.stdout.write(JSON.stringify({ id, result: true }) + '\n');
      continue;
    }
    if (!worker) throw new Error('Uninitialized');
    let result: unknown;
    switch (op) {
      case 'turn': result = await worker.turn(input); break;
      case 'capture': result = worker.capture(input.host, input.messages, input.anchor, input.platformId); break;
      case 'missing': result = worker.missing(input.anchors); break;
      case 'context': result = worker.context(input.anchor, input.platformId, input.modelLocation); break;
      case 'sent': worker.sent(input.anchor, input.platformId, input.profileItems); result = true; break;
      case 'delivered': worker.observeDelivery(input.anchor, input.platformId); result = true; break;
      case 'history_masks': result = worker.historyMasks(input.host); break;
      case 'control': result = worker.control(
        input.anchor, input.name, input.args, input.platformId, input.modelLocation, input.calendar,
      ); break;
      case 'prepare': result = worker.prepare(input.force); break;
      case 'apply': result = worker.apply(input.reply); break;
      case 'compile_state': worker.compileState(input.state, input.attempts, input.error); result = true; break;
      default: throw new Error('UnknownOperation');
    }
    process.stdout.write(JSON.stringify({ id, result }) + '\n');
  } catch (error) {
    process.stdout.write(JSON.stringify({ id, error: error instanceof Error ? error.name : 'Error' }) + '\n');
  }
}
worker?.close();

import { type Db, tx, newId, nowTs } from './db.ts';
import { redact, redactDeep } from '../capture/redact.ts';

export type Role = 'user' | 'assistant' | 'tool' | 'subagent' | 'external';
export type Trust = 'high' | 'medium' | 'low';
export type Sensitivity = 'normal' | 'sensitive';

export interface RecordRow {
  record_id: string;
  session_id: string;
  ts: number;
  tick: number;
  role: Role;
  source: string;
  trust: Trust;
  content: string;
  sensitivity: Sensitivity;
  meta: string | null;
}

// ---- clock (04 §4.1) ----

export function currentTick(db: Db): number {
  return (db.prepare('SELECT tick FROM clock WHERE id = 1').get() as { tick: number }).tick;
}

/** trust follows source, never content (04 §4.2). */
export function trustFor(source: string): Trust {
  if (source === 'user') return 'high';
  if (source === 'host' || source === 'assistant' || /^tool:\S/.test(source)) return 'medium';
  if (/^(?:subagent|external):\S/.test(source)) return 'low';
  throw new Error(`invalid record source: ${JSON.stringify(source)}`);
}

export interface AppendRecordInput {
  session_id: string;
  role: Role;
  source: string;
  content: string;
  sensitivity?: Sensitivity;
  meta?: Record<string, unknown>;
  ts?: number;
}

/**
 * Writes one raw record. Content is redacted before it reaches SQLite.
 * Only source = 'user' advances the interaction tick; the record carries the tick after the write.
 */
export function appendRecord(db: Db, input: AppendRecordInput): RecordRow {
  const trust = trustFor(input.source);
  if (input.source === 'user' && input.role !== 'user') {
    throw new Error(`source=user requires role=user, got role=${input.role}`);
  }
  if (!db.prepare('SELECT 1 FROM sessions WHERE session_id = ?').get(input.session_id)) {
    throw new Error(`unknown session_id: ${input.session_id}`);
  }
  const { text, hits } = redact(input.content);
  // Every string in meta is redacted too (06 §6.2: no exceptions).
  const deep = input.meta ? redactDeep(input.meta) : undefined;
  const allHits = { ...hits };
  for (const [k, n] of Object.entries(deep?.hits ?? {})) allHits[k] = (allHits[k] ?? 0) + n;
  const baseMeta = deep?.value as Record<string, unknown> | undefined;
  const meta = Object.keys(allHits).length ? { ...baseMeta, redactions: allHits } : baseMeta;
  return tx(db, () => {
    if (input.source === 'user') db.prepare('UPDATE clock SET tick = tick + 1 WHERE id = 1').run();
    const row: RecordRow = {
      record_id: newId('rec'),
      session_id: input.session_id,
      ts: input.ts ?? nowTs(),
      tick: currentTick(db),
      role: input.role,
      source: input.source,
      trust,
      content: text,
      sensitivity: input.sensitivity ?? 'normal',
      meta: meta ? JSON.stringify(meta) : null,
    };
    db.prepare(
      `INSERT INTO records (record_id, session_id, ts, tick, role, source, trust, content, sensitivity, meta)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(row.record_id, row.session_id, row.ts, row.tick, row.role, row.source, row.trust, row.content, row.sensitivity, row.meta);
    return row;
  });
}

export function getRecord(db: Db, recordId: string): RecordRow | undefined {
  return db.prepare('SELECT * FROM records WHERE record_id = ?').get(recordId) as RecordRow | undefined;
}

export function searchRecords(db: Db, query: string, limit = 20): RecordRow[] {
  return db
    .prepare(
      `SELECT r.* FROM records_fts f JOIN records r ON r.rowid = f.rowid
       WHERE records_fts MATCH ? ORDER BY rank LIMIT ?`,
    )
    .all(query, limit) as unknown as RecordRow[];
}

// ---- staging (04 §4.3) ----

export function addStaging(db: Db, recordId: string, directive: string): string {
  const rec = getRecord(db, recordId);
  if (!rec) throw new Error(`record not found: ${recordId}`);
  if (rec.source !== 'user') throw new Error('only source=user records can produce staging directives');
  const id = newId('stg');
  db.prepare('INSERT INTO staging (staging_id, session_id, record_id, directive, created_ts) VALUES (?, ?, ?, ?, ?)').run(
    id,
    rec.session_id,
    recordId,
    redact(directive).text,
    nowTs(),
  );
  return id;
}

// ---- logical sessions (04 §4.12) ----

export function openSession(db: Db, hostSessionId?: string, startTs?: number): string {
  const id = newId('ses');
  db.prepare('INSERT INTO sessions (session_id, host_session_id, start_ts, start_tick) VALUES (?, ?, ?, ?)').run(
    id,
    hostSessionId ?? null,
    startTs ?? nowTs(),
    currentTick(db),
  );
  return id;
}

/** This logical session's staged directives that compile has not taken yet, in the order given (05 §5.2 ③). */
export function sessionDirectives(db: Db, sessionId: string): { staging_id: string; directive: string }[] {
  return db
    .prepare('SELECT staging_id, directive FROM staging WHERE session_id = ? AND compiled = 0 ORDER BY rowid')
    .all(sessionId) as unknown as { staging_id: string; directive: string }[];
}

/** `migrated`: a session imported by `valise migrate import`, closed at its last message (MIGRATE-1). */
export type EndReason = 'idle' | 'soft_tokens' | 'hard_tokens' | 'max_turns' | 'day_boundary' | 'user_new' | 'host_new' | 'migrated';

export function closeSession(db: Db, sessionId: string, reason: EndReason, handoff?: string, hostRotated = false, endTs?: number): void {
  db.prepare(
    `UPDATE sessions SET end_ts = ?, end_tick = ?, end_reason = ?, handoff = ?, handoff_expired = 0, host_rotated = ?
     WHERE session_id = ? AND end_ts IS NULL`,
  ).run(endTs ?? nowTs(), currentTick(db), reason, handoff == null ? null : redact(handoff).text, hostRotated ? 1 : 0, sessionId);
}

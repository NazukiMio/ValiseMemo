import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after } from 'node:test';
import {
  applyExperienceBatch, prepareExperienceBatch, type ExperienceBatchResult, type PreparedExperienceBatch,
} from '../src/compile/experience.ts';
import { frozenProfile, type FrozenProfile } from '../src/compile/profile.ts';
import { HandleMap } from '../src/retrieve/render.ts';
import { openStore, rollbackOnly, tx, nowTs, type Db } from '../src/store/db.ts';
import { forgetGeneration } from '../src/store/forget.ts';
import { appendRecord, closeSession, openSession } from '../src/store/records.ts';

export function freshStore(): { db: Db; dir: string; path: string; session: string } {
  const dir = mkdtempSync(join(tmpdir(), 'valise-'));
  const path = join(dir, 'memory.db');
  const db = openStore(path);
  after(() => {
    if (db.isOpen) db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { db, dir, path, session: openSession(db) };
}

export function userSays(db: Db, session: string, content: string) {
  return appendRecord(db, { session_id: session, role: 'user', source: 'user', content });
}

export interface FallbackRow {
  change: string | null;
  index: number;
  rule: string;
  clause: string;
}

/** Content-free per-change fallback rows written by the experience compile (P2-compile-2). */
export function fallbackRows(db: Db): FallbackRow[] {
  return (db.prepare(`SELECT after FROM audit_log WHERE action = 'experience_fallback' ORDER BY rowid`).all() as { after: string }[])
    .map((row) => JSON.parse(row.after) as FallbackRow);
}

/** Apply a batch reply under a savepoint and discard it, so a test can inspect a fallback and keep using the same prepared batch. */
export function probeExperienceBatch(db: Db, work: PreparedExperienceBatch, reply: unknown) {
  return rollbackOnly(db, () => {
    const result = applyExperienceBatch(db, work, reply);
    const items = db.prepare('SELECT gist FROM items').all() as { gist: string }[];
    return { result, rows: fallbackRows(db), gists: items.map((i) => i.gist) };
  });
}

/** A batch record as the compile request shows it. */
export interface BatchRecordView { record_id: string; source: string; role: string; text: string }

/**
 * RETIRE-1: one batch compile with a scripted reply, in place of the v1 `compile()` with a scripted ModelClient.
 * `reply` sees the request's records (and items) and returns the batch reply. Returns null when nothing is pending.
 */
export function batchCompile(
  db: Db,
  reply: (input: { records: BatchRecordView[]; items: { item_id: string; version: number; gist: string }[] }) => unknown,
  opts: Parameters<typeof prepareExperienceBatch>[1] = {},
): ExperienceBatchResult | null {
  const work = prepareExperienceBatch(db, opts);
  if (!work) return null;
  const input = JSON.parse(work.request.user) as { records?: BatchRecordView[]; items?: { item_id: string; version: number; gist: string }[] };
  return applyExperienceBatch(db, work, reply({ records: input.records ?? [], items: input.items ?? [] }));
}

/** An `add` change citing the record whose text contains `quote`. */
export function addFrom(records: BatchRecordView[], id: string, gist: string, quote: string, extra: Record<string, unknown> = {}) {
  const r = records.find((x) => x.text.includes(quote));
  if (!r) throw new Error(`no batch record holds ${quote}`);
  return { op: 'add', id, kind: 'fact', gist, status: 'confirmed', evidence: [{ record_id: r.record_id, quote }], ...extra };
}

/**
 * The v1 synchronous `sessionStart` (no compile), kept for tests that only need a fresh logical session with its
 * frozen profile: every open logical session ends (host_new), a new one opens, the snapshot is read (RETIRE-1).
 */
export function sessionStart(db: Db, opts: { hostSessionId?: string; now?: number } = {}): FrozenProfile & {
  session_id: string; profileForgetGeneration: number; handoff: null; handles: HandleMap;
} {
  const now = opts.now ?? nowTs();
  return tx(db, () => {
    const open = db.prepare('SELECT session_id, start_ts FROM sessions WHERE end_ts IS NULL').all() as { session_id: string; start_ts: number }[];
    for (const s of open) closeSession(db, s.session_id, 'host_new', undefined, true, Math.max(now, s.start_ts));
    const session_id = openSession(db, opts.hostSessionId, now);
    return { session_id, ...frozenProfile(db), profileForgetGeneration: forgetGeneration(db), handoff: null, handles: new HandleMap() };
  });
}

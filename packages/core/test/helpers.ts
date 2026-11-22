import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after } from 'node:test';
import { appendRecord, applyExperienceBatch, openSession, openStore, rollbackOnly, type Db, type PreparedExperienceBatch } from '../src/index.ts';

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

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after } from 'node:test';
import { openStore, openSession, appendRecord, type Db } from '../src/index.ts';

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

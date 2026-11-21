import { DatabaseSync } from 'node:sqlite';
import { randomBytes } from 'node:crypto';
import { chmodSync, closeSync, existsSync, openSync } from 'node:fs';
import { MIGRATIONS } from './schema.ts';

export type Db = DatabaseSync;

export function openStore(path: string): Db {
  // Owner-only file (06 §6.3). SQLite gives -wal / -shm the same mode as the main file.
  const onDisk = path !== ':memory:' && !path.startsWith('file:');
  if (onDisk) {
    if (!existsSync(path)) closeSync(openSync(path, 'a', 0o600));
    for (const f of [path, `${path}-wal`, `${path}-shm`]) if (existsSync(f)) chmodSync(f, 0o600);
  }
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    PRAGMA secure_delete = ON;
    PRAGMA busy_timeout = 5000;
  `);
  migrate(db);
  if (getFlag(db, WAL_PENDING)) truncateWal(db);
  return db;
}

function migrate(db: Db): void {
  const row = db.prepare('PRAGMA user_version').get() as { user_version: number };
  for (let v = row.user_version; v < MIGRATIONS.length; v++) {
    tx(db, () => {
      db.exec(MIGRATIONS[v]!);
      db.exec(`PRAGMA user_version = ${v + 1}`);
    });
  }
}

const commitHooks = new WeakMap<Db, (() => void)[]>();

/** Runs fn in a transaction; nested calls join the outer one. */
export function tx<T>(db: Db, fn: () => T): T {
  if (db.isTransaction) return fn();
  db.exec('BEGIN IMMEDIATE');
  let out: T;
  try {
    out = fn();
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    commitHooks.delete(db);
    throw e;
  }
  const hooks = commitHooks.get(db) ?? [];
  commitHooks.delete(db);
  for (const h of hooks) h();
  return out;
}

/** Run a dry run under the current write lock and discard its writes and commit hooks. */
export function rollbackOnly<T>(db: Db, fn: () => T): T {
  return tx(db, () => {
    const previousHooks = commitHooks.get(db)?.length ?? 0;
    db.exec('SAVEPOINT valise_preview');
    try {
      return fn();
    } finally {
      db.exec('ROLLBACK TO valise_preview');
      db.exec('RELEASE valise_preview');
      commitHooks.get(db)?.splice(previousHooks);
    }
  });
}

/** Runs fn after the outermost tx() commits (now, if no transaction is open). Dropped on rollback. */
export function afterCommit(db: Db, fn: () => void): void {
  if (!db.isTransaction) return fn();
  const list = commitHooks.get(db) ?? [];
  list.push(fn);
  commitHooks.set(db, list);
}

export const WAL_PENDING = 'wal_truncate_pending';

/**
 * Folds the WAL back into the DB file and truncates it, so deleted content is not left in old frames.
 * Does not wait for readers. Returns false (and leaves the pending flag set) if a reader blocked it;
 * openStore and the next forget retry.
 */
export function truncateWal(db: Db): boolean {
  if (db.isTransaction) return false;
  if (getFlag(db, WAL_PENDING)) db.prepare('DELETE FROM flags WHERE name = ?').run(WAL_PENDING);
  const prev = (db.prepare('PRAGMA busy_timeout').get() as { timeout: number }).timeout;
  db.exec('PRAGMA busy_timeout = 0');
  let busy = 1;
  try {
    busy = (db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get() as { busy: number }).busy;
  } finally {
    db.exec(`PRAGMA busy_timeout = ${Number(prev)}`);
  }
  if (busy !== 0) setFlag(db, WAL_PENDING, '1');
  return busy === 0;
}

export function newId(prefix: string): string {
  return `${prefix}_${randomBytes(6).toString('hex')}`;
}

export function nowTs(): number {
  return Math.floor(Date.now() / 1000);
}

export function setFlag(db: Db, name: string, value: string): void {
  db.prepare('INSERT INTO flags(name, value) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET value = excluded.value').run(name, value);
}

export function getFlag(db: Db, name: string): string | undefined {
  const r = db.prepare('SELECT value FROM flags WHERE name = ?').get(name) as { value: string } | undefined;
  return r?.value;
}

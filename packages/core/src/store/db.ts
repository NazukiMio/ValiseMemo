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
  db.exec('PRAGMA busy_timeout = 5000');
  enableWal(db);
  db.exec(`
    PRAGMA foreign_keys = ON;
    PRAGMA secure_delete = ON;
  `);
  migrate(db);
  if (getFlag(db, WAL_PENDING)) truncateWal(db);
  return db;
}

/**
 * Switching a fresh file to WAL takes a lock without SQLite's busy handler, so a second process opening the same new
 * store at that moment gets "database is locked" at once. Retry for up to 5 s, as busy_timeout would.
 */
function enableWal(db: Db): void {
  const pause = new Int32Array(new SharedArrayBuffer(4));
  for (let waited = 0; ; waited += 20) {
    try {
      db.exec('PRAGMA journal_mode = WAL');
      return;
    } catch (e) {
      if (!/locked|busy/i.test(String((e as Error).message)) || waited >= 5000) throw e;
      Atomics.wait(pause, 0, 0, 20);
    }
  }
}

function userVersion(db: Db): number {
  return (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
}

/**
 * Brings the schema to the latest version in one write transaction. The version is read again after BEGIN IMMEDIATE,
 * so two processes opening a fresh store at once cannot both run a migration: the second one waits and finds nothing
 * to do. A store whose version was rewound before this fix (a second daemon re-ran a table rebuild) is repaired.
 */
function migrate(db: Db): void {
  if (userVersion(db) >= MIGRATIONS.length) return;
  try {
    tx(db, () => {
      for (let v = userVersion(db); v < MIGRATIONS.length; v++) db.exec(MIGRATIONS[v]!);
      db.exec(`PRAGMA user_version = ${MIGRATIONS.length}`);
    });
  } catch (e) {
    if (!/duplicate column name|already exists/.test(String((e as Error).message)) || !looksRewound(db)) throw e;
    tx(db, () => repairRewoundSchema(db));
  }
}

/** Evidence of the old race: a ValiseMemo store (its own tables) whose version is behind its schema, not a foreign file. */
function looksRewound(db: Db): boolean {
  if (userVersion(db) < 1) return false;
  const has = (name: string) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
  return has('clock') && has('flags') && has('records') && has('items');
}

/** A column definition as a migration wrote it (keeps CHECK and DEFAULT), else rebuilt from the reference table. */
function columnDefinition(table: string, column: string, info: { type: string; notnull: number; dflt_value: string | null }): string {
  const re = new RegExp(`ALTER TABLE ${table} ADD COLUMN ${column} ([^;]+);`);
  for (const m of MIGRATIONS) {
    const hit = re.exec(m);
    if (hit) return hit[1]!.trim();
  }
  const notNull = info.notnull && info.dflt_value !== null ? ' NOT NULL' : '';
  return `${info.type}${notNull}${info.dflt_value !== null ? ` DEFAULT ${info.dflt_value}` : ''}`;
}

/**
 * A rewound store holds the latest schema with an old user_version, and a re-run rebuild may have dropped columns that
 * later migrations added (item_evidence.quote). Adds every table, column and index of the latest schema that is missing,
 * then sets the latest version. Data in a dropped column is gone; the column comes back empty.
 */
function repairRewoundSchema(db: Db): void {
  const ref = new DatabaseSync(':memory:');
  try {
    for (const m of MIGRATIONS) ref.exec(m);
    const objects = ref.prepare("SELECT type, name, tbl_name, sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY rowid").all() as
      { type: string; name: string; tbl_name: string; sql: string }[];
    const has = (type: string, name: string) => !!db.prepare('SELECT 1 FROM sqlite_master WHERE type = ? AND name = ?').get(type, name);
    for (const o of objects.filter((o) => o.type === 'table')) {
      if (!has('table', o.name)) {
        db.exec(o.sql);
        continue;
      }
      if (o.name.startsWith('records_fts')) continue;
      const cols = new Set((db.prepare(`PRAGMA table_info("${o.name}")`).all() as { name: string }[]).map((c) => c.name));
      for (const c of ref.prepare(`PRAGMA table_info("${o.name}")`).all() as { name: string; type: string; notnull: number; dflt_value: string | null }[]) {
        if (cols.has(c.name)) continue;
        db.exec(`ALTER TABLE "${o.name}" ADD COLUMN "${c.name}" ${columnDefinition(o.name, c.name, c)}`);
      }
    }
    for (const o of objects.filter((o) => o.type === 'index' || o.type === 'trigger')) if (!has(o.type, o.name)) db.exec(o.sql);
    db.exec(`PRAGMA user_version = ${MIGRATIONS.length}`);
    setFlag(db, 'schema_repaired_from_rewind', String(Math.floor(Date.now() / 1000)));
  } finally {
    ref.close();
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

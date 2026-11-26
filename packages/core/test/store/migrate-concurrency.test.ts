// C2: migrations run in one write transaction, so concurrent opens of a fresh store never run a migration twice;
// a store rewound by the old race (latest schema, user_version 3, item_evidence.quote dropped) is repaired on open.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { getFlag, openStore } from '../../src/store/db.ts';
import { MIGRATIONS } from '../../src/store/schema.ts';

const DB = new URL('../../src/store/db.ts', import.meta.url).href;

function openInChild(path: string): Promise<{ code: number | null; err: string }> {
  return new Promise((resolve) => {
    const c = spawn(process.execPath, ['--no-warnings', '--input-type=module', '-e',
      `const { openStore } = await import(${JSON.stringify(DB)}); openStore(process.argv[1]).close();`, path], { stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    c.stderr.on('data', (d) => { err += d; });
    c.on('close', (code) => resolve({ code, err }));
  });
}

test('three processes opening one fresh store at once: every open succeeds and the schema is migrated once', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'valise-mig-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (let i = 0; i < 6; i++) {
    const path = join(dir, `s${i}.db`);
    const runs = await Promise.all([openInChild(path), openInChild(path), openInChild(path)]);
    assert.deepEqual(runs.map((r) => r.code), [0, 0, 0], runs.map((r) => r.err).join('\n'));
    const db = openStore(path);
    assert.equal((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, MIGRATIONS.length);
    db.close();
  }
});

test('a store rewound by the old race is repaired on open: latest version, dropped column back, flag set', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'valise-mig-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'rewound.db');
  const db = openStore(path);
  // What a second daemon with a stale user_version 2 did: re-run the v3 table rebuild and set the version to 3.
  db.exec('BEGIN IMMEDIATE');
  db.exec(MIGRATIONS[2]!);
  db.exec('PRAGMA user_version = 3');
  db.exec('COMMIT');
  assert.equal(db.prepare("SELECT count(*) n FROM pragma_table_info('item_evidence') WHERE name = 'quote'").get()!.n, 0);
  db.close();

  const healed = openStore(path);
  assert.equal((healed.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, MIGRATIONS.length);
  assert.equal(healed.prepare("SELECT count(*) n FROM pragma_table_info('item_evidence') WHERE name = 'quote'").get()!.n, 1);
  assert.ok(getFlag(healed, 'schema_repaired_from_rewind'));
  healed.close();
});

test('a foreign SQLite file is not "repaired" into a store; a repair keeps the CHECK of a re-added column', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'valise-mig-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const foreign = join(dir, 'foreign.db');
  const f = new DatabaseSync(foreign);
  f.exec('CREATE TABLE items (id INTEGER, note TEXT); CREATE TABLE clock (x)');
  f.close();
  assert.throws(() => openStore(foreign), /already exists|duplicate column/);
  const after = new DatabaseSync(foreign);
  assert.equal((after.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, 0, 'left as it was');
  after.close();

  const path = join(dir, 'rewound-category.db');
  const db = openStore(path);
  db.exec('ALTER TABLE items DROP COLUMN category');
  db.exec('PRAGMA user_version = 3');
  db.close();
  const healed = openStore(path);
  const sql = (healed.prepare("SELECT sql FROM sqlite_master WHERE name = 'items'").get() as { sql: string }).sql;
  assert.match(sql, /"?category"? TEXT CHECK \(category IS NULL OR category IN/);
  healed.close();
});

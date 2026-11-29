// AG-1 (docs/13 §13.3): the tier and occurs_* columns, the in-place upgrade from the previous user_version, and
// the rules createItem enforces on agenda rows.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { validateCompileRoute } from '../../src/service/config.ts';
import { openStore } from '../../src/store/db.ts';
import { createItem, type CreateItemInput } from '../../src/store/items.ts';
import { appendRecord } from '../../src/store/records.ts';
import { MIGRATIONS } from '../../src/store/schema.ts';
import { freshStore } from '../helpers.ts';

test('an existing store upgrades in place: old rows become tier memory with null occurs_*', () => {
  const dir = mkdtempSync(join(tmpdir(), 'valise-ag1-'));
  try {
    const path = join(dir, 'old.db');
    const previous = MIGRATIONS.length - 1;
    const raw = new DatabaseSync(path);
    for (let v = 0; v < previous; v++) raw.exec(MIGRATIONS[v]!);
    raw.exec(`PRAGMA user_version = ${previous}`);
    raw.exec(`INSERT INTO sessions (session_id, start_ts, start_tick) VALUES ('ses_old', 1, 0);
      INSERT INTO records (record_id, session_id, ts, tick, role, source, trust, content) VALUES ('rec_old', 'ses_old', 1, 1, 'user', 'user', 'high', '我下个月去成都出差。');
      INSERT INTO items (item_id, partition, kind, gist, status, source_type, last_evidence_tick, created_tick, updated_ts)
        VALUES ('it_old', 'user', 'plan', '下个月去成都出差', 'confirmed', 'user_stated', 1, 1, 1);`);
    raw.close();
    const db = openStore(path);
    assert.equal((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, MIGRATIONS.length);
    assert.deepEqual({ ...db.prepare("SELECT tier, occurs_from_ts, occurs_to_ts, occurs_precision FROM items WHERE item_id = 'it_old'").get() },
      { tier: 'memory', occurs_from_ts: null, occurs_to_ts: null, occurs_precision: null });
    const index = db.prepare("SELECT sql FROM sqlite_master WHERE name = 'items_agenda_occurs'").get() as { sql: string } | undefined;
    assert.match(index?.sql ?? '', /WHERE tier = 'agenda'/);
    // The column CHECKs hold on raw writes too.
    const insert = (cols: string, vals: string) => db.exec(`INSERT INTO items (item_id, partition, kind, gist, status, source_type, last_evidence_tick, created_tick, updated_ts, ${cols})
      VALUES ('it_${Math.random().toString(16).slice(2)}', 'user', 'plan', 'x', 'confirmed', 'user_stated', 1, 1, 1, ${vals})`);
    assert.throws(() => insert('tier', "'diary'"), /CHECK/);
    assert.throws(() => insert('occurs_from_ts, occurs_to_ts', '200, 100'), /CHECK/);
    assert.throws(() => insert('occurs_precision', "'fortnight'"), /CHECK/);
    insert('tier, occurs_from_ts, occurs_to_ts, occurs_precision', "'agenda', 100, 200, 'week'");
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('createItem rejects an agenda row without both dates and a precision, of another kind, or with a long gist', () => {
  const { db, session } = freshStore();
  const r = appendRecord(db, { session_id: session, role: 'user', source: 'user', content: '周六上午带女儿去上游泳课。' });
  const base: CreateItemInput = {
    partition: 'user', kind: 'plan', gist: '带女儿去上游泳课', source_type: 'user_stated', status: 'confirmed', tier: 'agenda',
    occurs_from_ts: 1_700_000_000, occurs_to_ts: 1_700_000_000, occurs_precision: 'day', evidence: [r.record_id],
  };
  for (const missing of ['occurs_from_ts', 'occurs_to_ts', 'occurs_precision'] as const) {
    const { [missing]: _drop, ...rest } = base;
    assert.throws(() => createItem(db, rest), /agenda item needs occurs_from_ts, occurs_to_ts and occurs_precision/, missing);
  }
  assert.throws(() => createItem(db, { ...base, kind: 'fact' }), /event or a plan/);
  assert.throws(() => createItem(db, { ...base, gist: '游'.repeat(61) }), /agenda gist longer/);
  assert.throws(() => createItem(db, { ...base, occurs_to_ts: 1_600_000_000 }), /CHECK/);
  const ok = createItem(db, base);
  assert.equal(ok.tier, 'agenda');
  // A memory row written without the new fields carries none of them (pre-AG-1 shape, audit meta unchanged).
  const memory = createItem(db, { partition: 'user', kind: 'fact', gist: '女儿在学游泳', source_type: 'user_stated', evidence: [r.record_id] });
  assert.ok(!('tier' in memory) && !('occurs_from_ts' in memory));
  assert.equal((db.prepare('SELECT tier FROM items WHERE item_id = ?').get(memory.item_id) as { tier: string }).tier, 'memory');
});

test('compile.agenda must be a boolean', () => {
  assert.doesNotThrow(() => validateCompileRoute({ agenda: true }));
  assert.throws(() => validateCompileRoute({ agenda: 'yes' }), /compile\.agenda: must be true or false/);
});

test('the agenda pass follows the cue route unless compile.agenda_route overrides it', async () => {
  const { passConfigFor } = await import('../../src/service/batch-compile.ts');
  const base = { base_url: 'https://compile.example.test/v1', model: 'big', api_key_env: 'K', cue_route: { model: 'small' } };
  assert.equal(passConfigFor(base, 'agenda').model, 'small');
  assert.equal(passConfigFor({ ...base, agenda_route: { model: 'medium' } }, 'agenda').model, 'medium');
  assert.equal(passConfigFor({ ...base, agenda_route: { model: 'medium' } }, 'cue').model, 'small');
  assert.throws(() => validateCompileRoute({ agenda_route: 'x' }), /agenda_route/);
});

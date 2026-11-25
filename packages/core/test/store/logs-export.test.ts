import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { openStore } from '../../src/store/db.ts';
import { exportAll, writeExport } from '../../src/store/export.ts';
import { logInjection, recordFeedback, pruneInjections, saveSnapshot, latestSnapshot } from '../../src/store/injections.ts';
import { createItem } from '../../src/store/items.ts';
import { MIGRATIONS } from '../../src/store/schema.ts';
import { freshStore, userSays } from '../helpers.ts';

test('feedback auto-links the latest injection of the session', () => {
  const { db, session } = freshStore();
  const a = userSays(db, session, 'a');
  logInjection(db, { session_id: session, record_id: a.record_id, rendered: 'x', items: [], token_estimate: 1 });
  const b = userSays(db, session, 'b');
  const latest = logInjection(db, { session_id: session, record_id: b.record_id, rendered: 'y', items: [], token_estimate: 1 });
  const fb = recordFeedback(db, { session_id: session, text: '它又忘了', kind: 'forgot' });
  assert.equal(fb.injection_id, latest);
});

test('pruning by ticks keeps feedback-linked injections', () => {
  const { db, session } = freshStore();
  const ids: string[] = [];
  for (let i = 0; i < 10; i++) {
    const r = userSays(db, session, `m${i}`);
    ids.push(logInjection(db, { session_id: session, record_id: r.record_id, rendered: '-', items: [], token_estimate: 1 }));
  }
  recordFeedback(db, { session_id: session, text: '错了', injection_id: ids[0] });
  const removed = pruneInjections(db, 3); // tick now 10, keep ticks > 7
  assert.equal(removed, 6); // ticks 2..7
  const left = (db.prepare('SELECT injection_id FROM injections').all() as { injection_id: string }[]).map((r) => r.injection_id);
  assert.deepEqual(new Set(left), new Set([ids[0], ids[7], ids[8], ids[9]]));
});

test('latest snapshot', () => {
  const { db } = freshStore();
  saveSnapshot(db, 'old', [], 1);
  saveSnapshot(db, 'new', ['it_1'], 1);
  assert.equal(latestSnapshot(db)!.content, 'new');
});

test('export covers every table, writes JSONL + manifest, and is audited', () => {
  const { db, dir, session } = freshStore();
  const r = userSays(db, session, 'hello');
  createItem(db, { partition: 'user', kind: 'fact', gist: 'g', source_type: 'user_stated', evidence: [r.record_id] });
  const data = exportAll(db);
  assert.equal(data.tick, 1);
  assert.equal(data.records.length, 1);
  assert.equal(data.items.length, 1);
  assert.equal(data.item_evidence.length, 1);
  const out = join(dir, 'export');
  const files = writeExport(db, out);
  assert.ok(files.includes('manifest.json'));
  const manifest = JSON.parse(readFileSync(join(out, 'manifest.json'), 'utf8'));
  assert.equal(manifest.counts.records, 1);
  assert.equal(manifest.schema_version, MIGRATIONS.length);
  const recLine = JSON.parse(readFileSync(join(out, 'records.jsonl'), 'utf8').trim());
  assert.equal(recLine.content, 'hello');
  assert.equal(readdirSync(out).length, files.length);
  const exportsLogged = (db.prepare("SELECT count(*) n FROM audit_log WHERE action = 'export'").get() as { n: number }).n;
  assert.equal(exportsLogged, 2);
});

test('reopening an existing store does not re-run migrations', () => {
  const { db, path, session } = freshStore();
  userSays(db, session, 'persist me');
  db.close();
  const again = openStore(path);
  assert.equal((again.prepare('SELECT count(*) n FROM records').get() as { n: number }).n, 1);
  again.close();
});

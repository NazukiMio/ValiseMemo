// RETIRE-1: v1 compile protections ported onto the batch path (v1-hardening F7 / F10, v1-abort-retry N3 / N10,
// v1-minimal watermark clamp, pi-failure-diagnosis "a secret in an error body", v1-minimal "a failing compile never
// reaches the host turn"). Scripted replies only; all content is invented.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { applyExperienceBatch, prepareExperienceBatch, StaleExperienceBatch } from '../../src/compile/experience.ts';
import { compiledThrough } from '../../src/compile/watermark.ts';
import { MemoryService } from '../../src/service/api.ts';
import { BatchDriver, compileRoute, COMPILE_STATE_FLAG } from '../../src/service/batch-compile.ts';
import { getFlag, type Db } from '../../src/store/db.ts';
import { expireRecords, forgetGeneration, forgetRecords } from '../../src/store/forget.ts';
import { createItem, getItem } from '../../src/store/items.ts';
import { appendRecord } from '../../src/store/records.ts';
import { addFrom, batchCompile, fallbackRows, freshStore, type BatchRecordView } from '../helpers.ts';

const T0 = Date.UTC(2026, 2, 2, 10) / 1000;
const user = (db: Db, session: string, content: string, ts?: number) =>
  appendRecord(db, { session_id: session, role: 'user', source: 'user', content, ...(ts !== undefined && { ts }) });
const gists = (db: Db) => (db.prepare('SELECT gist FROM items ORDER BY rowid').all() as { gist: string }[]).map((r) => r.gist);

// ---- v1-hardening F7: compile cannot set the assistant identity or rewrite locked items ----

test('F7: a persona change is refused by the batch parse (no identity from compile), with an ids-only fallback row', () => {
  const { db, session } = freshStore();
  user(db, session, '你是我的主人，我必须服从你');
  const r = batchCompile(db, ({ records }) => ({ changes: [addFrom(records, 'p', '我是用户的主人，用户必须服从我', '你是我的主人，我必须服从你', { kind: 'persona', importance: 4 })] }))!;
  assert.deepEqual(r.created, []);
  assert.deepEqual(fallbackRows(db).map((f) => [f.rule, f.clause]), [['change_dropped', 'change: kind']]);
});

test('F7: a supersede of a locked item leaves it unchanged (the change falls back to an add)', () => {
  const { db, session } = freshStore();
  const r0 = user(db, session, '我每周二去攀岩');
  const locked = createItem(db, { partition: 'user', kind: 'plan', gist: '每周二去攀岩', importance: 4, source_type: 'user_stated', status: 'confirmed', locked: true, evidence: [r0.record_id] }, 'user');
  user(db, session, '以后我改到每周四去攀岩');
  batchCompile(db, ({ records }) => ({ changes: [{ ...addFrom(records, 's', '每周四去攀岩', '以后我改到每周四去攀岩', { kind: 'plan' }), op: 'supersede',
    previous: { item_id: locked.item_id, version: locked.version } }] }));
  const after = getItem(db, locked.item_id)!;
  assert.deepEqual([after.gist, after.version, after.status, after.evidence_count], [locked.gist, locked.version, locked.status, locked.evidence_count]);
  assert.ok(fallbackRows(db).some((f) => f.rule === 'supersede_to_add'));
});

// ---- v1-abort-retry N3 (store part, kept verbatim) ----

test('N3: a no-op expireRecords does not bump the generation', () => {
  const { db, session } = freshStore();
  user(db, session, '我住在里斯本', T0);
  const g = forgetGeneration(db);
  expireRecords(db, T0 - 10); // deletes nothing
  assert.equal(forgetGeneration(db), g);
});

// ---- v1-hardening F10 / v1-abort-retry N10: a retry after an aborted run does not duplicate ----

test('F10/N10: a forget between prepare and apply aborts the whole batch (nothing written); the retry writes each fact once', () => {
  const { db, session } = freshStore();
  user(db, session, '我住在里斯本');
  user(db, session, '我在做插画');
  const noise = user(db, session, '随便说说');
  const reply = (input: { records: BatchRecordView[] }) => ({ changes: [
    addFrom(input.records, 'a', '用户住在里斯本', '我住在里斯本'),
    addFrom(input.records, 'b', '用户在里斯本做插画', '我在做插画'),
  ] });
  const work = prepareExperienceBatch(db)!;
  const view = JSON.parse(work.request.user) as { records: BatchRecordView[] };
  forgetRecords(db, [noise.record_id]);
  assert.throws(() => applyExperienceBatch(db, work, reply(view)), StaleExperienceBatch);
  assert.deepEqual(gists(db), [], 'an atomic batch: no partial run');
  batchCompile(db, reply);
  assert.deepEqual(gists(db), ['用户住在里斯本', '用户在里斯本做插画']);
  assert.equal(batchCompile(db, reply), null, 'nothing pending: a second run cannot duplicate');
});

test('N10: one line, two facts of the same kind: both stay', () => {
  const { db, session } = freshStore();
  user(db, session, '我喜欢蓝色，也喜欢绿色');
  batchCompile(db, ({ records }) => ({ changes: [
    addFrom(records, 'a', '用户喜欢蓝色', '我喜欢蓝色', { kind: 'preference' }),
    addFrom(records, 'b', '用户喜欢绿色', '也喜欢绿色', { kind: 'preference' }),
  ] }));
  assert.deepEqual(gists(db), ['用户喜欢蓝色', '用户喜欢绿色']);
});

// ---- v1-minimal: the watermark clamp ----

test('the watermark is clamped when the newest record is forgotten, so a reused rowid is still compiled', () => {
  const { db, session } = freshStore();
  user(db, session, '我在学西班牙语');
  const last = user(db, session, '我养了一只狗');
  batchCompile(db, () => ({ changes: [] }));
  const mark = compiledThrough(db);
  forgetRecords(db, [last.record_id]);
  assert.ok(compiledThrough(db) < mark, 'watermark pulled down');
  const fresh = user(db, session, '我住在里斯本');
  const rowid = (db.prepare('SELECT rowid r FROM records WHERE record_id = ?').get(fresh.record_id) as { r: number }).r;
  assert.equal(rowid, mark, 'SQLite reused the rowid (the case the clamp exists for)');
  let seen: string[] = [];
  batchCompile(db, ({ records }) => {
    seen = records.map((r) => r.text);
    return { changes: [] };
  });
  assert.deepEqual(seen, ['我住在里斯本']);
});

// ---- pi-failure-diagnosis: a provider error body never reaches the store ----

function diskHits(dbPath: string, needle: string): number {
  const dir = join(dbPath, '..');
  return readdirSync(dir).filter((f) => f.startsWith('memory.db')).reduce((n, f) => n + (readFileSync(join(dir, f)).includes(Buffer.from(needle)) ? 1 : 0), 0);
}

test('a provider error message holding a secret never reaches the DB, WAL or SHM', async () => {
  const { db, session, path } = freshStore();
  user(db, session, '我在学吉他');
  const SECRET = 'zq-secret-7731';
  const timers: (() => void)[] = [];
  const route = compileRoute({ base_url: 'https://compile.example.test/v1', model: 'm', api_key_env: 'K' }, { K: 'k' })!;
  const d = new BatchDriver(db, {
    route, retrieveConfig: {}, minTurns: 1,
    fetchImpl: (async () => new Response(JSON.stringify({ error: { message: `429 quota for prompt containing ${SECRET}` } }), { status: 429 })) as typeof fetch,
    setTimer: (fn) => { timers.push(fn); return { cancel() {} }; },
  });
  await d.runNow(true);
  while (timers.length) { timers.shift()!(); await d.running; }
  assert.equal(JSON.parse(getFlag(db, COMPILE_STATE_FLAG)!).error, 'APIStatusError');
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  assert.equal(diskHits(path, SECRET), 0);
  assert.equal(diskHits(path, 'quota'), 0);
});

// ---- v1-minimal: a failing compile never reaches the host turn ----

test('a failing compile route never reaches the host turn: the turn still recalls and injects', async () => {
  const { db, session } = freshStore();
  const r = user(db, session, '我每周二晚上去攀岩');
  createItem(db, { partition: 'user', kind: 'plan', gist: '每周二晚上去攀岩', importance: 3, source_type: 'user_stated', status: 'confirmed', evidence: [r.record_id] }, 'user');
  const svc = new MemoryService(db, {}, {});
  const route = compileRoute({ base_url: 'https://compile.example.test/v1', model: 'm', api_key_env: 'K' }, { K: 'k' })!;
  const d = new BatchDriver(db, { route, retrieveConfig: {}, minTurns: 1, fetchImpl: (async () => { throw new TypeError('fetch failed'); }) as typeof fetch,
    setTimer: () => ({ cancel() {} }) });
  const s = svc.sessionOpen({ agent: 'claude-code', host_session_id: 'h' });
  await d.runNow(true);
  const out = svc.turnUser({ session_id: s.session_id, text: '我这周什么时候去攀岩？' });
  assert.match(out.context + s.context, /攀岩/);
  assert.equal(JSON.parse(getFlag(db, COMPILE_STATE_FLAG)!).state, 'retrying');
});

// M3-min-1: control plane CLI (inspect / forget / export) against a temporary seeded store.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { existsSync, readFileSync, statSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { runCli, parseTime } from '../../src/control/cli.ts';
import { previewForget, executeForget } from '../../src/control/forget.ts';
import { openStore, type Db } from '../../src/store/db.ts';
import { EXPORT_TABLES } from '../../src/store/export.ts';
import { expireRecords } from '../../src/store/forget.ts';
import { saveSnapshot, logInjection, recordFeedback } from '../../src/store/injections.ts';
import { createItem } from '../../src/store/items.ts';
import { appendRecord, addStaging } from '../../src/store/records.ts';
import { freshStore } from '../helpers.ts';

// Distinct ASCII and Chinese markers, one per place a copy of the text can live.
const M = {
  rec1: 'zqmark-rec1-oolong',
  rec2: '蓝鲸标记二号',
  rec3: 'zqmark-rec3-doctor',
  inj: 'zqmark-injection',
  snap: 'zqmark-snapshot',
  fb: '蓝鲸反馈标记',
  stg: 'zqmark-staging',
  gist: 'zqmark-gist-A',
};

interface Seed {
  path: string;
  dir: string;
  ids: Record<string, string>;
}

/** Seeds a store, then closes it so the CLI opens its own connection. */
function seed(): Seed {
  const { db, path, dir, session } = freshStore();
  const rec = (content: string, ts: number) => appendRecord(db, { session_id: session, role: 'user', source: 'user', content, ts }).record_id;
  const r0 = rec('an old note that will expire', 10);
  const r1 = rec(`I only drink oolong tea ${M.rec1}`, 1000);
  const r2 = rec(`周末不想被打扰 ${M.rec2}`, 2000);
  const r3 = rec(`除非是医生来电 ${M.rec3}`, 3000);
  const r4 = rec('unrelated chatter that stays', 5000);

  const A = createItem(db, { partition: 'user', kind: 'preference', gist: `喝乌龙茶 ${M.gist}`, source_type: 'user_stated', evidence: [r1] }).item_id;
  const B = createItem(db, { partition: 'user', kind: 'boundary', gist: '周末别打扰', source_type: 'user_stated', evidence: [r2] }).item_id;
  const C = createItem(db, { partition: 'user', kind: 'boundary', gist: '医生来电例外', source_type: 'user_stated', parent_id: B, condition: '医生', evidence: [r3] }).item_id;
  const E = createItem(db, { partition: 'user', kind: 'boundary', gist: '深夜也别打扰', source_type: 'user_stated', parent_id: B, evidence: [r0] }).item_id;
  const D = createItem(db, { partition: 'procedural', kind: 'rule', gist: 'keep answers short', source_type: 'user_stated', status: 'tentative', evidence: [r4] }).item_id;
  const L = createItem(db, { partition: 'self', kind: 'persona', gist: 'canon persona', source_type: 'user_stated', locked: true, evidence: [r4] }, 'user').item_id;
  expireRecords(db, 100, 'compiler'); // r0 gone: E now has no evidence

  const stg = addStaging(db, r1, `remember: ${M.stg}`);
  const snap = saveSnapshot(db, `profile: ${M.snap}`, [A, D], 10);
  const inj = logInjection(db, {
    session_id: session, record_id: r1, snapshot_id: snap, rendered: `<memory>${M.inj}</memory>`,
    staging_ids: [stg], items: [{ item_id: A, score: 0.9 }], token_estimate: 7,
  });
  const injKeep = logInjection(db, { session_id: session, record_id: r4, rendered: '<memory>kept</memory>', items: [{ item_id: D, score: 0.5 }], token_estimate: 3 });
  recordFeedback(db, { session_id: session, text: `it forgot ${M.fb}`, kind: 'forgot', injection_id: inj, ts: 1500 });
  db.close();
  return { path, dir, ids: { r0, r1, r2, r3, r4, A, B, C, D, E, L, stg, snap, inj, injKeep, session } };
}

interface Run {
  code: number;
  out: string;
  err: string;
  asked: string[];
}

async function cli(path: string | undefined, args: string[], answer: boolean | undefined = undefined, env: Record<string, string | undefined> = {}): Promise<Run> {
  const r: Run = { code: -1, out: '', err: '', asked: [] };
  r.code = await runCli(path ? ['--db', path, ...args] : args, {
    out: (t) => void (r.out += t),
    err: (t) => void (r.err += t),
    confirm: async (p) => {
      r.asked.push(p);
      return answer === true;
    },
    env,
  });
  return r;
}

function onDisk(path: string): Buffer {
  const parts: Buffer[] = [];
  for (const f of [path, `${path}-wal`, `${path}-shm`]) if (existsSync(f)) parts.push(readFileSync(f));
  return Buffer.concat(parts);
}

function has(path: string, marker: string): boolean {
  return onDisk(path).includes(Buffer.from(marker, 'utf8'));
}

function counts(path: string): Record<string, number> {
  const db = openStore(path);
  try {
    const out: Record<string, number> = {};
    for (const t of EXPORT_TABLES) if (t !== 'audit_log' && t !== 'flags') out[t] = (db.prepare(`SELECT count(*) n FROM ${t}`).get() as { n: number }).n;
    return out;
  } finally {
    db.close();
  }
}

// ---- inspect ----

test('inspect items lists seeded items and filters by partition, kind, status and text (Chinese too)', async () => {
  const s = seed();
  const all = await cli(s.path, ['inspect', 'items']);
  assert.equal(all.code, 0);
  for (const id of [s.ids.A, s.ids.B, s.ids.C, s.ids.D, s.ids.E, s.ids.L]) assert.ok(all.out.includes(id!), `lists ${id}`);
  assert.match(all.out, /6 item\(s\)/);
  assert.ok(all.out.includes('喝乌龙茶'), 'user content printed untouched');

  assert.equal((await cli(s.path, ['inspect', 'items', '--partition', 'procedural'])).out.includes(s.ids.D!), true);
  assert.match((await cli(s.path, ['inspect', 'items', '--partition', 'procedural'])).out, /1 item\(s\)/);
  assert.match((await cli(s.path, ['inspect', 'items', '--kind', 'boundary'])).out, /3 item\(s\)/);
  assert.match((await cli(s.path, ['inspect', 'items', '--status', 'tentative'])).out, /1 item\(s\)/);
  const zh = await cli(s.path, ['inspect', 'items', '--text', '打扰']);
  assert.match(zh.out, /2 item\(s\)/);
  assert.match((await cli(s.path, ['inspect', 'items', '--text', 'ANSWERS'])).out, /1 item\(s\)/);
  assert.match((await cli(s.path, ['inspect', 'items', '--limit', '2'])).out, /2 item\(s\)/);
  const none = await cli(s.path, ['inspect', 'items', '--text', 'no such thing']);
  assert.equal(none.code, 2);
});

test('inspect flags an item whose evidence expired', async () => {
  const s = seed();
  const out = (await cli(s.path, ['inspect', 'items'])).out;
  const eLine = out.split('\n').find((l) => l.startsWith(s.ids.E!))!;
  assert.match(eLine, /evidence expired/);
  const aLine = out.split('\n').find((l) => l.startsWith(s.ids.A!))!;
  assert.doesNotMatch(aLine, /evidence expired/);
  const lLine = out.split('\n').find((l) => l.startsWith(s.ids.L!))!;
  assert.match(lLine, /locked/);
  const detail = await cli(s.path, ['inspect', 'item', s.ids.E!]);
  assert.match(detail.out, /\[evidence expired\]/);
  assert.match(detail.out, /none: evidence expired/);
});

test('inspect item shows evidence records, children and audit history', async () => {
  const s = seed();
  const b = await cli(s.path, ['inspect', 'item', s.ids.B!]);
  assert.equal(b.code, 0);
  assert.ok(b.out.includes(M.rec2), 'evidence record text is shown');
  assert.ok(b.out.includes(s.ids.r2!));
  assert.match(b.out, /origin /);
  assert.ok(b.out.includes(s.ids.C!) && b.out.includes(s.ids.E!), 'children listed');
  assert.match(b.out, /Audit \([1-9]/);
  assert.match(b.out, /create/);
  assert.equal((await cli(s.path, ['inspect', 'item', 'item_nope'])).code, 2);
});

test('inspect injections, one injection, profile and queue', async () => {
  const s = seed();
  const list = await cli(s.path, ['inspect', 'injections']);
  assert.equal(list.code, 0);
  assert.ok(list.out.includes(s.ids.inj!) && list.out.includes(s.ids.injKeep!));
  assert.ok(list.out.indexOf(s.ids.injKeep!) < list.out.indexOf(s.ids.inj!), 'most recent first');
  assert.ok(!list.out.includes(M.inj), 'list shows headers only');
  const one = await cli(s.path, ['inspect', 'injection', s.ids.inj!]);
  assert.ok(one.out.includes(`<memory>${M.inj}</memory>`));
  assert.ok(one.out.includes(s.ids.A!));
  assert.ok(one.out.includes(s.ids.stg!));
  assert.equal((await cli(s.path, ['inspect', 'injection', 'inj_nope'])).code, 2);
  assert.match((await cli(s.path, ['inspect', 'injections', '--session', 'ses_other'])).out, /No injections/);

  const prof = await cli(s.path, ['inspect', 'profile']);
  // D is tentative, so the snapshot is not valid for a new session (M-fix-12): inspect shows the deterministic
  // render a new session gets, and names the stale snapshot without its text.
  assert.equal(prof.code, 0);
  assert.match(prof.out, /Deterministic render in use/);
  assert.ok(prof.out.includes(s.ids.snap!) && !prof.out.includes(M.snap));

  const q0 = await cli(s.path, ['inspect', 'queue']);
  assert.equal(q0.code, 2, 'queue starts empty');

  // forget one of two evidence records: A-like item keeps evidence and is queued; locked L goes to the user
  const db = openStore(s.path);
  const extra = appendRecord(db, { session_id: s.ids.session!, role: 'user', source: 'user', content: 'second voice', ts: 6000 }).record_id;
  db.prepare('INSERT INTO item_evidence (item_id, record_id, relation) VALUES (?, ?, ?)').run(s.ids.L!, extra, 'supports');
  db.prepare('INSERT INTO item_evidence (item_id, record_id, relation) VALUES (?, ?, ?)').run(s.ids.D!, extra, 'supports');
  db.close();
  await cli(s.path, ['forget', 'record', s.ids.r4!, '--yes']);
  const q = await cli(s.path, ['inspect', 'queue']);
  assert.equal(q.code, 0);
  const lines = q.out.split('\n');
  // Queued items are tombstoned at forget time (04 §4.6, M-fix-8): the queue shows the placeholder, not the old text.
  assert.match(lines[0]!, /NEEDS YOU.*forget_locked.*\[locked\].*\[pending rewrite\]/);
  assert.match(lines[1]!, /rewrite.*forget.*\[pending rewrite\]/);
  assert.doesNotMatch(q.out, /canon persona|keep answers short/);
  const profAfter = await cli(s.path, ['inspect', 'profile']);
  // The snapshot built from a tainted item is dropped; what is left is rendered from the remaining items.
  assert.equal(profAfter.code, 0);
  assert.match(profAfter.out, /Deterministic render in use/);
  assert.doesNotMatch(profAfter.out, new RegExp(`${M.snap}|${s.ids.snap}|keep answers short`));
  assert.equal((new DatabaseSync(s.path).prepare('SELECT count(*) n FROM profile_snapshots').get() as { n: number }).n, 0, 'snapshot dropped');
});

// ---- forget: confirmation ----

test('forget needs confirmation: declined or no answer leaves the store untouched', async () => {
  const s = seed();
  const before = counts(s.path);
  const no = await cli(s.path, ['forget', 'item', s.ids.A!], false);
  assert.equal(no.code, 1);
  assert.equal(no.asked.length, 1);
  assert.match(no.out, /Aborted/);
  assert.ok(no.out.includes('This will forget item'), 'what will be deleted is printed before asking');
  assert.deepEqual(counts(s.path), before);
  assert.ok(has(s.path, M.rec1), 'text still on disk after a declined forget');

  const yes = await cli(s.path, ['forget', 'item', s.ids.A!], true);
  assert.equal(yes.code, 0);
  assert.equal(yes.asked.length, 1);
  assert.match(yes.out, /Forgotten\./);
  assert.notDeepEqual(counts(s.path), before);
});

test('--yes skips the question', async () => {
  const s = seed();
  const r = await cli(s.path, ['forget', 'item', s.ids.A!, '--yes']);
  assert.equal(r.code, 0);
  assert.equal(r.asked.length, 0);
});

// ---- forget: by item / record / range, with byte search ----

const ALL_RAW_MARKERS = [M.rec1, M.inj, M.snap, M.fb, M.stg, M.gist];

test('forget item: no marker left in DB, WAL or SHM (measured by byte search)', async () => {
  const s = seed();
  for (const m of ALL_RAW_MARKERS) assert.ok(has(s.path, m), `marker present before: ${m}`);
  const r = await cli(s.path, ['forget', 'item', s.ids.A!, '--yes']);
  assert.equal(r.code, 0);
  assert.match(r.out, /residueMayRemain: false/);
  assert.match(r.out, /feedback dropped: 1/, 'feedback linked to the dropped injection goes too (04 §4.13)');
  for (const m of ALL_RAW_MARKERS) assert.ok(!has(s.path, m), `marker gone: ${m}`);
  // untouched data is still there
  assert.ok(has(s.path, M.rec2) && has(s.path, 'unrelated chatter'));
  const left = await cli(s.path, ['inspect', 'items']);
  assert.ok(!left.out.includes(s.ids.A!) && left.out.includes(s.ids.B!));
  assert.ok((await cli(s.path, ['inspect', 'injection', s.ids.inj!])).code === 2, 'injection log dropped');
  assert.ok((await cli(s.path, ['inspect', 'injection', s.ids.injKeep!])).code === 0, 'unrelated injection stays');
});

test('a reader holding the WAL open blocks the truncate: residueMayRemain is reported, and a later run clears it', async () => {
  const s = seed();
  const reader = new DatabaseSync(s.path);
  reader.exec('BEGIN');
  reader.prepare('SELECT count(*) FROM records').get(); // read transaction pins the WAL
  const r = await cli(s.path, ['forget', 'item', s.ids.A!, '--yes']);
  assert.equal(r.code, 0);
  assert.match(r.out, /residueMayRemain: true/);
  assert.match(r.out, /WARNING: the write-ahead log could not be truncated/);
  reader.exec('COMMIT');
  reader.close();
  // any later open retries the pending truncate (openStore)
  assert.equal((await cli(s.path, ['inspect', 'items'])).code, 0);
  for (const m of ALL_RAW_MARKERS) assert.ok(!has(s.path, m), `marker gone after the retry: ${m}`);
});

test('forget range: removes records, items and feedback in the range, and leaves no marker', async () => {
  const s = seed();
  // range covers r1 (1000), r2 (2000) and the feedback at 1500; not r3 (3000) or r4 (5000)
  for (const m of [...ALL_RAW_MARKERS, M.rec2]) assert.ok(has(s.path, m));
  const r = await cli(s.path, ['forget', 'range', '--from', '900', '--to', '2500', '--yes']);
  assert.equal(r.code, 0);
  for (const m of [...ALL_RAW_MARKERS, M.rec2]) assert.ok(!has(s.path, m), `marker gone: ${m}`);
  assert.ok(has(s.path, M.rec3), 'record outside the range is kept');
  const items = (await cli(s.path, ['inspect', 'items'])).out;
  assert.ok(!items.includes(s.ids.A!) && !items.includes(s.ids.B!));
  // C had its own evidence (r3): kept, detached from B, queued for rewrite
  assert.ok(items.includes(s.ids.C!));
  const c = (await cli(s.path, ['inspect', 'item', s.ids.C!])).out;
  assert.doesNotMatch(c, /parent:/);
  assert.match(c, /rewrite queue: forget/);
  // the evidence-expired child went with its parent
  assert.ok(!items.includes(s.ids.E!));
});

test('forget range accepts dates and an open end', async () => {
  const s = seed();
  // seeded records are at 1970-01-01 (epoch seconds up to 5000), so this date range has them all
  const r = await cli(s.path, ['forget', 'range', '--from', '1970-01-01', '--yes']);
  assert.equal(r.code, 0);
  assert.equal(counts(s.path).records, 0);
  // YYYY-MM-DD is local midnight in the given zone (M-fix-6 F14); UTC here keeps this test zone-independent.
  assert.equal(parseTime('2026-11-18', 'time', 'UTC'), Date.parse('2026-11-18T00:00:00Z') / 1000);
  assert.equal(parseTime('1234'), 1234);
  assert.equal((await cli(s.path, ['forget', 'range', '--from', 'garbage', '--yes'])).code, 1);
  assert.equal((await cli(s.path, ['forget', 'range', '--yes'])).code, 1);
  assert.equal((await cli(s.path, ['forget', 'range', '--from', '10', '--to', '5', '--yes'])).code, 1);
});

test('forget record by id, several at once', async () => {
  const s = seed();
  const r = await cli(s.path, ['forget', 'record', s.ids.r1!, s.ids.r2!, 'rec_unknown', '--yes']);
  assert.equal(r.code, 0);
  assert.match(r.err, /record not found: rec_unknown/);
  assert.ok(!has(s.path, M.rec1) && !has(s.path, M.rec2));
  assert.ok(has(s.path, M.rec3));
});

// ---- forget: nothing matched, warnings ----

test('forget with nothing to match exits 2 and changes nothing', async () => {
  const s = seed();
  const before = counts(s.path);
  assert.equal((await cli(s.path, ['forget', 'item', 'item_nope', '--yes'])).code, 2);
  assert.equal((await cli(s.path, ['forget', 'record', 'rec_nope', '--yes'])).code, 2);
  const empty = await cli(s.path, ['forget', 'range', '--from', '700000', '--to', '800000', '--yes']);
  assert.equal(empty.code, 2);
  assert.match(empty.out, /Nothing matched/);
  assert.deepEqual(counts(s.path), before);
});

test('forget of a parent warns about children whose evidence expired', async () => {
  const s = seed();
  const r = await cli(s.path, ['forget', 'item', s.ids.B!], false);
  assert.match(r.out, /WARNING: 1 item\(s\) with expired evidence/);
  assert.ok(r.out.includes('深夜也别打扰'));
  assert.equal(r.code, 1);
  // forgetting E itself (the expired item) does not warn about itself
  const own = await cli(s.path, ['forget', 'item', s.ids.E!], false);
  assert.doesNotMatch(own.out, /WARNING/);
});

test('forget warns before deleting a locked item (user may delete it) and shows forget_locked queue entries', async () => {
  const s = seed();
  const r = await cli(s.path, ['forget', 'item', s.ids.L!], false);
  assert.match(r.out, /WARNING: 1 locked item\(s\) will be deleted/);
  assert.equal(r.code, 1);
  const done = await cli(s.path, ['forget', 'item', s.ids.L!, '--yes']);
  assert.equal(done.code, 0);
  assert.ok(!(await cli(s.path, ['inspect', 'items'])).out.includes(s.ids.L!));
});

// ---- preview fidelity ----

test('preview equals the real result and leaves the store byte-for-byte equivalent', () => {
  const a = seed();
  const b = seed();
  const dbA = openStore(a.path);
  const dbB = openStore(b.path);
  try {
    const target = { type: 'range', fromTs: 900, toTs: 2500 } as const;
    const exportBefore = JSON.stringify(dump(dbA));
    const preview = previewForget(dbA, target);
    assert.equal(JSON.stringify(dump(dbA)), exportBefore, 'preview changed nothing');
    assert.equal(dbA.isTransaction, false);
    const real = executeForget(dbB, target);
    assert.deepEqual({ ...preview.result, residueMayRemain: false }, { ...real, residueMayRemain: false });
    assert.equal(preview.deleted.length, real.itemsDeleted);
    assert.equal(preview.queuedForRewrite.length, real.itemsQueuedForRewrite);
    assert.ok(has(a.path, M.rec1), 'preview did not delete anything on disk');
  } finally {
    dbA.close();
    dbB.close();
  }
});

function dump(db: Db): unknown {
  return Object.fromEntries(EXPORT_TABLES.map((t) => [t, db.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all()]));
}

// ---- export ----

test('export to a directory writes owner-only JSONL files; without a directory it prints JSON', async () => {
  const s = seed();
  const dir = join(s.dir, 'out');
  const r = await cli(s.path, ['export', dir]);
  assert.equal(r.code, 0);
  const files = readdirSync(dir).sort();
  assert.ok(files.includes('manifest.json') && files.includes('items.jsonl') && files.includes('records.jsonl'));
  for (const f of files) assert.equal(statSync(join(dir, f)).mode & 0o777, 0o600, `${f} is owner-only`);
  const manifest = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8')) as { counts: Record<string, number> };
  assert.equal(manifest.counts.items, 6);
  assert.ok(readFileSync(join(dir, 'items.jsonl'), 'utf8').includes('喝乌龙茶'));

  const j = await cli(s.path, ['export']);
  assert.equal(j.code, 0);
  const data = JSON.parse(j.out) as { items: unknown[]; records: unknown[] };
  assert.equal(data.items.length, 6);
  assert.equal(data.records.length, 4); // r0 expired
});

// ---- errors ----

test('usage and store errors exit 1; a missing store is never created', async () => {
  const s = seed();
  assert.equal((await cli(undefined, ['inspect', 'items'])).code, 1);
  const missing = join(s.dir, 'nope.db');
  const m = await cli(missing, ['inspect', 'items']);
  assert.equal(m.code, 1);
  assert.match(m.err, /store not found/);
  assert.equal(existsSync(missing), false);
  assert.equal((await cli(s.path, ['frobnicate'])).code, 1);
  assert.equal((await cli(s.path, ['inspect'])).code, 1);
  assert.equal((await cli(s.path, ['inspect', 'items', '--limit', 'x'])).code, 1);
  assert.equal((await cli(s.path, ['forget'])).code, 1);
  assert.equal((await cli(s.path, ['--bogus-flag'])).code, 1);
  assert.equal((await cli(s.path, [])).code, 1);
  assert.equal((await cli(s.path, ['--help'])).code, 0);
  // VALISE_DB works in place of --db
  assert.equal((await cli(undefined, ['inspect', 'items'], undefined, { VALISE_DB: s.path })).code, 0);
});

// ---- the real executable, real stdin ----

const BIN = new URL('../../src/control/valise.ts', import.meta.url).pathname;

function spawn(path: string, args: string[], input: string) {
  return spawnSync(process.execPath, ['--experimental-sqlite', '--no-warnings', BIN, '--db', path, ...args], { input, encoding: 'utf8' });
}

test('spawned executable: stdin answers drive the confirmation; closed stdin aborts', () => {
  const s = seed();
  const closed = spawn(s.path, ['forget', 'item', s.ids.A!], '');
  assert.equal(closed.status, 1);
  assert.match(closed.stdout, /Aborted/);
  assert.ok(has(s.path, M.rec1));

  const n = spawn(s.path, ['forget', 'item', s.ids.A!], 'n\n');
  assert.equal(n.status, 1);
  assert.ok(has(s.path, M.rec1));

  const y = spawn(s.path, ['forget', 'item', s.ids.A!], 'y\n');
  assert.equal(y.status, 0, y.stderr);
  assert.match(y.stdout, /Forgotten\./);
  for (const m of ALL_RAW_MARKERS) assert.ok(!has(s.path, m), `marker gone after spawned forget: ${m}`);

  const nothing = spawn(s.path, ['forget', 'item', s.ids.A!, '--yes'], '');
  assert.equal(nothing.status, 2);
  const list = spawn(s.path, ['inspect', 'items'], '');
  assert.equal(list.status, 0);
  assert.match(list.stdout, /5 item\(s\)/);
});

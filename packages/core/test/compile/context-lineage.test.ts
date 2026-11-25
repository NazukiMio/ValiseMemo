// M-fix-8: lineage covers what the model saw (context evidence), and items queued for rewrite are
// tombstoned at once (reviews/M-final-3.md H1; docs/04 §4.6, §4.14). Finish line: 0 bytes of a forgotten
// record on disk immediately after forget, before any compile. RETIRE-1: on the batch path. Scripted replies;
// invented content.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { applyExperienceBatch, prepareExperienceBatch, StaleExperienceBatch } from '../../src/compile/experience.ts';
import { frozenProfile } from '../../src/compile/profile.ts';
import { listQueue } from '../../src/control/inspect.ts';
import { recall } from '../../src/retrieve/recall.ts';
import { openStore, type Db } from '../../src/store/db.ts';
import { forgetRecords } from '../../src/store/forget.ts';
import { latestSnapshot } from '../../src/store/injections.ts';
import { createItem, evidenceOf, getItem, type ItemRow } from '../../src/store/items.ts';
import { appendRecord } from '../../src/store/records.ts';
import { MIGRATIONS } from '../../src/store/schema.ts';
import { preTurn } from '../../src/service/turn.ts';
import { addFrom, batchCompile, freshStore, sessionStart, type BatchRecordView } from '../helpers.ts';

const SECRET = '密室在钟楼背后';
const MARK = '钟楼';
const TOMB = '[pending rewrite]';

function diskHits(path: string, marker: string): number {
  const needle = Buffer.from(marker, 'utf8');
  let n = 0;
  for (const f of [path, `${path}-wal`, `${path}-shm`]) {
    if (!existsSync(f)) continue;
    const buf = readFileSync(f);
    for (let i = buf.indexOf(needle); i !== -1; i = buf.indexOf(needle, i + 1)) n++;
  }
  return n;
}
function tableHits(db: Db, marker: string): string[] {
  const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as { name: string }[]).map((t) => t.name);
  return tables.filter((t) => JSON.stringify(db.prepare(`SELECT * FROM "${t}"`).all()).includes(marker));
}
const items = (db: Db): ItemRow[] => db.prepare('SELECT * FROM items ORDER BY rowid').all() as unknown as ItemRow[];
const user = (db: Db, s: string, content: string) => appendRecord(db, { session_id: s, role: 'user', source: 'user', content });

/** The audit's H1 reply: cites only the walking line, copies the secret line's words into the gist. */
const h1 = (gist = `用户喜欢散步，常去${SECRET}`) => ({ records }: { records: BatchRecordView[] }) =>
  ({ changes: [addFrom(records, 'h', gist, '我喜欢散步', { kind: 'preference', importance: 3 })], profile: ['h'] });

function seedH1(db: Db, session: string) {
  const secret = user(db, session, `${SECRET}，只有我知道`);
  const walk = user(db, session, '我喜欢散步');
  return { secret, walk };
}

describe('H1: text copied from an uncited record does not survive forgetting', () => {
  test('after commit: the item gets context evidence; forget queues it; 0 bytes before any compile', () => {
    const { db, session, path } = freshStore();
    const { secret, walk } = seedH1(db, session);
    batchCompile(db, h1());
    const [it] = items(db);
    assert.match(it!.gist, new RegExp(MARK), 'precondition: the model copied the secret');
    const ev = evidenceOf(db, it!.item_id);
    assert.deepEqual(ev.find((e) => e.record_id === secret.record_id)?.relation, 'context');
    assert.equal(it!.evidence_count, 1, 'context evidence does not count');
    assert.ok(latestSnapshot(db)?.content.includes(MARK), 'precondition: the profile holds it too');

    const res = forgetRecords(db, [secret.record_id]);
    assert.equal(res.itemsDeleted, 0, 'kept: it still has the walking line');
    assert.equal(res.itemsQueuedForRewrite, 1);
    assert.deepEqual(tableHits(db, MARK), []);
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    assert.equal(diskHits(path, MARK), 0);
    const now = getItem(db, it!.item_id)!;
    assert.equal(now.gist, TOMB);
    assert.equal(now.detail, null);
    assert.ok(evidenceOf(db, now.item_id).some((e) => e.record_id === walk.record_id), 'evidence kept');
  });

  test('during a run: a forget between the request and the apply aborts the whole batch → nothing written, 0 bytes', () => {
    const { db, session, path } = freshStore();
    const { secret } = seedH1(db, session);
    const work = prepareExperienceBatch(db)!;
    const reply = h1()({ records: (JSON.parse(work.request.user) as { records: BatchRecordView[] }).records });
    forgetRecords(db, [secret.record_id]);
    assert.throws(() => applyExperienceBatch(db, work, reply), StaleExperienceBatch);
    assert.deepEqual(tableHits(db, MARK), []);
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    assert.equal(diskHits(path, MARK), 0);
  });

  test('pinned limitation: a paraphrase that shares no 4 characters and no keywords is not tracked', () => {
    const { db, session, path } = freshStore();
    const { secret } = seedH1(db, session);
    // "隐秘房间" for "密室", "塔下" for "钟楼背后": no verbatim window, no shared bigram.
    // M-fix-10: "晓得", not "知道": the forget-time sweep catches any shared 2-gram, and 知道 is in the secret line.
    batchCompile(db, h1('用户喜欢散步，晓得一处隐秘房间藏在高塔下'));
    const [it] = items(db);
    assert.ok(!evidenceOf(db, it!.item_id).some((e) => e.record_id === secret.record_id), 'no context link');
    forgetRecords(db, [secret.record_id]);
    // Documented limit (docs/04 §4.6): this residue survives and must be found by the user in inspect.
    assert.ok(diskHits(path, '隐秘房间') > 0);
  });
});

describe('tombstones', () => {
  test('a queued multi-evidence item holds no forgotten bytes before any compile, audit included', () => {
    const { db, session, path } = freshStore();
    user(db, session, '我每周六去攀岩');
    const coach = user(db, session, '攀岩教练叫老周');
    batchCompile(db, ({ records }) => ({ changes: [{ ...addFrom(records, 'c', '用户每周六去攀岩', '我每周六去攀岩', { kind: 'preference', reason: '攀岩教练叫老周' }),
      evidence: [{ record_id: records[0]!.record_id, quote: '我每周六去攀岩' }, { record_id: coach.record_id, quote: '攀岩教练叫老周' }] }], profile: ['c'] }));
    forgetRecords(db, [coach.record_id]);
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    assert.equal(diskHits(path, '老周'), 0);
    assert.deepEqual(tableHits(db, '老周'), []);
    assert.equal(getItem(db, items(db)[0]!.item_id)!.gist, TOMB);
  });

  test('recall, standing items and the profile never show a tombstone', () => {
    const { db, session } = freshStore();
    user(db, session, '以后回答先给结论');
    const d2 = user(db, session, '回答先给结论，这点很重要');
    batchCompile(db, ({ records }) => ({ changes: [{ ...addFrom(records, 'd', '回答用户时先给结论', '以后回答先给结论', { kind: 'directive', importance: 3 }),
      evidence: [{ record_id: records[0]!.record_id, quote: '以后回答先给结论' }, { record_id: d2.record_id, quote: '回答先给结论' }] }], profile: ['d'] }));
    forgetRecords(db, [d2.record_id]);
    assert.equal(items(db)[0]!.gist, TOMB);
    const hits = recall(db, { query: '回答 结论 pending rewrite', trigger: 'other', config: { timezone: 'UTC' } });
    assert.equal(hits.entries.length, 0, 'recall skips it');
    const s = sessionStart(db, { hostSessionId: 'next' });
    const r = preTurn(db, { session_id: s.session_id, text: '早上好', config: { timezone: 'UTC' } });
    assert.doesNotMatch(r.rendered, /pending rewrite/, 'standing skips it');
    assert.doesNotMatch(frozenProfile(db).profile, /pending rewrite/, 'profile skips it');
    assert.doesNotMatch(latestSnapshot(db)?.content ?? '', /pending rewrite/);
  });

  test('the next compile rewrites from the remaining evidence only (the request never holds the old text)', () => {
    const { db, session } = freshStore();
    const { secret, walk } = seedH1(db, session);
    batchCompile(db, h1());
    forgetRecords(db, [secret.record_id]);
    const work = prepareExperienceBatch(db)!;
    assert.equal(work.rewrites.length, 1);
    assert.doesNotMatch(work.request.user, new RegExp(`${MARK}|密室`));
    assert.match(work.request.user, /我喜欢散步/);
    const [it] = items(db);
    applyExperienceBatch(db, work, { changes: [], rewrites: [{ item_id: it!.item_id, version: it!.version, disposition: 'replace', gist: '用户喜欢散步',
      evidence: [{ record_id: walk.record_id, quote: '我喜欢散步' }] }] });
    assert.equal(items(db)[0]!.gist, '用户喜欢散步');
    assert.equal((db.prepare('SELECT count(*) n FROM rewrite_queue').get() as { n: number }).n, 0);
  });

  test('an item left with only context evidence is deleted, not queued', () => {
    const { db, session } = freshStore();
    const { walk } = seedH1(db, session);
    batchCompile(db, h1());
    const res = forgetRecords(db, [walk.record_id]);
    assert.equal(res.itemsDeleted, 1);
    assert.equal(items(db).length, 0);
  });
});

describe('locked items', () => {
  test('forget_locked: tombstoned at once, left for the user, listed by inspect queue, never rewritten by compile', () => {
    const { db, session, path } = freshStore();
    const a = user(db, session, '你的名字叫小瓦');
    const b = user(db, session, '小瓦住在灯塔里');
    const it = createItem(db, { partition: 'self', kind: 'persona', gist: '助手叫小瓦，住在灯塔里', importance: 4, source_type: 'user_stated', status: 'confirmed', locked: true, evidence: [a.record_id, b.record_id] }, 'user');
    const res = forgetRecords(db, [b.record_id]);
    assert.equal(res.itemsQueuedForUser, 1);
    assert.equal(getItem(db, it.item_id)!.gist, TOMB);
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    assert.equal(diskHits(path, '灯塔'), 0);
    const q = listQueue(db);
    assert.deepEqual(q.map((e) => [e.item_id, e.reason, e.locked]), [[it.item_id, 'forget_locked', true]]);
    user(db, session, '我喜欢散步');
    const work = prepareExperienceBatch(db)!;
    assert.equal(work.rewrites.length, 0, 'a locked item is never offered for a rewrite');
    applyExperienceBatch(db, work, { changes: [] });
    assert.equal(getItem(db, it.item_id)!.gist, TOMB, 'compile does not rewrite a locked item');
  });
});

// "caps do not hold back pending rewrites" went with the v1 abort cap: the batch path has no cap, and a pending
// rewrite rides in the next batch (experience-batch.test.ts "a rewrite-only batch uses surviving citations …").

describe('migration v3', () => {
  test('v2 store with evidence → v3 keeps rows, keys and cascades, and accepts context', () => {
    const { path, db: fresh } = freshStore();
    fresh.close();
    // Rebuild a v2 store in a new file from the first two migrations.
    const v2path = path.replace(/memory\.db$/, 'v2.db');
    const { DatabaseSync } = process.getBuiltinModule('node:sqlite') as typeof import('node:sqlite');
    const raw = new DatabaseSync(v2path);
    raw.exec(MIGRATIONS[0]!);
    raw.exec(MIGRATIONS[1]!);
    raw.exec('PRAGMA user_version = 2');
    raw.exec(`INSERT INTO sessions (session_id, start_ts, start_tick) VALUES ('s', 0, 0);
      INSERT INTO records (record_id, session_id, ts, tick, role, source, trust, content) VALUES ('r', 's', 0, 0, 'user', 'user', 'high', '你好');
      INSERT INTO items (item_id, partition, kind, gist, importance, source_type, status, last_evidence_tick, created_tick, updated_ts)
        VALUES ('i', 'user', 'fact', '用户打了招呼', 2, 'user_stated', 'confirmed', 0, 0, 0);
      INSERT INTO item_evidence (item_id, record_id, relation) VALUES ('i', 'r', 'origin');`);
    raw.close();
    const db = openStore(v2path);
    assert.equal((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, MIGRATIONS.length);
    assert.deepEqual(evidenceOf(db, 'i').map((e) => ({ ...e })), [{ record_id: 'r', relation: 'origin' }]);
    db.prepare('DELETE FROM item_evidence').run();
    db.prepare("INSERT INTO item_evidence (item_id, record_id, relation) VALUES ('i', 'r', 'context')").run();
    assert.throws(() => db.prepare("INSERT INTO item_evidence (item_id, record_id, relation) VALUES ('i', 'r', 'origin')").run(), /UNIQUE|PRIMARY/);
    db.prepare('DELETE FROM records WHERE record_id = ?').run('r');
    assert.equal((db.prepare('SELECT count(*) n FROM item_evidence').get() as { n: number }).n, 0, 'FK cascade kept');
    assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'item_evidence_record'").get(), 'index kept');
    db.close();
  });
});

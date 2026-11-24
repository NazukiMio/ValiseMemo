// M-fix-8: lineage covers what the model saw (context evidence), and items queued for rewrite are
// tombstoned at once (reviews/M-final-3.md H1; docs/04 §4.6, §4.14). Finish line: 0 bytes of a forgotten
// record on disk immediately after forget, before any compile. Scripted clients; invented content.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import {
  appendRecord, compile, createItem, listQueue, evidenceOf, forgetRecords, getItem, latestSnapshot, openStore, preTurn, recall, sessionStart,
  MIGRATIONS,
  type Db, type ItemRow, type ModelClient, type ModelRequest,
} from '../../src/index.ts';
import { freshStore } from '../helpers.ts';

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

/** The audit's H1 model: cites only the walking line, copies the secret line's words into the gist. */
function h1Client(opts: { gist?: string; rewrite?: (req: ModelRequest) => unknown } = {}) {
  const calls: ModelRequest[] = [];
  const c: ModelClient & { calls: ModelRequest[] } = {
    calls,
    async complete(req) {
      calls.push(req);
      if (req.task === 'extract') {
        const walk = /^\[(r\d+)\] user\/user: 我喜欢散步/m.exec(req.user);
        if (!walk) return { candidates: [] };
        return { candidates: [{ partition: 'user', kind: 'preference', gist: opts.gist ?? `用户喜欢散步，常去${SECRET}`, importance: 3, evidence: [walk[1]], source: 'user_stated' }] };
      }
      if (req.task === 'merge') return { relation: 'unrelated', target: null };
      if (req.task === 'profile') return { profile: [...req.user.matchAll(/^\[[a-z]+, \d\] (.*)$/gm)].map((m) => m[1]).join('。') };
      if (req.task === 'rewrite') return opts.rewrite?.(req) ?? { gist: '用户喜欢散步', detail: null };
      throw new Error(`unexpected ${req.task}`);
    },
  };
  return c;
}

function seedH1(db: Db, session: string) {
  const secret = user(db, session, `${SECRET}，只有我知道`);
  const walk = user(db, session, '我喜欢散步');
  return { secret, walk };
}

describe('H1: text copied from an uncited record does not survive forgetting', () => {
  test('after commit: the item gets context evidence; forget queues it; 0 bytes before any compile', async () => {
    const { db, session, path } = freshStore();
    const { secret, walk } = seedH1(db, session);
    await compile(db, h1Client());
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
    assert.equal(diskHits(path, MARK), 0);
    const now = getItem(db, it!.item_id)!;
    assert.equal(now.gist, TOMB);
    assert.equal(now.detail, null);
    assert.ok(evidenceOf(db, now.item_id).some((e) => e.record_id === walk.record_id), 'evidence kept');
  });

  test('during a run: candidate committed, forget while the profile call is awaited → 0 bytes', async () => {
    const { db, session, path } = freshStore();
    const { secret } = seedH1(db, session);
    const inner = h1Client();
    let entered!: () => void;
    let release!: () => void;
    const enteredP = new Promise<void>((r) => (entered = r));
    const releaseP = new Promise<void>((r) => (release = r));
    const pausing: ModelClient = {
      async complete(req) {
        if (req.task === 'profile') {
          entered();
          await releaseP;
        }
        return inner.complete(req);
      },
    };
    const run = compile(db, pausing).catch((e: Error) => e);
    await enteredP;
    assert.equal(items(db).length, 1, 'the candidate is committed');
    forgetRecords(db, [secret.record_id]);
    release();
    await run;
    assert.deepEqual(tableHits(db, MARK), []);
    assert.equal(diskHits(path, MARK), 0);
  });

  test('pinned limitation: a paraphrase that shares no 4 characters and no keywords is not tracked', async () => {
    const { db, session, path } = freshStore();
    const { secret } = seedH1(db, session);
    // "隐秘房间" for "密室", "塔下" for "钟楼背后": no verbatim window, no shared bigram.
    // M-fix-10: "晓得", not "知道": the forget-time sweep catches any shared 2-gram, and 知道 is in the secret line.
    await compile(db, h1Client({ gist: '用户喜欢散步，晓得一处隐秘房间藏在高塔下' }));
    const [it] = items(db);
    assert.ok(!evidenceOf(db, it!.item_id).some((e) => e.record_id === secret.record_id), 'no context link');
    forgetRecords(db, [secret.record_id]);
    // Documented limit (docs/04 §4.6): this residue survives and must be found by the user in inspect.
    assert.ok(diskHits(path, '隐秘房间') > 0);
  });
});

describe('tombstones', () => {
  test('a queued multi-evidence item holds no forgotten bytes before any compile, audit included', async () => {
    const { db, session, path } = freshStore();
    const a = user(db, session, '我每周六去攀岩');
    user(db, session, '攀岩教练叫老周');
    const c: ModelClient = {
      async complete(req) {
        if (req.task === 'extract') return { candidates: [{ partition: 'user', kind: 'preference', gist: '用户每周六去攀岩', detail: '攀岩教练叫老周', importance: 2, evidence: ['r1', 'r2'], source: 'user_stated' }] };
        if (req.task === 'profile') return { profile: '用户每周六去攀岩。' };
        return { relation: 'unrelated', target: null };
      },
    };
    await compile(db, c);
    const coach = db.prepare("SELECT record_id FROM records WHERE content LIKE '%老周%'").get() as { record_id: string };
    forgetRecords(db, [coach.record_id]);
    assert.equal(diskHits(path, '老周'), 0);
    assert.deepEqual(tableHits(db, '老周'), []);
    assert.equal(getItem(db, items(db)[0]!.item_id)!.gist, TOMB);
    assert.ok(a);
  });

  test('recall, standing items and the profile never show a tombstone', async () => {
    const { db, session } = freshStore();
    const d1 = user(db, session, '以后回答先给结论');
    const d2 = user(db, session, '回答先给结论，这点很重要');
    const c: ModelClient = {
      async complete(req) {
        if (req.task === 'extract') return { candidates: [{ partition: 'user', kind: 'directive', gist: '回答用户时先给结论', importance: 3, evidence: ['r1', 'r2'], source: 'user_stated' }] };
        if (req.task === 'profile') return { profile: [...req.user.matchAll(/^\[[a-z]+, \d\] (.*)$/gm)].map((m) => m[1]).join('。') || '（空）' };
        if (req.task === 'rewrite') throw Object.assign(new Error('down'), { name: 'ModelHttpError' });
        return { relation: 'unrelated', target: null };
      },
    };
    await compile(db, c);
    forgetRecords(db, [d2.record_id]);
    assert.equal(items(db)[0]!.gist, TOMB);
    const hits = recall(db, { query: '回答 结论 pending rewrite', trigger: 'other', config: { timezone: 'UTC' } });
    assert.equal(hits.entries.length, 0, 'recall skips it');
    const s = sessionStart(db, { hostSessionId: 'next' });
    const r = preTurn(db, { session_id: s.session_id, text: '早上好', config: { timezone: 'UTC' } });
    assert.doesNotMatch(r.rendered, /pending rewrite/, 'standing skips it');
    await compile(db, c).catch(() => undefined); // rewrite fails: the item stays a tombstone
    assert.doesNotMatch(latestSnapshot(db)?.content ?? '', /pending rewrite/, 'profile skips it');
    assert.ok(d1);
  });

  test('the next compile rewrites from the remaining evidence only (the request never holds the old text)', async () => {
    const { db, session } = freshStore();
    const { secret } = seedH1(db, session);
    const cl = h1Client();
    await compile(db, cl);
    forgetRecords(db, [secret.record_id]);
    await compile(db, cl);
    const rw = cl.calls.filter((r) => r.task === 'rewrite');
    assert.equal(rw.length, 1);
    assert.doesNotMatch(JSON.stringify(rw[0]), new RegExp(`${MARK}|密室`));
    assert.match(rw[0]!.user, /我喜欢散步/);
    assert.equal(items(db)[0]!.gist, '用户喜欢散步');
    assert.equal((db.prepare('SELECT count(*) n FROM rewrite_queue').get() as { n: number }).n, 0);
  });

  test('an item left with only context evidence is deleted, not queued', async () => {
    const { db, session } = freshStore();
    const { secret, walk } = seedH1(db, session);
    await compile(db, h1Client());
    const res = forgetRecords(db, [walk.record_id]);
    assert.equal(res.itemsDeleted, 1);
    assert.equal(items(db).length, 0);
    assert.ok(secret);
  });
});

describe('locked items', () => {
  test('forget_locked: tombstoned at once, left for the user, listed by inspect queue, never rewritten by compile', async () => {
    const { db, session, path } = freshStore();
    const a = user(db, session, '你的名字叫小瓦');
    const b = user(db, session, '小瓦住在灯塔里');
    const it = createItem(db, { partition: 'self', kind: 'persona', gist: '助手叫小瓦，住在灯塔里', importance: 4, source_type: 'user_stated', status: 'confirmed', locked: true, evidence: [a.record_id, b.record_id] }, 'user');
    const res = forgetRecords(db, [b.record_id]);
    assert.equal(res.itemsQueuedForUser, 1);
    assert.equal(getItem(db, it.item_id)!.gist, TOMB);
    assert.equal(diskHits(path, '灯塔'), 0);
    const q = listQueue(db);
    assert.deepEqual(q.map((e) => [e.item_id, e.reason, e.locked]), [[it.item_id, 'forget_locked', true]]);
    await compile(db, h1Client());
    assert.equal(getItem(db, it.item_id)!.gist, TOMB, 'compile does not rewrite a locked item');
  });
});

describe('caps do not hold back pending rewrites', () => {
  test('an abort-capped store still rewrites a tombstone on the next compile', async () => {
    const { db, session } = freshStore();
    const { secret } = seedH1(db, session);
    await compile(db, h1Client());
    // Force the abort cap for the current range start.
    user(db, session, '新的一句');
    const tick = (db.prepare('SELECT tick FROM clock').get() as { tick: number }).tick;
    const from = Number((db.prepare("SELECT value FROM flags WHERE name = 'compiled_through_rowid'").get() as { value: string }).value);
    db.prepare("INSERT INTO flags(name, value) VALUES ('compile_failures', ?)").run(JSON.stringify({ from, tick, transport: 0, content: 0, aborts: 5 }));
    forgetRecords(db, [secret.record_id]);
    const res = await compile(db, h1Client());
    assert.equal(res.capped, true);
    assert.equal(res.rewritten, 1);
    assert.equal(items(db)[0]!.gist, '用户喜欢散步');
  });
});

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

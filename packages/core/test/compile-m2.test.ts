// M2-min-1: minimal compile. The fixture conversation is invented; replies are hand-written and replayed
// offline from packages/prompts/fixtures/<task>/<hash>.json. Nothing here talks to a real model.
//
// To author a reply after a prompt change: VALISE_DUMP_DIR=/some/dir npm test, then read the dumped
// <hash>.request.json files and write <hash>.json ({ "reply": … }) next to the others.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import {
  appendRecord, compile, compiledThrough, forgetRecords, getItem, latestSnapshot, openSession, postTurn,
  sessionStart, turn, ReplayClient, FIXTURES_DIR, HandleMap, WATERMARK, getFlag,
  type Db, type ItemRow, type ModelClient, type ModelRequest,
} from '../src/index.ts';
import { freshStore } from './helpers.ts';

const H = 3600;
const T0 = Date.UTC(2026, 2, 2, 10) / 1000; // Mon 2 Mar 2026, 10:00 UTC
const config = { timezone: 'UTC' };
const replay = (): ReplayClient => new ReplayClient(FIXTURES_DIR, process.env.VALISE_DUMP_DIR);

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

const items = (db: Db): ItemRow[] => db.prepare('SELECT * FROM items ORDER BY created_tick, rowid').all() as unknown as ItemRow[];
const byGist = (db: Db, s: string): ItemRow[] => items(db).filter((i) => i.gist.includes(s));
const one = (db: Db, s: string): ItemRow => {
  const m = byGist(db, s).filter((i) => i.status !== 'superseded');
  assert.equal(m.length, 1, `exactly one live item with "${s}": ${JSON.stringify(items(db).map((i) => [i.gist, i.status]))}`);
  return m[0]!;
};
const rowCounts = (db: Db) =>
  Object.fromEntries(
    ['items', 'item_evidence', 'audit_log', 'profile_snapshots', 'records', 'injections', 'staging'].map((t) => [
      t,
      (db.prepare(`SELECT count(*) n FROM ${t}`).get() as { n: number }).n,
    ]),
  );

/** Drives the conversation through turn()/postTurn() like an adapter would. */
function conversation(db: Db, client: ModelClient) {
  const st = { sid: openSession(db, 'pi-1', T0 - 60), handles: new HandleMap() };
  return {
    st,
    async say(text: string, now: number, reply?: string) {
      const r = await turn(db, { session_id: st.sid, text, now, config, handles: st.handles }, { compiler: client, compileEveryTurns: 1000, compileOptions: { config } });
      st.sid = r.session_id;
      st.handles = r.handles;
      if (reply) postTurn(db, { session_id: st.sid, assistantText: reply, now: now + 5 });
      return r;
    },
  };
}

const S1: [string, string][] = [
  ['我叫阿澄，在马德里做UI设计。', '你好阿澄！很高兴认识你。'],
  ['以后回答先给结论', '好的。'],
  ['我不太喜欢香菜。', '记下了。'],
  ['帮我把日历同步一下', '已经把你的日历同步好了。'],
  ['I usually go climbing on Saturdays.', 'Nice, that sounds fun!'],
  ['我的攀岩教练叫老周。', '好的。'],
];
const S2: [string, string][] = [
  ['周六去哪攀岩好？先给结论。', '结论：去室内攀岩馆。'],
  ['我周六一般去攀岩。', '对，你说过。'],
  ['我换工作了，现在在巴塞罗那做UI设计。', '恭喜！'],
  ['下雨的周六我就去健身房。', '明白。'],
];

async function runFixture() {
  const { db, path } = freshStore();
  const client = replay();
  const c = conversation(db, client);
  for (const [i, [u, a]] of S1.entries()) await c.say(u, T0 + i * 120, a);
  const s1 = c.st.sid;
  // Next day: idle rollover; the closed session is compiled before the first injection.
  const T1 = T0 + 24 * H;
  const first = await c.say(S2[0]![0], T1, S2[0]![1]);
  for (const [i, [u, a]] of S2.slice(1).entries()) await c.say(u, T1 + (i + 1) * 120, a);
  return { db, path, client, c, s1, first, T1 };
}

describe('M2-min-1 compile on the fixture conversation (offline replay)', () => {
  test('session 1: kinds and initial status rules', async () => {
    const { db, s1, first } = await runFixture();
    assert.equal(first.rolledOver?.from, s1);
    assert.equal(first.rolledOver?.reason, 'idle');
    assert.ok(first.compiled && !first.compiled.noop, 'rollover compiled the closed session');

    const name = one(db, '阿澄');
    assert.equal(name.status, 'confirmed');
    assert.equal(name.source_type, 'user_stated');
    const directive = one(db, '结论');
    assert.equal(directive.kind, 'directive');
    assert.equal(directive.status, 'confirmed');
    const coriander = one(db, '香菜');
    assert.equal(coriander.status, 'tentative', 'a one-off negative judgment stays tentative');
    const claim = one(db, '日历');
    assert.equal(claim.status, 'tentative', 'an assistant action claim without a tool record stays tentative');
    assert.equal(claim.source_type, 'assistant_inferred');
    const climbing = one(db, '攀岩');
    assert.equal(climbing.status, 'confirmed');
    assert.match(climbing.detail ?? '', /老周/);

    const s1row = db.prepare('SELECT compiled FROM sessions WHERE session_id = ?').get(s1) as { compiled: number };
    assert.equal(s1row.compiled, 1);
    assert.equal((db.prepare('SELECT count(*) n FROM staging WHERE compiled = 0').get() as { n: number }).n, 0);
  });

  test("new session's first injection: profile exists and the old directive is recalled", async () => {
    const { db, first } = await runFixture();
    assert.match(first.rendered, /先给结论/, 'directive from before the rollover is in the first injection');
    assert.match(first.rendered, /攀岩/);
    const snap = latestSnapshot(db);
    assert.ok(snap, 'a profile snapshot was written');
    assert.match(snap.content, /阿澄/);
    const next = sessionStart(db, { hostSessionId: 'pi-2' });
    assert.equal(next.profile, snap.content);
    assert.ok(next.profileItemIds.length > 0);
  });

  test('session 2: duplicate merges evidence, time update supersedes, exception becomes a child', async () => {
    const { db, client, T1 } = await runFixture();
    const before = one(db, '攀岩');
    const r = await compile(db, client, { now: T1 + H, config });
    assert.equal(r.merged, 1);
    assert.equal(r.superseded, 1);
    assert.equal(r.exceptions, 1);

    const climbing = getItem(db, before.item_id)!;
    assert.equal(climbing.evidence_count, before.evidence_count + 1, 'repeat adds one piece of evidence');
    assert.equal(byGist(db, '周六').filter((i) => i.parent_id === null && i.status !== 'superseded').length, 1, 'no duplicate item');

    const madrid = byGist(db, '马德里');
    assert.equal(madrid.length, 1);
    assert.equal(madrid[0]!.status, 'superseded');
    const bcn = one(db, '巴塞罗那');
    assert.equal(bcn.status, 'confirmed');
    assert.equal(bcn.supersedes_id, madrid[0]!.item_id);
    assert.ok(madrid[0]!.valid_to_ts !== null, 'old fact closed in world time');

    const gym = one(db, '健身房');
    assert.equal(gym.parent_id, climbing.item_id);
    assert.match(gym.condition ?? '', /下雨/);

    assert.equal(one(db, '香菜').status, 'tentative', 'still one piece of evidence');
    assert.match(latestSnapshot(db)!.content, /巴塞罗那/, 'profile rewritten after an important change');
  });

  test('compile is idempotent: a second run writes no rows', async () => {
    const { db, client, T1 } = await runFixture();
    await compile(db, client, { now: T1 + H, config });
    const counts = rowCounts(db);
    const mark = compiledThrough(db);
    const r = await compile(db, client, { now: T1 + 2 * H, config });
    assert.equal(r.noop, true);
    assert.deepEqual(rowCounts(db), counts);
    assert.equal(compiledThrough(db), mark);
  });

  test('forgetting one record of a multi-evidence item: rewrite leaves its text nowhere on disk', async () => {
    const { db, path, client, T1 } = await runFixture();
    await compile(db, client, { now: T1 + H, config });
    const coach = db.prepare("SELECT record_id FROM records WHERE content LIKE '%老周%'").get() as { record_id: string };
    const climbingId = one(db, '攀岩').item_id;
    forgetRecords(db, [coach.record_id]);
    const queued = (db.prepare('SELECT count(*) n FROM rewrite_queue WHERE item_id = ?').get(climbingId) as { n: number }).n;
    assert.equal(queued, 1);

    const r = await compile(db, client, { now: T1 + 2 * H, config });
    assert.equal(r.rewritten, 1);
    const climbing = getItem(db, climbingId)!;
    assert.equal(climbing.status, 'confirmed');
    assert.doesNotMatch(`${climbing.gist} ${climbing.detail ?? ''}`, /老周/);
    assert.equal((db.prepare('SELECT count(*) n FROM rewrite_queue').get() as { n: number }).n, 0);
    assert.equal(diskHits(path, '老周'), 0, 'forgotten text in DB/WAL/SHM, audit included');
  });
});

describe('M2-min-1 compile mechanics', () => {
  /** Answers extract with no candidates and counts calls. */
  function emptyClient() {
    const calls: ModelRequest[] = [];
    const client: ModelClient = {
      async complete(req) {
        calls.push(req);
        if (req.task === 'extract') return { candidates: [] };
        throw new Error(`unexpected ${req.task}`);
      },
    };
    return { client, calls };
  }

  test('watermark is clamped when the newest record is forgotten, so a reused rowid is still compiled', async () => {
    const { db, session } = freshStore();
    const { client, calls } = emptyClient();
    appendRecord(db, { session_id: session, role: 'user', source: 'user', content: '我在学西班牙语' });
    const last = appendRecord(db, { session_id: session, role: 'user', source: 'user', content: '我养了一只狗' });
    await compile(db, client);
    const mark = compiledThrough(db);
    forgetRecords(db, [last.record_id]);
    assert.ok(compiledThrough(db) < mark, 'watermark pulled down');
    const fresh = appendRecord(db, { session_id: session, role: 'user', source: 'user', content: '我下个月去里斯本' });
    const rowid = (db.prepare('SELECT rowid r FROM records WHERE record_id = ?').get(fresh.record_id) as { r: number }).r;
    assert.equal(rowid, mark, 'SQLite reused the rowid (the case the clamp exists for)');
    const r = await compile(db, client);
    assert.equal(r.records, 1);
    assert.match(calls.at(-1)!.user, /里斯本/);
  });

  test('a failing background compile: no unhandled rejection, audit row without text, watermark unmoved', async () => {
    const { db, session } = freshStore();
    const unhandled: unknown[] = [];
    const onUnhandled = (e: unknown) => unhandled.push(e);
    process.on('unhandledRejection', onUnhandled);
    try {
      const failing: ModelClient = {
        async complete() {
          throw Object.assign(new Error('boom 秘密内容'), { name: 'ModelHttpError', status: 503 });
        },
      };
      const r = await turn(db, { session_id: session, text: '我最喜欢的城市是里斯本' }, { compiler: failing, compileEveryTurns: 1 });
      assert.ok(r.background, 'background compile started');
      await r.background;
      await new Promise((res) => setImmediate(res));
      assert.deepEqual(unhandled, []);
      assert.equal(getFlag(db, WATERMARK), undefined);
      const rows = db.prepare("SELECT target, before, after FROM audit_log WHERE action = 'compile_error'").all() as { after: string }[];
      assert.equal(rows.length, 1);
      assert.doesNotMatch(JSON.stringify(rows), /里斯本|秘密|boom/);
      assert.match(rows[0]!.after, /ModelHttpError/);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  test('a failing rollover compile does not reach the host; the turn still injects', async () => {
    const { db } = freshStore();
    const sid = openSession(db, 'h', T0);
    const failing: ModelClient = { complete: async () => ({ nonsense: true }) };
    await turn(db, { session_id: sid, text: '你好，我叫小林', now: T0 + 60 }, { compiler: failing });
    const r = await turn(db, { session_id: sid, text: '今天天气不错', now: T0 + 10 * H }, { compiler: failing });
    assert.equal(r.rolledOver?.reason, 'idle');
    assert.equal(r.compiled, null);
    assert.ok(r.injection_id);
    assert.equal(getFlag(db, WATERMARK), undefined);
    const err = db.prepare("SELECT after FROM audit_log WHERE action = 'compile_error'").get() as { after: string };
    assert.match(err.after, /SchemaError/);
  });

  test('chit-chat only: no model call', async () => {
    const { db, session } = freshStore();
    const { client, calls } = emptyClient();
    appendRecord(db, { session_id: session, role: 'user', source: 'user', content: '好的' });
    appendRecord(db, { session_id: session, role: 'user', source: 'user', content: 'thanks!' });
    const r = await compile(db, client);
    assert.equal(r.records, 2);
    assert.equal(calls.length, 0);
    assert.ok(compiledThrough(db) > 0);
  });

  test('an assistant action claim backed by a successful tool record is confirmed', async () => {
    const { db, session } = freshStore();
    const u = appendRecord(db, { session_id: session, role: 'user', source: 'user', content: '帮我把日历同步一下' });
    const [tool, said] = postTurn(db, { session_id: session, toolEvents: [{ name: 'calendar_sync', output: 'synced 12 events' }], assistantText: '已经把你的日历同步好了。' });
    const client: ModelClient = {
      async complete(req) {
        if (req.task === 'profile') return { profile: '助手帮用户同步过日历。' };
        assert.equal(req.task, 'extract');
        assert.match(req.user, /tool\/calendar_sync: \(ok\)/);
        assert.doesNotMatch(req.user, /synced 12 events/, 'tool output stays in the raw log');
        return { candidates: [{ partition: 'relation', kind: 'event', gist: '助手为用户同步了日历', importance: 1, evidence: ['r3', 'r2'], source: 'assistant_inferred', assistant_action_claim: true }] };
      },
    };
    assert.ok(u && tool && said);
    await compile(db, client);
    assert.equal(one(db, '日历').status, 'confirmed');
  });
});

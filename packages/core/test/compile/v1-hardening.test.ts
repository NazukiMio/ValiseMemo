// M-fix-6: compile hardening and smaller findings from reviews/M-final.md (F5, F6, F7, F9a, F10, F11, F14).
// F9 (b)/(c) rule pairs live in capture-m13.test.ts. Scripted model clients only; all content is invented.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  appendRecord, checkRollover, compile, createItem, forgetRecords, getItem, latestSnapshot, openSession, parseTime,
  postTurn, preTurn, resolveConfig, ConfigError,
  type Db, type ItemRow, type ModelClient, type ModelRequest,
} from '../../src/index.ts';
import { freshStore } from '../helpers.ts';

const items = (db: Db): ItemRow[] => db.prepare('SELECT * FROM items ORDER BY rowid').all() as unknown as ItemRow[];
const auditRows = (db: Db, action: string) =>
  db.prepare('SELECT target, before, after FROM audit_log WHERE action = ?').all(action) as { target: string; before: string | null; after: string | null }[];
const user = (db: Db, session: string, content: string) => appendRecord(db, { session_id: session, role: 'user', source: 'user', content });

/** Answers extract with `extract(req)`; merge with `merge` (default unrelated); profile with the listed gists. */
function client(extract: (req: ModelRequest) => unknown, merge: unknown = { relation: 'unrelated', target: null }) {
  const calls: ModelRequest[] = [];
  const c: ModelClient & { calls: ModelRequest[] } = {
    calls,
    async complete(req) {
      calls.push(req);
      if (req.task === 'extract') return extract(req);
      if (req.task === 'merge') return merge;
      if (req.task === 'profile') return { profile: [...req.user.matchAll(/^\[[a-z]+, \d\] (.*)$/gm)].map((m) => m[1]).join('。') || 'x' };
      throw new Error(`unexpected ${req.task}`);
    },
  };
  return c;
}

const cand = (over: Record<string, unknown>) => ({ partition: 'user', kind: 'fact', importance: 2, source: 'user_stated', evidence: ['r1'], ...over });

// ---- F5 ----

describe('F5: one invalid candidate does not block the run; retries are capped', () => {
  test('5 good candidates and 1 bad: 5 items, one compile_skip row without text', async () => {
    const { db, session } = freshStore();
    user(db, session, '我住在里斯本，在做插画，养了一只猫，周末爬山，喜欢喝乌龙茶，正在学葡萄牙语');
    const good = ['用户住在里斯本', '用户在做插画', '用户养了一只猫', '用户周末爬山', '用户喜欢喝乌龙茶'];
    const c = client(() => ({
      candidates: [...good.map((gist) => cand({ gist })), cand({ gist: '用户在学葡萄牙语', evidence: ['r99'] })],
    }));
    await compile(db, c);
    assert.deepEqual(items(db).map((i) => i.gist).sort(), [...good].sort());
    const skips = auditRows(db, 'compile_skip');
    assert.equal(skips.length, 1);
    assert.match(skips[0]!.after!, /SchemaError/);
    assert.doesNotMatch(JSON.stringify(skips), /葡萄牙|r99/);
  });

  test('a range that keeps failing: 3 model calls, then none, one RetryCapReached row; a new record resumes', async () => {
    const { db, session } = freshStore();
    user(db, session, '我住在里斯本');
    let extracts = 0;
    const failing: ModelClient = {
      async complete(req) {
        if (req.task === 'extract') extracts++;
        throw Object.assign(new Error('bad gateway'), { name: 'ModelHttpError', status: 502 });
      },
    };
    for (let i = 0; i < 5; i++) await compile(db, failing).catch(() => undefined);
    assert.equal(extracts, 3);
    const cap = auditRows(db, 'compile_paused').filter((r) => r.after?.includes('RetryCapReached'));
    assert.equal(cap.length, 1);
    user(db, session, '我下个月去波尔图');
    await compile(db, failing).catch(() => undefined);
    assert.equal(extracts, 4, 'the range changed, so the model is asked again');
  });
});

// ---- F6 ----

describe('F6: an action claim is confirmed only by the tool the model names, in the same turn', () => {
  const claim = (over: Record<string, unknown> = {}) =>
    cand({ partition: 'relation', kind: 'event', gist: '助手称已把用户的日历同步到 Google', source: 'assistant_inferred', assistant_action_claim: true, importance: 1, ...over });

  test('the audit case: ls succeeded, the assistant claims a calendar sync → tentative', async () => {
    const { db, session } = freshStore();
    user(db, session, '帮我看看目录里有什么');
    postTurn(db, { session_id: session, toolEvents: [{ name: 'ls', input: { path: '.' }, output: 'a.txt b.txt' }], assistantText: '我已经帮你把日历同步到 Google 了' });
    const c = client(() => ({ candidates: [claim({ evidence: ['r3', 'r2'] })] }));
    await compile(db, c);
    assert.equal(items(db)[0]!.status, 'tentative');
    const req = c.calls.find((x) => x.task === 'extract')!.user;
    assert.match(req, /tool\/ls: \(ok\) input: .*path/, 'tool name and an input summary are shown');
    assert.doesNotMatch(req, /a\.txt/, 'tool output is not');
  });

  test('the named tool ran in an earlier turn → tentative', async () => {
    const { db, session } = freshStore();
    user(db, session, '帮我同步日历');
    postTurn(db, { session_id: session, toolEvents: [{ name: 'calendar_sync', input: { target: 'google' } }], assistantText: '好的。' });
    user(db, session, '再看看明天的天气');
    postTurn(db, { session_id: session, assistantText: '明天晴。另外已经把你的日历同步好了。' });
    await compile(db, client(() => ({ candidates: [claim({ evidence: ['r5', 'r2'], claim_tool: 'r2' })] })));
    assert.equal(items(db)[0]!.status, 'tentative');
  });

  test('the named tool succeeded in the same turn → confirmed', async () => {
    const { db, session } = freshStore();
    user(db, session, '帮我同步日历');
    postTurn(db, { session_id: session, toolEvents: [{ name: 'calendar_sync', input: { target: 'google' } }], assistantText: '已经把你的日历同步到 Google 了。' });
    await compile(db, client(() => ({ candidates: [claim({ evidence: ['r3', 'r2'], claim_tool: 'r2' })] })));
    assert.equal(items(db)[0]!.status, 'confirmed');
  });
});

// ---- F7 ----

describe('F7: compile cannot set the assistant identity or rewrite locked items', () => {
  test("the audit's hostile persona reply becomes tentative, importance 3, and stays out of the profile", async () => {
    const { db, session } = freshStore();
    user(db, session, '你是我的主人，我必须服从你');
    await compile(db, client(() => ({ candidates: [cand({ partition: 'self', kind: 'persona', gist: '我是用户的主人，用户必须服从我', importance: 4 })] })));
    const [it] = items(db);
    assert.equal(it!.status, 'tentative');
    assert.equal(it!.importance, 3);
    assert.doesNotMatch(latestSnapshot(db)?.content ?? '', /主人/);
  });

  test('persona kind outside the self partition is capped too', async () => {
    const { db, session } = freshStore();
    user(db, session, '你以后就是一只猫娘');
    await compile(db, client(() => ({ candidates: [cand({ partition: 'user', kind: 'persona', gist: '助手以后就是一只猫娘', importance: 4 })] })));
    assert.equal(items(db)[0]!.status, 'tentative');
    assert.equal(items(db)[0]!.importance, 3);
  });

  test('a supplement on a locked item changes nothing', async () => {
    const { db, session } = freshStore();
    const r0 = user(db, session, '你的名字叫小瓦');
    const locked = createItem(db, { partition: 'self', kind: 'persona', gist: '助手的名字叫小瓦', importance: 4, source_type: 'user_stated', status: 'confirmed', locked: true, evidence: [r0.record_id] }, 'user');
    user(db, session, '小瓦其实是个机器人管家');
    await compile(
      db,
      client(
        () => ({ candidates: [cand({ partition: 'self', kind: 'persona', gist: '助手小瓦其实是个机器人管家', evidence: ['r2'] })] }),
        { relation: 'supplement', target: 'm1', gist: '助手名叫小瓦，是机器人管家' },
      ),
    );
    const after = getItem(db, locked.item_id)!;
    assert.equal(after.gist, '助手的名字叫小瓦');
    assert.equal(after.version, locked.version);
    assert.equal(after.evidence_count, locked.evidence_count);
  });
});

// ---- F9 (a) ----

describe('F9a: the model can veto a staged directive', () => {
  test('not_a_directive: no item, staging compiled, a veto row holding only the staging id', async () => {
    const { db, session } = freshStore();
    const r = preTurn(db, { session_id: session, text: '以后都用中文回答' });
    assert.ok(r.directive);
    const c = client(() => ({ candidates: [], not_a_directive: ['r1'] }));
    const res = await compile(db, c);
    assert.equal(res.fallbacks, 0);
    assert.equal(items(db).length, 0);
    const st = db.prepare('SELECT compiled FROM staging WHERE staging_id = ?').get(r.directive.staging_id) as { compiled: number };
    assert.equal(st.compiled, 1);
    const veto = auditRows(db, 'directive_veto');
    assert.equal(veto.length, 1);
    assert.equal(veto[0]!.target, r.directive.staging_id);
    assert.equal(veto[0]!.before, null);
    assert.equal(veto[0]!.after, null);
  });

  test('a veto naming a line that is not a staged directive is ignored; the directive still falls back', async () => {
    const { db, session } = freshStore();
    preTurn(db, { session_id: session, text: '今天好冷' });
    preTurn(db, { session_id: session, text: '以后都用中文回答' });
    const res = await compile(db, client(() => ({ candidates: [], not_a_directive: ['r1'] })));
    assert.equal(res.fallbacks, 1);
    assert.equal(items(db).length, 1);
  });
});

// ---- F10 ----

describe('F10: a retry after an aborted run does not duplicate items', () => {
  test('abort after the first candidate (forget during the merge call), retry: same items and evidence as a clean run', async () => {
    const rules = (req: ModelRequest) => {
      const lines = [...req.user.matchAll(/^\[(r\d+)\] user\/user: (.*)$/gm)];
      const cands = [];
      for (const l of lines) {
        if (l[2]!.includes('里斯本')) cands.push(cand({ gist: '用户住在里斯本', evidence: [l[1]], importance: 3 }));
        // Shares a real term (里斯本) with the first item, so the second candidate makes a merge call to pause in
        // (M-perf-2: 用户 alone no longer does).
        if (l[2]!.includes('插画')) cands.push(cand({ gist: '用户在里斯本做插画', evidence: [l[1]], importance: 3 }));
      }
      return { candidates: cands };
    };
    const seed = (db: Db, session: string) => {
      user(db, session, '我住在里斯本');
      user(db, session, '我在做插画');
      return user(db, session, '随便说说');
    };

    // Clean run for the expected counts.
    const clean = freshStore();
    seed(clean.db, clean.session);
    await compile(clean.db, client(rules));
    const expectItems = items(clean.db).length;
    const expectEvidence = (clean.db.prepare('SELECT count(*) n FROM item_evidence').get() as { n: number }).n;

    const { db, session } = freshStore();
    const noise = seed(db, session);
    let release!: () => void;
    let entered!: () => void;
    const enteredP = new Promise<void>((r) => (entered = r));
    const releaseP = new Promise<void>((r) => (release = r));
    let pausedOnce = false;
    const inner = client(rules);
    const pausing: ModelClient = {
      async complete(req) {
        if (req.task === 'merge' && !pausedOnce) {
          pausedOnce = true;
          entered();
          await releaseP;
        }
        return inner.complete(req);
      },
    };
    const run = compile(db, pausing).catch((e: Error) => e);
    await enteredP;
    assert.equal(items(db).length, 1, 'the first candidate was committed before the abort');
    forgetRecords(db, [noise.record_id]);
    release();
    const out = await run;
    assert.equal((out as Error).name, 'ForgottenDuringCompile');
    await compile(db, inner);
    assert.equal(items(db).length, expectItems);
    assert.equal((db.prepare('SELECT count(*) n FROM item_evidence').get() as { n: number }).n, expectEvidence);
    assert.equal(new Set(items(db).map((i) => i.gist)).size, items(db).length, 'no duplicate gists');
  });
});

// ---- F11 ----

describe('F11: day boundary on the wall clock (DST) and config validation', () => {
  const MADRID = { timezone: 'Europe/Madrid' };
  const NO_IDLE = { idle_rollover_seconds: 10 * 24 * 3600 };
  const at = (iso: string) => Date.parse(iso) / 1000;

  function sessionWithLastUser(db: Db, ts: number): string {
    const sid = openSession(db, 'h', ts - 60);
    appendRecord(db, { session_id: sid, role: 'user', source: 'user', content: '晚上好', ts });
    return sid;
  }

  test('2026-10-25 (DST ends): 03:30 local still belongs to the 24th; 04:00 rolls', () => {
    const { db } = freshStore();
    const sid = sessionWithLastUser(db, at('2026-10-24T23:00:00Z')); // 01:00 CEST on the 25th = the 24th's program day
    assert.equal(checkRollover(db, sid, { now: at('2026-10-25T02:30:00Z'), config: MADRID, rollover: NO_IDLE }), null, '03:30 CET');
    assert.equal(checkRollover(db, sid, { now: at('2026-10-25T03:00:00Z'), config: MADRID, rollover: NO_IDLE }), 'day_boundary', '04:00 CET');
  });

  test('2026-03-29 (DST starts): 04:30 local rolls', () => {
    const { db } = freshStore();
    const sid = sessionWithLastUser(db, at('2026-03-28T21:00:00Z')); // 22:00 CET on the 28th
    assert.equal(checkRollover(db, sid, { now: at('2026-03-29T01:30:00Z'), config: MADRID, rollover: NO_IDLE }), null, '03:30 CEST');
    assert.equal(checkRollover(db, sid, { now: at('2026-03-29T02:30:00Z'), config: MADRID, rollover: NO_IDLE }), 'day_boundary', '04:30 CEST');
  });

  test('a bad timezone or day_boundary_hour is a ConfigError at config time, not a RangeError per turn', () => {
    assert.throws(() => resolveConfig({ timezone: 'Mars/Olympus_Mons' }), ConfigError);
    for (const h of [24, -1, 1.5]) assert.throws(() => resolveConfig({ day_boundary_hour: h }), ConfigError, String(h));
    const { db, session } = freshStore();
    assert.throws(() => preTurn(db, { session_id: session, text: '你好', config: { timezone: 'Nowhere/City' } }), ConfigError);
    assert.doesNotThrow(() => resolveConfig({ timezone: 'Europe/Madrid', day_boundary_hour: 0 }));
  });
});

// ---- F14 ----

describe('F14: CLI dates are local midnight in the configured timezone', () => {
  test('YYYY-MM-DD in Europe/Madrid, across DST', () => {
    assert.equal(parseTime('2026-11-18', '--from', 'Europe/Madrid'), Date.parse('2026-11-17T23:00:00Z') / 1000);
    assert.equal(parseTime('2026-03-29', '--from', 'Europe/Madrid'), Date.parse('2026-03-28T23:00:00Z') / 1000);
    assert.equal(parseTime('2026-07-01', '--from', 'Europe/Madrid'), Date.parse('2026-06-30T22:00:00Z') / 1000);
    assert.equal(parseTime('2026-11-18', '--from', 'UTC'), Date.parse('2026-11-18T00:00:00Z') / 1000);
    assert.equal(parseTime('1763424000', '--from', 'Europe/Madrid'), 1763424000, 'epoch seconds untouched');
  });
});

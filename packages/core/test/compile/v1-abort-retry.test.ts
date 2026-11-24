// M-fix-7: findings from reviews/M-final-2.md (N1, N2, N3, N4, N7, N10, N11). Scripted clients; invented content.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  appendRecord, compile, compiledThrough, createItem, evidenceOf, expireRecords, forgetGeneration, forgetRecords, openSession,
  parseTime, postTurn, preTurn, prefixRule, sessionStart, turn, estimateTokens,
  type Db, type ItemRow, type ModelClient, type ModelRequest,
} from '../../src/index.ts';
import { freshStore } from '../helpers.ts';

const DAY = 86_400;
const T0 = Date.UTC(2026, 2, 2, 10) / 1000;
const config = { timezone: 'UTC' };
const items = (db: Db): ItemRow[] => db.prepare('SELECT * FROM items ORDER BY rowid').all() as unknown as ItemRow[];
const user = (db: Db, session: string, content: string, ts?: number) =>
  appendRecord(db, { session_id: session, role: 'user', source: 'user', content, ...(ts !== undefined && { ts }) });
const auditAfter = (db: Db, action: string) =>
  (db.prepare('SELECT after FROM audit_log WHERE action = ?').all(action) as { after: string | null }[]).map((r) => r.after ?? '');

/** extract: one fact per user line (gist = '用户说：' + text); merge unrelated; profile: listed gists. */
function echo(opts: { gistPrefix?: string; refuse?: RegExp } = {}) {
  const calls: ModelRequest[] = [];
  const c: ModelClient & { calls: ModelRequest[] } = {
    calls,
    async complete(req) {
      calls.push(req);
      if (req.task === 'extract') {
        if (opts.refuse?.test(req.user)) return "I'm sorry, I can't help with that.";
        const lines = [...req.user.matchAll(/^\[(r\d+)\] user\/user: (.*)$/gm)];
        return {
          candidates: lines.map((l) => ({ partition: 'user', kind: 'fact', gist: `${opts.gistPrefix ?? '用户说：'}${l[2]}`, importance: 2, evidence: [l[1]], source: 'user_stated' })),
        };
      }
      if (req.task === 'merge') return { relation: 'unrelated', target: null };
      if (req.task === 'profile') return { profile: 'x' };
      throw new Error(`unexpected ${req.task}`);
    },
  };
  return c;
}

/** Calls `during()` while the first call of `task` is in flight, `times` times over separate calls. */
function interleave(inner: ModelClient, task: string, during: () => void, times = 1): ModelClient {
  let n = 0;
  return {
    async complete(req) {
      if (req.task === task && n < times) {
        n++;
        await new Promise((r) => setImmediate(r));
        during();
      }
      return inner.complete(req);
    },
  };
}

// ---- N3 ----

describe('N3: only a forget that touches what the run read aborts it', () => {
  test('a no-op expireRecords does not bump the generation', () => {
    const { db, session } = freshStore();
    user(db, session, '我住在里斯本', T0);
    const g = forgetGeneration(db);
    expireRecords(db, T0 - 10); // deletes nothing
    assert.equal(forgetGeneration(db), g);
  });

  test('an unrelated forget during extract does not abort; the run finishes', async () => {
    const { db, session } = freshStore();
    const other = openSession(db, 'other');
    const unrelated = user(db, other, '这条和本次编译无关');
    await compile(db, { complete: async (req) => (req.task === 'extract' ? { candidates: [] } : { profile: 'x' }) });
    user(db, session, '我住在里斯本');
    await compile(db, interleave(echo(), 'extract', () => forgetRecords(db, [unrelated.record_id])));
    assert.ok(items(db).some((i) => i.gist.includes('里斯本')));
  });

  test('five unrelated forgets during one run: it still finishes', async () => {
    const { db, session } = freshStore();
    const other = openSession(db, 'other');
    const victims = ['一', '二', '三', '四', '五'].map((n) => user(db, other, `无关的第${n}条`));
    // Compiled without items: forgetting them later touches nothing this run reads or shows the model.
    await compile(db, { complete: async (req) => (req.task === 'extract' ? { candidates: [] } : { profile: 'x' }) });
    // Every line mentions 咖啡, so each later candidate makes a merge call (M-perf-2: 用户 alone no longer does).
    for (const t of ['我住在里斯本，楼下有咖啡馆', '我在做插画，边画边喝咖啡', '我养了一只狗，名字叫咖啡', '我周末爬山，带一壶咖啡', '我喜欢乌龙茶，不太喝咖啡', '我在学葡萄牙语，在咖啡馆上课']) user(db, session, t);
    let k = 0;
    const res = await compile(db, interleave(echo(), 'merge', () => forgetRecords(db, [victims[k++]!.record_id]), 5));
    assert.equal(res.noop, false);
    assert.ok(items(db).some((i) => i.gist.includes('插画')));
    assert.equal(k, 5, 'five forgets happened during the run');
    assert.equal(items(db).length, 6);
  });

  test('a forget that deletes an item the run showed the merge model aborts', async () => {
    const { db, session } = freshStore();
    const old = user(db, session, '我住在波尔图');
    await compile(db, echo());
    user(db, session, '我住在里斯本');
    const out = await compile(db, interleave(echo(), 'merge', () => forgetRecords(db, [old.record_id]))).catch((e: Error) => e);
    assert.equal((out as Error).name, 'ForgottenDuringCompile');
  });

  test('a forget that hits a record the run read still aborts', async () => {
    const { db, session } = freshStore();
    const r = user(db, session, '我住在里斯本');
    const out = await compile(db, interleave(echo(), 'extract', () => forgetRecords(db, [r.record_id]))).catch((e: Error) => e);
    assert.equal((out as Error).name, 'ForgottenDuringCompile');
  });

  test('intersecting aborts are capped: at 5 on the same range, one AbortCapReached row and no model calls until a new record', async () => {
    const { db, session } = freshStore();
    for (let i = 0; i < 6; i++) user(db, session, `我第${i}次说`);
    let extracts = 0;
    const counting = echo();
    const inner: ModelClient = { complete: (req) => { if (req.task === 'extract') extracts++; return counting.complete(req); } };
    for (let i = 0; i < 7; i++) {
      // each run, a record of the run's own range is forgotten mid-call
      const victim = db.prepare('SELECT record_id FROM records ORDER BY rowid DESC LIMIT 1').get() as { record_id: string } | undefined;
      await compile(db, interleave(inner, 'extract', () => victim && forgetRecords(db, [victim.record_id]))).catch(() => undefined);
    }
    assert.equal(extracts, 5);
    assert.equal(auditAfter(db, 'compile_paused').filter((a) => a.includes('AbortCapReached')).length, 1);
    user(db, session, '新的一条');
    await compile(db, inner).catch(() => undefined);
    assert.equal(extracts, 6);
  });
});

// ---- N7 ----

describe('N7: a record the model always refuses is skipped; later messages are compiled', () => {
  test('refused oldest turn, then 8 user messages: items appear, the skipped ids are audited, model calls bounded', async () => {
    const { db, session } = freshStore();
    const bad = user(db, session, '这是一条会被拒绝的内容BADX');
    postTurn(db, { session_id: session, assistantText: '嗯。' });
    const c = echo({ refuse: /BADX/ });
    for (let i = 0; i < 8; i++) {
      user(db, session, `第${i}件事：我喜欢编号${i}`);
      await compile(db, c).catch(() => undefined);
    }
    assert.ok(items(db).some((i) => i.gist.includes('编号7')), 'later messages compiled');
    assert.ok(!items(db).some((i) => i.gist.includes('BADX')));
    const skipped = auditAfter(db, 'compile_skip_records');
    assert.equal(skipped.length, 1);
    assert.match(skipped[0]!, new RegExp(bad.record_id));
    assert.doesNotMatch(skipped[0]!, /BADX/, 'ids only');
    assert.ok(c.calls.filter((r) => r.task === 'extract').length <= 9);
  });

  test('a transport error never skips records', async () => {
    const { db, session } = freshStore();
    user(db, session, '我住在里斯本');
    const down: ModelClient = { complete: async () => { throw Object.assign(new Error('down'), { name: 'ModelHttpError', status: 503 }); } };
    for (let i = 0; i < 6; i++) await compile(db, down).catch(() => undefined);
    assert.equal(auditAfter(db, 'compile_skip_records').length, 0);
    assert.equal(compiledThrough(db), 0);
  });
});

// ---- N1 / N2 ----

describe('N1/N2: standing items have a budget, a scope and count only user turns', () => {
  function seedDirectives(db: Db, n: number, session: string) {
    for (let i = 0; i < n; i++) {
      const r = user(db, session, `以后第${i}条规矩是回答时附带编号${i}并且保持简短清楚`);
      createItem(db, { partition: 'user', kind: 'directive', gist: `回答时附带编号${i}并且保持简短清楚，不要绕弯子`, importance: 3, source_type: 'user_stated', status: 'confirmed', evidence: [r.record_id] }, 'user');
    }
  }

  test('40 standing directives: the block stays within the standing budget and count', () => {
    const { db, session } = freshStore();
    seedDirectives(db, 40, session);
    const s = sessionStart(db, { hostSessionId: 'h2' });
    const r = preTurn(db, { session_id: s.session_id, text: '早上好', config: { ...config, retrieval_budget_tokens: 200 } });
    const shown = (r.rendered.match(/编号\d+/g) ?? []).length;
    assert.ok(shown > 0 && shown <= 8, `shown ${shown}`);
    assert.ok(estimateTokens(r.rendered) <= 200 + 400 + 50, `tokens ${estimateTokens(r.rendered)}`);
  });

  test('a standing item scoped to a project does not show in an unrelated session', () => {
    const { db, session } = freshStore();
    const rec = user(db, session, '在秘密项目里回答一律用代号');
    createItem(db, { partition: 'user', kind: 'directive', gist: '在秘密项目里回答一律用代号', importance: 3, source_type: 'user_stated', status: 'confirmed', scope: 'project:secret', evidence: [rec.record_id] }, 'user');
    const s = sessionStart(db, { hostSessionId: 'h2' });
    const r = preTurn(db, { session_id: s.session_id, text: '早上好', config });
    assert.doesNotMatch(r.rendered, /代号/);
  });

  test('host-text turns do not use up the first-K standing slots', () => {
    const { db, session } = freshStore();
    const rec = user(db, session, '以后回答先给结论');
    createItem(db, { partition: 'user', kind: 'directive', gist: '回答用户时先给结论', importance: 3, source_type: 'user_stated', status: 'confirmed', evidence: [rec.record_id] }, 'user');
    const s = sessionStart(db, { hostSessionId: 'h2' });
    const cron = [prefixRule('cron', '[cron]')];
    for (let i = 0; i < 5; i++) preTurn(db, { session_id: s.session_id, text: `[cron] 每日检查 ${i}`, config, hostRules: cron });
    const r = preTurn(db, { session_id: s.session_id, text: '早上好', config, hostRules: cron });
    assert.match(r.rendered, /先给结论/);
  });
});

// ---- N4 ----

describe('N4: turn() compiles sessions the sync sessionStart closed', () => {
  test('day 2 sync sessionStart, then turn with a compiler: yesterday is compiled', async () => {
    const { db } = freshStore();
    const a = sessionStart(db, { hostSessionId: 'a', now: T0 });
    user(db, a.session_id, '我住在里斯本', T0 + 60);
    const b = sessionStart(db, { hostSessionId: 'b', now: T0 + DAY });
    const r = await turn(db, { session_id: b.session_id, text: '推荐个零食', now: T0 + DAY + 60, config, handles: b.handles }, { compiler: echo() });
    assert.ok(items(db).some((i) => i.gist.includes('里斯本')));
    assert.ok(r.compiled, 'the compile result is reported');
  });
});

// ---- N10 ----

describe('N10: a retry with a reworded gist does not duplicate; two facts from one line both stay', () => {
  async function abortedThenRetry(first: ModelClient, retry: ModelClient, lines: string[]) {
    const { db, session } = freshStore();
    for (const l of lines) user(db, session, l);
    const noise = user(db, session, '随便说说');
    // Abort after the first candidate: a forget of a record the run read, during the first merge call.
    await compile(db, interleave(first, 'merge', () => forgetRecords(db, [noise.record_id]))).catch(() => undefined);
    const afterAbort = items(db).length;
    await compile(db, retry);
    return { db, afterAbort };
  }

  test("the audit's case: 用户：我喜欢蓝色 then 该用户：我喜欢蓝色", async () => {
    const { db, afterAbort } = await abortedThenRetry(echo({ gistPrefix: '用户：' }), echo({ gistPrefix: '该用户：' }), ['我喜欢蓝色', '我喜欢养狗']);
    assert.equal(afterAbort, 1);
    const gists = items(db).map((i) => i.gist);
    assert.equal(gists.filter((g) => g.includes('蓝色')).length, 1, JSON.stringify(gists));
    assert.equal(gists.filter((g) => g.includes('狗')).length, 1);
  });

  test('one line, two facts of the same kind: both survive an abort and retry', async () => {
    const two: ModelClient = {
      async complete(req) {
        if (req.task === 'extract') {
          return {
            candidates: [
              // Both share 马德里, so the second makes the merge call the abort happens in (M-perf-2).
              { partition: 'user', kind: 'fact', gist: '用户叫阿澄，住在马德里', importance: 3, evidence: ['r1'], source: 'user_stated' },
              { partition: 'user', kind: 'fact', gist: '用户在马德里做UI设计', importance: 3, evidence: ['r1'], source: 'user_stated' },
            ],
          };
        }
        if (req.task === 'merge') return { relation: 'unrelated', target: null };
        return { profile: 'x' };
      },
    };
    const { db, afterAbort } = await abortedThenRetry(two, two, ['我叫阿澄，在马德里做UI设计。']);
    assert.equal(afterAbort, 1);
    assert.deepEqual(items(db).map((i) => i.gist).sort(), ['用户叫阿澄，住在马德里', '用户在马德里做UI设计'].sort());
  });
});

test('a supplement preserves a boundary from the same record and is idempotent on retry', async () => {
  const { db, session } = freshStore();
  const origin = user(db, session, '我喜欢焙香乌龙茶，别发乌龙茶团购链接给我。我家里还有一罐乌龙茶。');
  const noise = user(db, session, '随便说说');
  const gist = '用户喜欢焙香乌龙茶，不接收乌龙茶团购链接';
  const detail = '用户只是不想收到乌龙茶团购链接';
  let itemId: string | undefined;
  let supplementCalls = 0;
  const client: ModelClient = {
    async complete(req) {
      if (req.task === 'extract') {
        const base = { partition: 'user', importance: 3, evidence: ['r1'], source: 'user_stated' };
        return {
          candidates: [
            { ...base, kind: 'preference', gist: '用户喜欢焙香乌龙茶', aliases: ['焙火乌龙', '茶叶', '焙香茶', '乌龙', '晚间茶'] },
            { ...base, kind: 'boundary', gist: '用户不想收到乌龙茶团购链接', aliases: ['团购', '团购群', '团购链接', '拼单', '促销'] },
            { ...base, kind: 'fact', gist: '用户家里还有一罐乌龙茶' },
          ],
        };
      }
      if (req.task === 'merge') {
        if (req.user.includes('[boundary]')) {
          itemId ??= items(db)[0]!.item_id;
          supplementCalls++;
          return { relation: 'supplement', target: 'm1', gist, detail };
        }
        return { relation: 'unrelated', target: null };
      }
      return { profile: 'x' };
    },
  };
  let merges = 0;
  await assert.rejects(
    compile(db, interleave(client, 'merge', () => {
      if (++merges === 2) forgetRecords(db, [noise.record_id]);
    }, 2)),
    { name: 'ForgottenDuringCompile' },
  );
  assert.equal(compiledThrough(db), 0);
  assert.equal(items(db).length, 1);
  const supplemented = items(db)[0]!;
  assert.equal(supplemented.item_id, itemId);
  assert.equal(supplemented.gist, gist);
  assert.equal(supplemented.detail, detail);
  assert.deepEqual(JSON.parse(supplemented.aliases), ['焙火乌龙', '茶叶', '焙香茶', '乌龙', '晚间茶', '团购', '团购群', '团购链接']);
  const evidence = evidenceOf(db, supplemented.item_id);
  assert.deepEqual(evidence.map((link) => ({ ...link })), [{ record_id: origin.record_id, relation: 'origin' }]);
  assert.equal(supplemented.evidence_count, 1);

  const retry = await compile(db, client);
  assert.equal(supplementCalls, 2);
  assert.equal(retry.alreadyApplied, 2);
  assert.equal(retry.supplemented, 0);
  assert.equal(retry.created, 1);
  assert.deepEqual(items(db)[0], supplemented);
  assert.deepEqual(evidenceOf(db, supplemented.item_id), evidence);
});

// ---- N11 ----

describe('N11: CLI time edges', () => {
  test('a date without a local midnight gives the first valid instant of that day', () => {
    // America/Santiago: 2026-09-06 00:00 does not exist (clocks jump to 01:00, UTC-3).
    assert.equal(parseTime('2026-09-06', '--from', 'America/Santiago'), Date.parse('2026-09-06T04:00:00Z') / 1000);
    assert.equal(parseTime('2026-09-07', '--from', 'America/Santiago'), Date.parse('2026-09-07T03:00:00Z') / 1000);
  });

  // Tokyo, not the machine's zone, so the test cannot pass through system-local parsing by accident.
  test('a date-time without an offset is local in the configured zone; an explicit offset stays absolute', () => {
    assert.equal(parseTime('2026-11-18T10:00', '--from', 'Asia/Tokyo'), Date.parse('2026-11-18T01:00:00Z') / 1000);
    assert.equal(parseTime('2026-11-18 10:00:30', '--from', 'Asia/Tokyo'), Date.parse('2026-11-18T01:00:30Z') / 1000);
    assert.equal(parseTime('2026-11-18T10:00Z', '--from', 'Asia/Tokyo'), Date.parse('2026-11-18T10:00:00Z') / 1000);
    assert.equal(parseTime('2026-11-18T10:00+02:00', '--from', 'Asia/Tokyo'), Date.parse('2026-11-18T08:00:00Z') / 1000);
  });
});

// M-pi-2: a real-model compile failure must be diagnosable (fixed reason codes, never provider text), every
// compile model call is counted (one compile_call audit row), timeouts are patient, and the transport cap
// writes a compile_paused marker instead of an extra compile_error row. Fake registry; invented content.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import {
  appendRecord, compile, endSession, recordCompileError, startSession, turn, runCli, HOST_ERROR_REASONS,
  type Db, type ModelClient, type ModelRequest,
} from '../src/index.ts';
import {
  PiModelClient, HostModelError, DEFAULT_COMPILE_TIMEOUT_MS, DEFAULT_SHUTDOWN_COMPILE_MS,
  type PiAssistantMessage, type PiModelContext,
} from '../../../adapters/pi/model.ts';
import { freshStore } from './helpers.ts';

const req = (tier: 'cheap' | 'main' = 'cheap'): ModelRequest => ({ task: 'extract', tier, system: 'SYS', user: 'USER' });
const user = (db: Db, s: string, content: string, now?: number) => appendRecord(db, { session_id: s, role: 'user', source: 'user', content, ...(now && { ts: now }) });

function ctxOf(answer: (signal?: AbortSignal) => Promise<PiAssistantMessage>, opts: { model?: unknown } = {}): PiModelContext {
  return {
    model: 'model' in opts ? opts.model : { id: 'active' },
    modelRegistry: { find: () => undefined, complete: async (_m, _c, o) => answer(o?.signal) },
  };
}
const msg = (text: string, stopReason = 'stop', extra: Partial<PiAssistantMessage> = {}): PiAssistantMessage => ({ content: [{ type: 'text', text }], stopReason, ...extra });
const reasonOf = async (p: Promise<unknown>) => ((await p.then(() => undefined, (e) => e)) as HostModelError | undefined)?.reason;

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
const rows = (db: Db, action: string) =>
  (db.prepare('SELECT after FROM audit_log WHERE action = ? ORDER BY rowid').all(action) as { after: string }[]).map((r) => JSON.parse(r.after) as Record<string, unknown>);

describe('M-pi-2 reason codes (fixed vocabulary)', () => {
  test('every bridge failure path carries its reason code', async () => {
    const hang = (s?: AbortSignal) => new Promise<PiAssistantMessage>((_, rej) => s?.addEventListener('abort', () => rej(new Error('x'))));
    assert.equal(await reasonOf(new PiModelClient(() => undefined).complete(req())), 'no_context');
    assert.equal(await reasonOf(new PiModelClient(() => ctxOf(async () => msg('{}'), { model: undefined })).complete(req())), 'no_model');
    assert.equal(await reasonOf(new PiModelClient(() => ctxOf(async () => msg('{}')), { cheapModel: 'xai/none' }).complete(req())), 'cheap_model_missing');
    assert.equal(await reasonOf(new PiModelClient(() => ctxOf(hang), { timeoutMs: 20 }).complete(req())), 'timeout');
    const c = new PiModelClient(() => ctxOf(hang));
    const p = c.complete(req());
    c.close();
    assert.equal(await reasonOf(p), 'aborted_by_shutdown');
    assert.equal(await reasonOf(c.complete(req())), 'aborted_by_shutdown');
    assert.equal(await reasonOf(new PiModelClient(() => ctxOf(async () => ({ content: [], stopReason: 'error', errorMessage: 'x' }))).complete(req())), 'stop_reason_error');
    assert.equal(await reasonOf(new PiModelClient(() => ctxOf(async () => ({ content: [], stopReason: 'aborted' }))).complete(req())), 'stop_reason_aborted');
    assert.equal(await reasonOf(new PiModelClient(() => ctxOf(async () => msg('{"cand', 'length'))).complete(req())), 'stop_reason_length');
    assert.equal(await reasonOf(new PiModelClient(() => ctxOf(async () => { throw new Error('socket hang up'); })).complete(req())), 'thrown');
    for (const r of ['no_context', 'no_model', 'cheap_model_missing', 'timeout', 'aborted_by_shutdown', 'stop_reason_error', 'stop_reason_aborted', 'stop_reason_length', 'thrown']) {
      assert.ok(HOST_ERROR_REASONS.includes(r as never), r);
    }
  });

  test('the compile_error row stores the reason; an unknown reason is stored as other', async () => {
    const { db, session } = freshStore();
    user(db, session, '我住在里斯本');
    // As the hooks' safeCompile does.
    const safe = (c: ModelClient) => compile(db, c).catch((e) => recordCompileError(db, e));
    await safe(new PiModelClient(() => ctxOf(async () => ({ content: [], stopReason: 'error' }))));
    const odd: ModelClient = { complete: async () => { throw Object.assign(new Error('x'), { name: 'HostModelError', reason: 'provider said: 用户住在里斯本' }); } };
    await safe(odd);
    const errs = rows(db, 'compile_error');
    assert.deepEqual(errs.map((e) => e.reason), ['stop_reason_error', 'other']);
    assert.ok(!JSON.stringify(errs).includes('里斯本'));
  });

  test('a provider error message holding a secret never reaches the DB, WAL or SHM', async () => {
    const { db, session, path } = freshStore();
    user(db, session, '我在学吉他');
    const SECRET = 'zq-secret-7731';
    const c = new PiModelClient(() => ctxOf(async () => ({ content: [], stopReason: 'error', errorMessage: `429 quota for prompt containing ${SECRET}` })));
    for (let i = 0; i < 3; i++) await compile(db, c).catch((e) => recordCompileError(db, e));
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    assert.equal(diskHits(path, SECRET), 0);
    assert.equal(diskHits(path, 'quota'), 0);
  });
});

/** Scripted compile model: one fact per user line. */
function scripted(over: Partial<Record<ModelRequest['task'], () => unknown>> = {}): ModelClient & { calls: ModelRequest[] } {
  const calls: ModelRequest[] = [];
  return {
    calls,
    async complete(r) {
      calls.push(r);
      const f = over[r.task];
      if (f) return f();
      if (r.task === 'extract') {
        const lines = [...r.user.matchAll(/^\[(r\d+)\] user\/user: (.*)$/gm)];
        return { candidates: lines.map((m) => ({ partition: 'user', kind: 'fact', gist: `用户说${m[2]}`, importance: 2, evidence: [m[1]], source: 'user_stated' })) };
      }
      if (r.task === 'profile') return { profile: 'p' };
      return { relation: 'unrelated', target: null };
    },
  };
}

describe('M-pi-2 call log: one compile_call row per model call', () => {
  test('a successful compile writes one row per call with task, tier, ms and outcome ok; no content', async () => {
    const { db, session } = freshStore();
    user(db, session, '我住在里斯本');
    user(db, session, '我喜欢绿茶');
    const c = scripted();
    await compile(db, c);
    const calls = rows(db, 'compile_call');
    assert.equal(calls.length, c.calls.length);
    assert.deepEqual(calls.map((x) => [x.task, x.tier, x.outcome]), c.calls.map((r) => [r.task, r.tier, 'ok']));
    assert.ok(calls.every((x) => typeof x.ms === 'number' && (x.ms as number) >= 0));
    assert.ok(!JSON.stringify(calls).includes('里斯本'));
  });

  test('outcomes: bad_json, schema, a reason code, http_<status>, other', async () => {
    const outcome = async (client: ModelClient) => {
      const { db, session } = freshStore();
      user(db, session, '我住在里斯本');
      await compile(db, client).catch(() => undefined);
      return rows(db, 'compile_call').map((x) => x.outcome);
    };
    assert.deepEqual(await outcome(new PiModelClient(() => ctxOf(async () => msg('Sure, here you go.')))), ['bad_json']);
    assert.deepEqual(await outcome(scripted({ extract: () => ({ nonsense: true }) })), ['schema']);
    assert.deepEqual(await outcome(new PiModelClient(() => ctxOf(async () => ({ content: [], stopReason: 'error' })))), ['stop_reason_error']);
    assert.deepEqual(await outcome({ complete: async () => { throw Object.assign(new Error('x'), { name: 'ModelHttpError', status: 502 }); } }), ['http_502']);
    assert.deepEqual(await outcome({ complete: async () => { throw new TypeError('boom 里斯本'); } }), ['other']);
  });

  test('token counts from Pi usage are logged as numbers only', async () => {
    const { db, session } = freshStore();
    user(db, session, '我住在里斯本');
    const usage = { input: 812, output: 95, reasoning: 40, cacheRead: 0, cacheWrite: 0, totalTokens: 907, cost: {} };
    const c = new PiModelClient(() => ctxOf(async () => msg('{"candidates":[]}', 'stop', { usage } as never)));
    await compile(db, c);
    const [row] = rows(db, 'compile_call');
    assert.deepEqual([row!.tokens_in, row!.tokens_out, row!.tokens_reasoning], [812, 95, 40]);
  });

  test('rewrite calls from the drain are logged too', async () => {
    const { db, session } = freshStore();
    user(db, session, '我住在里斯本');
    await compile(db, scripted());
    db.prepare("INSERT INTO rewrite_queue (item_id, reason, queued_ts) SELECT item_id, 'forget', 0 FROM items").run();
    await compile(db, scripted({ rewrite: () => ({ gist: '用户住在欧洲', detail: null }) }));
    assert.ok(rows(db, 'compile_call').some((x) => x.task === 'rewrite' && x.outcome === 'ok'));
  });

  test('valise inspect compile-calls lists the rows and totals, without content', async () => {
    const { db, session, path } = freshStore();
    user(db, session, '我住在里斯本');
    await compile(db, scripted());
    await compile(db, { complete: async () => { throw Object.assign(new Error('x'), { name: 'ModelHttpError', status: 503 }); } }).catch(() => undefined);
    user(db, session, '我喜欢绿茶');
    await compile(db, { complete: async () => { throw Object.assign(new Error('x'), { name: 'ModelHttpError', status: 503 }); } }).catch(() => undefined);
    const n = rows(db, 'compile_call').length;
    db.close();
    let out = '';
    const code = await runCli(['--db', path, 'inspect', 'compile-calls'], { out: (t) => void (out += t), err: (t) => void (out += t), confirm: async () => false, env: {} });
    assert.equal(code, 0);
    assert.match(out, new RegExp(`total calls: ${n}`));
    assert.match(out, /extract\s+cheap\s+\d+ ms\s+ok/);
    assert.match(out, /http_503/);
    assert.match(out, /by outcome: .*ok \d+/);
    assert.ok(!out.includes('里斯本'), out);
  });
});

describe('M-pi-2 patience: defaults', () => {
  test('180 s per call, 240 s at shutdown; the client uses the per-call default', () => {
    assert.equal(DEFAULT_COMPILE_TIMEOUT_MS, 180_000);
    assert.equal(DEFAULT_SHUTDOWN_COMPILE_MS, 240_000);
    assert.ok(DEFAULT_SHUTDOWN_COMPILE_MS > DEFAULT_COMPILE_TIMEOUT_MS, 'one slow call fits in the shutdown budget');
    assert.equal(new PiModelClient(() => undefined).timeoutMs, DEFAULT_COMPILE_TIMEOUT_MS);
  });
});

describe('M-pi-2 retry cap: the smoke-run sequence', () => {
  test('shutdown fail, start fail, turn fail → 3 compile_error rows (= failed calls), 1 compile_paused; the next user turn compiles', async () => {
    const { db } = freshStore();
    const T0 = 1_800_000_000;
    let down = true;
    const good = scripted();
    const client: ModelClient = {
      complete: async (r) => {
        if (down) throw new HostModelError('timeout');
        return good.complete(r);
      },
    };
    const s1 = await startSession(db, { now: T0 }, { compiler: client });
    const t1 = await turn(db, { session_id: s1.session_id, text: '我住在里斯本', now: T0 + 10 }, { compiler: client });
    await endSession(db, { now: T0 + 20 }, { compiler: client }); // fail 1 (shutdown)
    const s2 = await startSession(db, { now: T0 + 60 }, { compiler: client }); // fail 2 (start catch-up)
    // fail 3: turn()'s catch-up before the user record is written (same tick), as in the smoke run.
    await compile(db, client).catch((e) => recordCompileError(db, e));
    assert.equal(rows(db, 'compile_error').length, 3);
    assert.deepEqual(rows(db, 'compile_error').map((e) => e.reason), ['timeout', 'timeout', 'timeout']);
    assert.equal(rows(db, 'compile_paused').length, 1);
    assert.equal(rows(db, 'compile_paused')[0]!.error, 'RetryCapReached');
    assert.equal(rows(db, 'compile_call').length, 3, 'one call row per failed call');
    assert.equal((db.prepare("SELECT count(*) n FROM audit_log WHERE action = 'compile_skip_records'").get() as { n: number }).n, 0, 'nothing skipped');
    // Paused: at the same tick no model is asked, even once the model is back.
    down = false;
    const capped = await compile(db, client);
    assert.equal(capped.capped, true);
    assert.equal(good.calls.length, 0);
    // The next user message moves the tick: compile runs and covers everything so far.
    const t2 = await turn(db, { session_id: s2.session_id, text: '我喜欢绿茶', now: T0 + 70, handles: s2.handles }, { compiler: client, compileEveryTurns: 1 });
    await t2.background;
    assert.ok(good.calls.length > 0);
    assert.equal((db.prepare('SELECT count(*) n FROM items').get() as { n: number }).n, 2);
    void t1;
  });
});

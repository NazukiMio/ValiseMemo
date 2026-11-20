// M-pi-1: compile through Pi's model registry (fake registry here; real Pi in eval/harnesses/pi/e2e), turn() handing the
// new frozen profile to the adapter after a rollover, and endSession() for host shutdown. Invented content.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  appendRecord, compile, endSession, saveSnapshot, startSession, turn, ModelHttpError, ModelReplyError,
  type Db, type ModelClient, type ModelRequest,
} from '../src/index.ts';
import { PiModelClient, HostModelError, parseJsonReply, type PiAssistantMessage, type PiModelContext } from '../../../adapters/pi/model.ts';
import { freshStore } from './helpers.ts';

const req = (tier: 'cheap' | 'main' = 'cheap'): ModelRequest => ({ task: 'extract', tier, system: 'SYS', user: 'USER' });
const reply = (text: string, stopReason = 'stop'): PiAssistantMessage => ({ content: [{ type: 'text', text }], stopReason });

function fakeCtx(answer: (model: unknown, ctx: { systemPrompt?: string; messages: unknown[] }, signal?: AbortSignal) => Promise<PiAssistantMessage>) {
  const calls: { model: unknown; systemPrompt?: string; user: string }[] = [];
  const ctx: PiModelContext = {
    model: { id: 'active' },
    modelRegistry: {
      find: (p, id) => (p === 'xai' && id === 'mini' ? { id: 'xai/mini' } : undefined),
      complete: async (model, c, o) => {
        const m = c.messages[0] as { content: { text: string }[] };
        calls.push({ model, systemPrompt: c.systemPrompt, user: m.content[0]!.text });
        return answer(model, c, o?.signal);
      },
    },
  };
  return { ctx, calls };
}

describe('M-pi-1 bridge: PiModelClient over a fake registry', () => {
  test('success: system and user go through, JSON comes back, active model for both tiers', async () => {
    const { ctx, calls } = fakeCtx(async () => reply('{"candidates":[]}'));
    const c = new PiModelClient(() => ctx);
    assert.deepEqual(await c.complete(req('cheap')), { candidates: [] });
    assert.deepEqual(await c.complete(req('main')), { candidates: [] });
    assert.deepEqual(calls.map((x) => [x.model, x.systemPrompt, x.user]), [[{ id: 'active' }, 'SYS', 'USER'], [{ id: 'active' }, 'SYS', 'USER']]);
  });

  test('a ```json fence and thinking parts are tolerated', async () => {
    const { ctx } = fakeCtx(async () => ({ content: [{ type: 'thinking' }, { type: 'text', text: '```json\n{"a":1}\n```' }], stopReason: 'stop' }));
    assert.deepEqual(await new PiModelClient(() => ctx).complete(req()), { a: 1 });
  });

  test('cheap tier uses VALISE_CHEAP_MODEL when given; main stays on the active model; unknown cheap model is a transport error', async () => {
    const { ctx, calls } = fakeCtx(async () => reply('{}'));
    const c = new PiModelClient(() => ctx, { cheapModel: 'xai/mini' });
    await c.complete(req('cheap'));
    await c.complete(req('main'));
    assert.deepEqual(calls.map((x) => x.model), [{ id: 'xai/mini' }, { id: 'active' }]);
    await assert.rejects(new PiModelClient(() => ctx, { cheapModel: 'xai/nope' }).complete(req('cheap')), HostModelError);
  });

  test('quota / provider error (stopReason error) is a transport error and leaks no provider text', async () => {
    const { ctx } = fakeCtx(async () => ({ content: [], stopReason: 'error', errorMessage: '429 quota exceeded for prompt "用户的秘密"' }));
    const err = await new PiModelClient(() => ctx).complete(req()).catch((e) => e);
    assert.ok(err instanceof HostModelError && err instanceof ModelHttpError);
    assert.ok(!String(err.message).includes('秘密'));
  });

  test('a thrown registry error is a transport error', async () => {
    const { ctx } = fakeCtx(async () => {
      throw new Error('fetch failed');
    });
    await assert.rejects(new PiModelClient(() => ctx).complete(req()), ModelHttpError);
  });

  test('malformed JSON is a content error (ModelReplyError)', async () => {
    const { ctx } = fakeCtx(async () => reply('Sure! Here are the memories: none.'));
    await assert.rejects(new PiModelClient(() => ctx).complete(req()), ModelReplyError);
    await assert.rejects(new PiModelClient(() => fakeCtx(async () => reply('  ')).ctx).complete(req()), ModelReplyError);
    assert.throws(() => parseJsonReply('{"a":'), ModelReplyError);
  });

  test('abort: timeout and close() abort the call; after close, calls fail fast; no ctx fails fast', async () => {
    const hang = (_m: unknown, _c: unknown, signal?: AbortSignal) =>
      new Promise<PiAssistantMessage>((_, rej) => signal?.addEventListener('abort', () => rej(new Error('AbortError'))));
    const { ctx } = fakeCtx(hang);
    await assert.rejects(new PiModelClient(() => ctx, { timeoutMs: 20 }).complete(req()), /timeout/);
    const c = new PiModelClient(() => ctx);
    const p = c.complete(req());
    c.close();
    await assert.rejects(p, HostModelError);
    await assert.rejects(c.complete(req()), /aborted_by_shutdown/);
    await assert.rejects(new PiModelClient(() => undefined).complete(req()), /no_context/);
  });

  test('through compile: a quota error is logged per call, keeps the watermark, never skips a turn, then pauses', async () => {
    const { db, session } = freshStore();
    for (const t of ['我住在里斯本', '我喜欢喝绿茶']) appendRecord(db, { session_id: session, role: 'user', source: 'user', content: t });
    const { ctx, calls } = fakeCtx(async () => ({ content: [], stopReason: 'error', errorMessage: 'quota' }));
    const c = new PiModelClient(() => ctx);
    for (let i = 0; i < 5; i++) await compile(db, c).catch(() => undefined);
    // compile() itself writes no compile_error row (the hooks' safeCompile does); M-pi-2 logs each call and the pause.
    const failed = db.prepare("SELECT count(*) n FROM audit_log WHERE action = 'compile_call' AND after LIKE '%stop_reason_error%'").get() as { n: number };
    assert.equal(failed.n, calls.length);
    assert.equal((db.prepare("SELECT count(*) n FROM audit_log WHERE action = 'compile_paused'").get() as { n: number }).n, 1);
    assert.equal(db.prepare("SELECT count(*) n FROM audit_log WHERE action = 'compile_skip_records'").get()!.n, 0);
    assert.equal(db.prepare("SELECT value FROM flags WHERE name = 'compiled_through_rowid'").get()?.value ?? '0', '0');
    assert.ok(calls.length <= 3, `paused after the transport cap: ${calls.length} calls`);
  });
});

/** Scripted compile model: one fact per user line, profile = gists joined. */
function scripted(): ModelClient & { calls: ModelRequest[] } {
  const calls: ModelRequest[] = [];
  return {
    calls,
    async complete(r) {
      calls.push(r);
      if (r.task === 'extract') {
        const lines = [...r.user.matchAll(/^\[(r\d+)\] user\/user: (.*)$/gm)];
        return { candidates: lines.map((m) => ({ partition: 'user', kind: 'fact', gist: `用户说${m[2]}`, importance: 2, evidence: [m[1]], source: 'user_stated' })) };
      }
      if (r.task === 'profile') return { profile: [...r.user.matchAll(/^\[[a-z]+, \d\] (.*)$/gm)].map((m) => m[1]).join('。') || '空' };
      return { relation: 'unrelated', target: null };
    },
  };
}

describe('M-pi-1 core: rollover inside turn() hands the new frozen profile to the adapter', () => {
  test('a rollover compiles the closed session; the result carries the new profile and its snapshot; nothing is missing on that turn', async () => {
    const { db } = freshStore();
    const T0 = 1_800_000_000;
    const config = { timezone: 'UTC' };
    const c = scripted();
    const s = await startSession(db, { now: T0 }, { compiler: c });
    const t1 = await turn(db, { session_id: s.session_id, text: '我住在里斯本', now: T0 + 10, config, handles: s.handles }, { compiler: c });
    assert.equal(t1.profile, null, 'no rollover, no new profile');
    // Idle long enough to roll over (default idle threshold is hours).
    const t2 = await turn(db, { session_id: s.session_id, text: '早上好，我住在哪', now: T0 + 3 * 86_400, config, handles: t1.handles }, { compiler: c });
    assert.ok(t2.rolledOver);
    assert.notEqual(t2.session_id, s.session_id);
    assert.ok(t2.profile, 'new frozen profile returned');
    assert.match(t2.profile!.profile, /里斯本/);
    assert.ok(t2.profile!.snapshot_id);
    assert.equal(t2.profile!.profileItemIds.length, 1);
    const inj = db.prepare('SELECT snapshot_id FROM injections WHERE injection_id = ?').get(t2.injection_id) as { snapshot_id: string | null };
    assert.equal(inj.snapshot_id, t2.profile!.snapshot_id, 'the injection is logged against the new snapshot');
    // The old profile did not hold it, so the block still recalls it: never missing on the rollover turn,
    // whether or not the host shows the new profile at once.
    assert.match(t2.rendered, /里斯本/);
  });
});

describe('M-pi-1 core: endSession() for host shutdown', () => {
  test('closes the open session and compiles it, so tomorrow starts with the new profile and no catch-up compile', async () => {
    const { db } = freshStore();
    const c = scripted();
    const s = await startSession(db, {}, { compiler: c });
    await turn(db, { session_id: s.session_id, text: '我养了一只猫叫年糕', handles: s.handles }, { compiler: c });
    const r = await endSession(db, {}, { compiler: c });
    assert.ok(r && r.created === 1);
    assert.equal((db.prepare('SELECT count(*) n FROM sessions WHERE end_ts IS NULL').get() as { n: number }).n, 0);
    const before = c.calls.length;
    const next = await startSession(db, {}, { compiler: c });
    assert.equal(c.calls.length, before, 'nothing left to compile');
    assert.match(next.profile, /年糕/);
  });

  test('without a reachable model it still closes; the next startSession compiles', async () => {
    const { db } = freshStore();
    const s = await startSession(db);
    await turn(db, { session_id: s.session_id, text: '我养了一只猫叫年糕', handles: s.handles });
    const down = new PiModelClient(() => undefined);
    assert.equal(await endSession(db, {}, { compiler: down }), null);
    const c = scripted();
    const next = await startSession(db, {}, { compiler: c });
    assert.match(next.profile, /年糕/);
  });

  test('a seeded snapshot is kept when nothing is open', async () => {
    const { db } = freshStore();
    saveSnapshot(db, '旧画像', [], 5);
    db.prepare('UPDATE sessions SET end_ts = 1 WHERE end_ts IS NULL').run();
    assert.equal(await endSession(db as Db, {}, { compiler: scripted() }), null);
  });
});

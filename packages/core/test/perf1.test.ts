// M-perf-1: reasoning level for compile calls through the Pi bridge (fake registry), the level in the compile_call
// audit row, and the idle compile (core idleCompile + the adapter's IdleTimer on a fake clock). Invented content.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { appendRecord, compile, endSession, idleCompile, runCli, turn, type Db, type ModelClient, type ModelRequest } from '../src/index.ts';
import { PiModelClient, reasoningFromEnv, type PiAssistantMessage, type PiModelContext } from '../../../adapters/pi/model.ts';
import { IdleTimer, type Timers } from '../../../adapters/pi/idle.ts';
import { freshStore } from './helpers.ts';

const req = (tier: 'cheap' | 'main', task: ModelRequest['task'] = 'extract'): ModelRequest => ({ task, tier, system: 'S', user: 'U' });
const reply = (text: string): PiAssistantMessage => ({ content: [{ type: 'text', text }], stopReason: 'stop', usage: { input: 10, output: 5 } });

function registry(withSimple = true) {
  const calls: { via: 'complete' | 'simple'; options: Record<string, unknown> }[] = [];
  const ctx: PiModelContext = {
    model: { id: 'active' },
    modelRegistry: {
      find: () => undefined,
      complete: async (_m, _c, o) => {
        calls.push({ via: 'complete', options: { ...o } });
        return reply('{"ok":1}');
      },
      ...(withSimple && {
        streamSimple: (_m: never, _c: unknown, o?: { signal?: AbortSignal; reasoning?: string }) => {
          calls.push({ via: 'simple', options: { ...o } });
          return { result: async () => reply('{"ok":1}') };
        },
      }),
    },
  };
  return { ctx, calls };
}
const shape = (c: { via: string; options: Record<string, unknown> }) => [c.via, 'reasoning' in c.options ? c.options.reasoning : '(none)'];

describe('M-perf-1 bridge: reasoning level per tier', () => {
  test('defaults: cheap asks for low through streamSimple; main keeps complete() with no level', async () => {
    const { ctx, calls } = registry();
    const c = new PiModelClient(() => ctx);
    await c.complete(req('cheap'));
    await c.complete(req('main', 'profile'));
    assert.deepEqual(calls.map(shape), [['simple', 'low'], ['complete', '(none)']]);
    assert.ok(calls[0]!.options.signal instanceof AbortSignal, 'the abort signal still goes through');
  });
  test('configured levels: off sends the neutral option without a level; main can be set too', async () => {
    const { ctx, calls } = registry();
    const c = new PiModelClient(() => ctx, { cheapReasoning: 'off', mainReasoning: 'medium' });
    await c.complete(req('cheap'));
    await c.complete(req('main', 'profile'));
    assert.deepEqual(calls.map(shape), [['simple', '(none)'], ['simple', 'medium']]);
  });
  test('cheap = default keeps today\'s complete() call', async () => {
    const { ctx, calls } = registry();
    await new PiModelClient(() => ctx, { cheapReasoning: 'default' }).complete(req('cheap'));
    assert.deepEqual(calls.map(shape), [['complete', '(none)']]);
  });
  test('a registry without streamSimple still works (complete(), no error)', async () => {
    const { ctx, calls } = registry(false);
    assert.deepEqual(await new PiModelClient(() => ctx).complete(req('cheap')), { ok: 1 });
    assert.deepEqual(calls.map(shape), [['complete', '(none)']]);
  });
  test('a streamSimple failure is a transport error like complete()', async () => {
    const { ctx } = registry();
    ctx.modelRegistry.streamSimple = () => ({ result: async () => { throw new Error('boom'); } });
    await assert.rejects(new PiModelClient(() => ctx).complete(req('cheap')), /host model unavailable: thrown/);
  });
});

describe('M-perf-1 env parsing', () => {
  test('unset or empty = the default; values are case-insensitive; invalid throws a ConfigError naming the var', () => {
    assert.equal(reasoningFromEnv('VALISE_COMPILE_REASONING', undefined, 'low'), 'low');
    assert.equal(reasoningFromEnv('VALISE_COMPILE_REASONING', ' ', 'low'), 'low');
    for (const v of ['off', 'minimal', 'low', 'medium', 'high', 'default']) assert.equal(reasoningFromEnv('X', v, 'low'), v);
    assert.equal(reasoningFromEnv('X', 'MEDIUM', 'low'), 'medium');
    assert.throws(() => reasoningFromEnv('VALISE_COMPILE_REASONING', 'xhigh', 'low'), (e: Error) => e.name === 'ConfigError' && /VALISE_COMPILE_REASONING/.test(e.message));
    assert.throws(() => reasoningFromEnv('VALISE_PROFILE_REASONING', 'fast', 'default'), /VALISE_PROFILE_REASONING/);
  });
});

describe('M-perf-1 compile_call audit row carries the requested level', () => {
  test('extract/merge rows say low, the profile row says default; inspect compile-calls prints it', async () => {
    const { db, session, path } = freshStore();
    appendRecord(db, { session_id: session, role: 'user', source: 'user', content: '我每周六去攀岩' });
    appendRecord(db, { session_id: session, role: 'user', source: 'user', content: '我也喜欢游泳' });
    const ctx: PiModelContext = {
      model: { id: 'active' },
      modelRegistry: {
        find: () => undefined,
        complete: async () => reply('{"profile":"p"}'),
        streamSimple: (_m: never, c: { messages: unknown[] }) => ({
          result: async () => {
            const u = (c.messages[0] as { content: { text: string }[] }).content[0]!.text;
            const recs = [...u.matchAll(/^\[(r\d+)\] user\/user: (.*)$/gm)];
            if (recs.length) return reply(JSON.stringify({ candidates: recs.map((m) => ({ partition: 'user', kind: 'preference', gist: `用户说${m[2]}`, importance: 2, evidence: [m[1]], source: 'user_stated' })) }));
            return reply('{"relation":"unrelated"}');
          },
        }),
      },
    };
    await compile(db, new PiModelClient(() => ctx));
    const rows = (db.prepare("SELECT after FROM audit_log WHERE action = 'compile_call'").all() as { after: string }[]).map((r) => JSON.parse(r.after) as { task: string; reasoning?: string });
    assert.ok(rows.some((r) => r.task === 'extract'));
    for (const r of rows) assert.equal(r.reasoning, r.task === 'profile' ? 'default' : 'low', JSON.stringify(r));
    db.close();
    let out = '';
    await runCli(['--db', path, 'inspect', 'compile-calls'], { out: (t) => void (out += t), err: (t) => void (out += t), confirm: async () => true, env: {} });
    assert.match(out, /extract cheap .* ms {2}ok {2}reasoning low/);
    assert.match(out, /by reasoning level: .*extract\/low/);
  });
  test('a client that reports no level (or junk) writes no reasoning field', async () => {
    const { db, session } = freshStore();
    appendRecord(db, { session_id: session, role: 'user', source: 'user', content: '你好' });
    const { callUsage } = await import('../src/index.ts');
    const c: ModelClient = {
      async complete(r) {
        callUsage.set(r, { reasoning_level: 'turbo' as never });
        return r.task === 'extract' ? { candidates: [] } : { profile: 'p' };
      },
    };
    await compile(db, c);
    const after = (db.prepare("SELECT after FROM audit_log WHERE action = 'compile_call'").all() as { after: string }[]).map((r) => r.after).join();
    assert.ok(!after.includes('reasoning'), after);
  });
});

// ---- idle compile ----

function fakeClock() {
  let now = 0;
  let seq = 0;
  const pending = new Map<number, { at: number; fn: () => void }>();
  const timers: Timers = {
    set: (fn, ms) => (pending.set(++seq, { at: now + ms, fn }), seq),
    clear: (h) => void pending.delete(h as number),
  };
  const advance = (ms: number) => {
    now += ms;
    for (const [id, t] of [...pending].sort((a, b) => a[1].at - b[1].at)) {
      if (t.at <= now) {
        pending.delete(id);
        t.fn();
      }
    }
  };
  return { timers, advance, pending };
}

describe('M-perf-1 IdleTimer (fake clock)', () => {
  test('fires once after the delay; arming again restarts the countdown', () => {
    const clock = fakeClock();
    let fired = 0;
    const t = new IdleTimer(45_000, () => fired++, clock.timers);
    t.arm();
    clock.advance(44_999);
    assert.equal(fired, 0);
    clock.advance(1);
    assert.equal(fired, 1);
    clock.advance(100_000);
    assert.equal(fired, 1, 'once per idle period');
    t.arm();
    clock.advance(30_000);
    t.arm();
    clock.advance(30_000);
    assert.equal(fired, 1, 're-armed: the countdown restarted');
    clock.advance(15_000);
    assert.equal(fired, 2);
  });
  test('the user typing first (cancel at before_agent_start) means no fire', () => {
    const clock = fakeClock();
    let fired = 0;
    const t = new IdleTimer(45_000, () => fired++, clock.timers);
    t.arm();
    clock.advance(20_000);
    t.cancel();
    clock.advance(100_000);
    assert.equal(fired, 0);
    assert.equal(t.armed, false);
  });
  test('stop at shutdown cancels and later arms do nothing; delay 0 is off', () => {
    const clock = fakeClock();
    let fired = 0;
    const t = new IdleTimer(45_000, () => fired++, clock.timers);
    t.arm();
    t.stop();
    t.arm();
    clock.advance(100_000);
    assert.equal(fired, 0);
    assert.equal(clock.pending.size, 0);
    const off = new IdleTimer(0, () => fired++, clock.timers);
    off.arm();
    clock.advance(100_000);
    assert.equal(fired, 0);
  });
});

describe('M-perf-1 idleCompile (core)', () => {
  function gated() {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let extracts = 0;
    const client: ModelClient = {
      async complete(r) {
        if (r.task === 'extract') {
          extracts++;
          await gate;
          return { candidates: [] };
        }
        return { profile: 'p' };
      },
    };
    return { client, release, extracts: () => extracts };
  }
  const say = (db: Db, s: string, t: string) => appendRecord(db, { session_id: s, role: 'user', source: 'user', content: t });

  test('does nothing below minTurns; starts at minTurns', async () => {
    const { db, session } = freshStore();
    const g = gated();
    say(db, session, '第一句');
    assert.equal(idleCompile(db, g.client, { minTurns: 2 }), null);
    say(db, session, '第二句');
    const p = idleCompile(db, g.client, { minTurns: 2 });
    assert.ok(p);
    g.release();
    await p;
    assert.equal(g.extracts(), 1);
    assert.equal(idleCompile(db, g.client, { minTurns: 1 }), null, 'nothing left to compile');
  });
  test('never two compiles at once: a second idle call, or a turn() background compile, does not start while one runs', async () => {
    const { db, session } = freshStore();
    const g = gated();
    say(db, session, '一');
    say(db, session, '二');
    const p = idleCompile(db, g.client, { minTurns: 2 })!;
    await new Promise((r) => setImmediate(r));
    assert.equal(idleCompile(db, g.client, { minTurns: 1 }), null);
    const t = await turn(db, { session_id: session, text: '三', config: { timezone: 'UTC' } }, { compiler: g.client, compileEveryTurns: 1 });
    assert.equal(t.background, null);
    assert.equal(g.extracts(), 1);
    g.release();
    await p;
  });
  test('endSession waits for a running idle compile, then compiles the rest', async () => {
    const { db, session } = freshStore();
    const g = gated();
    say(db, session, '一');
    say(db, session, '二');
    idleCompile(db, g.client, { minTurns: 2 });
    let ended = false;
    const end = endSession(db, {}, { compiler: g.client }).then(() => (ended = true));
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(ended, false);
    g.release();
    await end;
    assert.equal(ended, true);
  });
});

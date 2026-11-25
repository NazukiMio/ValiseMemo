// P2-compile-1: route knobs, and a reply cut by the output cap is split instead of regrown. Offline, stub fetch only.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  batchRequestBody, BatchDriver, COMPILE_STATE_FLAG, compileJson, CompileLengthError, compileRoute, IncompleteBatchResponse, splitPlan, type CompileRoute,
} from '../../src/service/batch-compile.ts';
import { loadServiceConfig } from '../../src/service/config.ts';
import { getFlag, type Db } from '../../src/store/db.ts';
import { appendRecord, openSession } from '../../src/store/records.ts';
import { freshStore } from '../helpers.ts';

const ENV = { TEST_COMPILE_KEY: 'sk-test-not-a-real-key' };
const BASE = { base_url: 'https://compile.example.test/v1', model: 'test-model', api_key_env: 'TEST_COMPILE_KEY' };
const route = (extra: object = {}, attempts = 3): CompileRoute => compileRoute({ ...BASE, retry_attempts: attempts, ...extra }, ENV)!;

const reply = (finish: string, content: unknown = { changes: [] }, usage?: object) => () => new Response(JSON.stringify({
  choices: [{ finish_reason: finish, message: { content: JSON.stringify(content) } }], ...(usage ? { usage } : {}),
}), { status: 200 });

// ---- request body ----

test('default body is byte-identical to the Hermes shape when both knobs are absent', () => {
  const legacy = JSON.stringify({
    model: 'test-model', reasoning_effort: 'high', response_format: { type: 'json_object' },
    messages: [{ role: 'system', content: 'S' }, { role: 'user', content: 'U' }],
  });
  assert.equal(JSON.stringify(batchRequestBody(route(), { system: 'S', user: 'U' })), legacy);
  assert.equal(JSON.stringify(batchRequestBody({ model: 'test-model' }, { system: 'S', user: 'U' })), legacy);
  const r = route();
  assert.ok(!('max_output_tokens' in r) && !('reasoning_effort' in r));
});

test('each knob reaches the body; none omits reasoning_effort', () => {
  const req = { system: 'S', user: 'U' };
  const cap = batchRequestBody(route({ max_output_tokens: 16000 }), req) as Record<string, unknown>;
  assert.equal(cap.max_tokens, 16000);
  assert.equal(cap.reasoning_effort, 'high');
  for (const e of ['low', 'medium', 'high'] as const) assert.equal((batchRequestBody(route({ reasoning_effort: e }), req) as Record<string, unknown>).reasoning_effort, e);
  const none = batchRequestBody(route({ reasoning_effort: 'none' }), req) as Record<string, unknown>;
  assert.ok(!('reasoning_effort' in none) && !('max_tokens' in none));
});

test('invalid knob values are rejected by compileRoute and by config loading', () => {
  for (const bad of [{ max_output_tokens: 0 }, { max_output_tokens: -5 }, { max_output_tokens: 1.5 }, { max_output_tokens: '8000' }, { reasoning_effort: 'extreme' }, { reasoning_effort: 1 }]) {
    assert.throws(() => compileRoute({ ...BASE, ...bad } as never, ENV), /compile\.(max_output_tokens|reasoning_effort)/);
  }
  const dir = mkdtempSync(join(tmpdir(), 'valise-cfg-'));
  try {
    const store = join(dir, 'memory.db');
    writeFileSync(join(dir, 'valise.json'), JSON.stringify({ compile: { ...BASE, max_output_tokens: 0 } }));
    assert.throws(() => loadServiceConfig(store), /compile\.max_output_tokens: must be a positive integer/);
    writeFileSync(join(dir, 'valise.json'), JSON.stringify({ compile: { ...BASE, reasoning_effort: 'max' } }));
    assert.throws(() => loadServiceConfig(store), /compile\.reasoning_effort: must be one of low, medium, high, none/);
    writeFileSync(join(dir, 'valise.json'), JSON.stringify({ compile: { ...BASE, max_output_tokens: 4096, reasoning_effort: 'low' } }));
    assert.equal(loadServiceConfig(store).compile?.max_output_tokens, 4096);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- reply classification and diagnostics ----

test('length is a distinct error; other incomplete replies keep IncompleteBatchResponse; both carry finish_reason and usage only', async () => {
  const usage = { prompt_tokens: 2800, completion_tokens: 8192, total_tokens: 10992, prompt_tokens_details: { secret: 'x' } };
  const f = (r: () => Response) => (async () => r()) as unknown as typeof fetch;
  await assert.rejects(compileJson(route(), { system: 'S', user: 'U' }, f(reply('length', 'partial', usage))), (e: unknown) => {
    assert.ok(e instanceof CompileLengthError && !(e instanceof IncompleteBatchResponse));
    assert.deepEqual(e.diagnostics, { finish_reason: 'length', usage: { prompt_tokens: 2800, completion_tokens: 8192, total_tokens: 10992 } });
    return true;
  });
  await assert.rejects(compileJson(route(), { system: 'S', user: 'U' }, f(reply('content_filter'))), (e: unknown) => {
    assert.ok(e instanceof IncompleteBatchResponse);
    assert.deepEqual(e.diagnostics, { finish_reason: 'content_filter' });
    return true;
  });
});

// ---- driver ----

function seed(db: Db, turns: number) {
  const s = openSession(db, 'len', 1_790_000_000);
  for (let i = 0; i < turns; i++) {
    appendRecord(db, { session_id: s, role: 'user', source: 'user', content: `第${i}次：我每周去上陶艺课，编号${i}。`, ts: 1_790_000_100 + i * 2 });
    appendRecord(db, { session_id: s, role: 'assistant', source: 'assistant', content: `好的，记下了第${i}次。`, ts: 1_790_000_101 + i * 2 });
  }
}

interface Harness { d: BatchDriver; calls: string[][]; delays: number[]; drain(): Promise<void>; state(): Record<string, unknown> }

function harness(db: Db, opts: { fetchImpl: (records: string[]) => Response; attempts?: number }): Harness {
  const calls: string[][] = [];
  const timers: (() => void)[] = [];
  const delays: number[] = [];
  const fetchImpl = (async (_u: unknown, init?: RequestInit) => {
    const user = JSON.parse(JSON.parse(String(init!.body)).messages[1].content) as { records: { record_id: string }[] };
    const ids = user.records.map((r) => r.record_id);
    calls.push(ids);
    return opts.fetchImpl(ids);
  }) as typeof fetch;
  const d = new BatchDriver(db, {
    route: route({}, opts.attempts), retrieveConfig: {}, minTurns: 1, fetchImpl,
    setTimer: (fn, ms) => { delays.push(ms); timers.push(fn); return { cancel() {} }; },
  });
  return {
    d, calls, delays,
    async drain() {
      await d.runNow(true);
      for (let guard = 0; timers.length && guard < 200; guard++) { timers.shift()!(); await d.running; }
      assert.equal(timers.length, 0, 'the driver stopped re-arming');
    },
    state: () => JSON.parse(getFlag(db, COMPILE_STATE_FLAG)!),
  };
}

const recordIds = (db: Db) => (db.prepare('SELECT record_id FROM records ORDER BY rowid').all() as { record_id: string }[]).map((r) => r.record_id);

test('a cut reply splits the batch in halves; the halves compile and cover every record once, in order, ending idle', async () => {
  const { db } = freshStore();
  seed(db, 6); // 12 rows
  const all = recordIds(db);
  const h = harness(db, { fetchImpl: (ids) => (ids.length > 4 ? reply('length', 'cut', { completion_tokens: 8192 }) : reply('stop'))() });
  await h.drain();
  assert.equal(h.calls[0]!.length, 12);
  assert.ok(h.calls.slice(1).every((c) => c.length <= 6), 'no call after the first is larger than half');
  const compiled = h.calls.filter((c) => c.length <= 4).flat();
  assert.deepEqual(compiled, all, 'every record compiled exactly once, in order');
  assert.equal(h.state().state, 'idle');
  assert.equal(h.state().attempts, 0);
  assert.equal(getFlag(db, 'compiled_through_rowid'), String((db.prepare('SELECT max(rowid) AS m FROM records').get() as { m: number }).m));
  assert.ok(h.delays.every((ms) => ms === 0), 'splits and paging re-arm at once, no backoff');
});

test('the split state records finish_reason and usage, never the url, key or reply content', async () => {
  const { db } = freshStore();
  seed(db, 3);
  let calls = 0;
  const h = harness(db, { fetchImpl: () => (calls++ === 0 ? reply('length', 'LEAKED-REPLY-TEXT', { prompt_tokens: 10, completion_tokens: 8192, total_tokens: 8202 }) : reply('stop'))() });
  await h.d.runNow(true);
  const st = h.state();
  assert.deepEqual([st.state, st.error, st.finish_reason, st.usage], ['retrying', 'CompileLengthError', 'length', { prompt_tokens: 10, completion_tokens: 8192, total_tokens: 8202 }]);
  assert.deepEqual((st.split as { from: number }).from, 6);
  const raw = getFlag(db, COMPILE_STATE_FLAG)!;
  for (const secret of ['LEAKED-REPLY-TEXT', 'compile.example.test', 'sk-test-not-a-real-key']) assert.ok(!raw.includes(secret), secret);
});

test('a reply that is always cut stops after about log2(n) calls, fails on a single record and skips that turn, with no endless re-arm', async () => {
  const { db } = freshStore();
  seed(db, 8); // 16 rows
  const h = harness(db, { fetchImpl: () => reply('length', 'cut', { completion_tokens: 8192 })() , attempts: 3 });
  await h.drain();
  // 16 -> 8 -> 4 -> 2 -> 1 along the first-half path, then the single-record batch uses the normal retry schedule.
  assert.deepEqual(h.calls.slice(0, 5).map((c) => c.length), [16, 8, 4, 2, 1]);
  assert.equal(h.calls.length, 5 + 2, 'the one record is tried `attempts` times in all, as today');
  const st = h.state();
  assert.deepEqual([st.state, st.attempts, st.error, st.finish_reason, st.skipped], ['failed', 3, 'CompileLengthError', 'length', 2]);
  // F4 (RETIRE-1): the oldest turn (its user row and the reply) is skipped and audited by id; nothing re-arms here.
  assert.equal(getFlag(db, 'compiled_through_rowid'), '2', 'only the oldest turn was skipped; nothing was applied');
  const skip = db.prepare("SELECT after FROM audit_log WHERE action = 'compile_skip_records'").all() as { after: string }[];
  assert.equal(skip.length, 1);
  assert.equal(JSON.parse(skip[0]!.after).record_ids.length, 2);
  assert.doesNotMatch(skip[0]!.after, /cut|turn \d/, 'ids only, no text');
});

test('non-length failures keep today\'s retry: same batch, backoff delays, no split', async () => {
  const { db } = freshStore();
  seed(db, 3);
  const h = harness(db, { fetchImpl: () => new Response('err', { status: 503 }) });
  await h.drain();
  assert.equal(h.calls.length, 3);
  assert.ok(h.calls.every((c) => c.length === 6));
  assert.deepEqual(h.delays, [5000, 10000]);
  const st = h.state();
  assert.deepEqual([st.state, st.attempts, st.error, st.split], ['failed', 3, 'APIStatusError', undefined]);
});

test('a validation failure also retries the same batch and is not split', async () => {
  const { db } = freshStore();
  seed(db, 2);
  const h = harness(db, { fetchImpl: () => reply('stop', { changes: 'not-a-list' })() });
  await h.drain();
  assert.equal(h.calls.length, 3);
  assert.ok(h.calls.every((c) => c.length === 4));
  assert.equal(h.state().state, 'failed');
});

test('splitPlan keeps an assistant row with the user row it answers', () => {
  assert.deepEqual(splitPlan(['user', 'assistant', 'user', 'assistant']), [2, 2]);
  assert.deepEqual(splitPlan(['user', 'user', 'assistant', 'user']), [3, 1]);
  assert.deepEqual(splitPlan(['user', 'user']), [1, 1]);
  assert.deepEqual(splitPlan(['user', 'assistant']), [1, 1]);
});

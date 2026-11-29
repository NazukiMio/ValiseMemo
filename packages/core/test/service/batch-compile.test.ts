// The batch compile path's fixed contract: request shape, route rules, rejection rules, retry schedule and the store
// state one reply fixture produces. These were parity checks against the Hermes plugin's own compile loop (P1 Q1);
// since HERMES-V2 that loop is gone and this driver is the only compile path, so the values are pinned here.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  batchRequestBody, BatchDriver, COMPILE_STATE_FLAG, compileJson, compileRoute, routeFingerprint, CompileLengthError, IncompleteBatchResponse, type CompileRoute,
} from '../../src/service/batch-compile.ts';
import { getFlag, openStore, setFlag, type Db } from '../../src/store/db.ts';
import { appendRecord, openSession } from '../../src/store/records.ts';
import { freshStore } from '../helpers.ts';

const ENV = { TEST_COMPILE_KEY: 'sk-test-not-a-real-key' };

function route(over: Partial<CompileRoute> = {}): CompileRoute {
  return compileRoute({ base_url: 'https://compile.example.test/v1', model: 'test-model', api_key_env: 'TEST_COMPILE_KEY', ...over as object }, ENV)!;
}

function stubFetch(replies: (() => Response)[], seen: { url: string; init: RequestInit }[] = []): typeof fetch {
  let i = 0;
  return (async (url: string | URL | Request, init?: RequestInit) => {
    seen.push({ url: String(url), init: init ?? {} });
    const r = replies[Math.min(i++, replies.length - 1)]!;
    return r();
  }) as typeof fetch;
}

const ok = (content: unknown, finish = 'stop') => () => new Response(JSON.stringify({ choices: [{ finish_reason: finish, message: { content: typeof content === 'string' ? content : JSON.stringify(content) } }] }), { status: 200 });

test('request shape: model, reasoning_effort medium, json_object, no temperature, no redirects or retries', async () => {
  const seen: { url: string; init: RequestInit }[] = [];
  const reply = await compileJson(route(), { system: 'S', user: 'U' }, stubFetch([ok({ changes: [] })], seen));
  assert.deepEqual(reply, { changes: [] });
  assert.equal(seen[0]!.url, 'https://compile.example.test/v1/chat/completions');
  assert.equal(seen[0]!.init.redirect, 'error');
  const body = JSON.parse(String(seen[0]!.init.body));
  assert.deepEqual(body, batchRequestBody({ model: 'test-model' }, { system: 'S', user: 'U' }));
  assert.deepEqual(Object.keys(body).sort(), ['messages', 'model', 'reasoning_effort', 'response_format']);
  assert.equal(body.reasoning_effort, 'medium');
  assert.deepEqual(body.response_format, { type: 'json_object' });
});

test('rejects finish_reason != stop and empty content the same way (ValueError "Incomplete batch response")', async () => {
  await assert.rejects(compileJson(route(), { system: 'S', user: 'U' }, stubFetch([ok({ changes: [] }, 'content_filter')])), IncompleteBatchResponse);
  // `length` is the one deliberate difference from Hermes: the TS driver names it (CompileLengthError) and splits the batch.
  await assert.rejects(compileJson(route(), { system: 'S', user: 'U' }, stubFetch([ok({ changes: [] }, 'length')])), CompileLengthError);
  await assert.rejects(compileJson(route(), { system: 'S', user: 'U' }, stubFetch([ok('')])), (e: Error) => e.name === 'ValueError' && e.message === 'Incomplete batch response');
});

test('route rule: https or loopback http, no credentials/query/fragment, key by env name, pinned defaults', () => {
  const r = route();
  assert.deepEqual([r.timeout, r.delay, r.attempts, r.retry_delay], [120, 30, 3, 5]);
  assert.equal(route({ retry_attempts: 0 } as never).attempts, 1);
  assert.equal(route({ timeout_seconds: 0 } as never).timeout, 1);

  const base = { model: 'm', api_key_env: 'TEST_COMPILE_KEY' };
  assert.equal(compileRoute({ ...base, base_url: 'http://compile.example.test/v1' }, ENV), null, 'plain http off loopback');
  assert.equal(compileRoute({ ...base, base_url: 'https://u:p@compile.example.test/v1' }, ENV), null);
  assert.equal(compileRoute({ ...base, base_url: 'https://compile.example.test/v1?x=1' }, ENV), null);
  assert.equal(compileRoute({ ...base, base_url: 'https://compile.example.test/v1#f' }, ENV), null);
  assert.equal(compileRoute({ ...base, base_url: 'https://compile.example.test/v1', api_key_env: 'MISSING_KEY' }, ENV), null);
  assert.equal(compileRoute({ ...base, base_url: 'https://compile.example.test/v1', api_key_env: 'bad-name' }, ENV), null);
  assert.equal(compileRoute({ base_url: 'https://compile.example.test/v1', api_key_env: 'TEST_COMPILE_KEY' }, ENV), null, 'no model');
  // C4: the address never decides "local"; only the user's registration of exactly this route does.
  const loop = { ...base, base_url: 'http://127.0.0.1:8080/v1' };
  assert.equal(compileRoute(loop, ENV)!.location, 'cloud', 'a loopback gateway may forward to a cloud provider');
  assert.equal(compileRoute(loop, ENV, routeFingerprint(loop))!.location, 'local');
  assert.equal(compileRoute({ ...loop, model: 'other' }, ENV, routeFingerprint(loop))!.location, 'cloud', 'another model voids it');
  assert.equal(compileRoute({ ...loop, base_url: 'http://localhost:8080/v1' }, ENV, routeFingerprint(loop))!.location, 'cloud', 'another address voids it');
  assert.equal(compileRoute({ ...loop, api_key_env: undefined }, ENV, routeFingerprint(loop))!.location, 'cloud', 'another key variable voids it');
  const https = { ...base, base_url: 'https://lan-box.example.test/v1' };
  assert.equal(compileRoute(https, ENV, routeFingerprint(https))!.location, 'local', 'a machine the user controls, registered');
  // Keyless: allowed, and no key is read.
  const keyless = compileRoute({ base_url: 'http://127.0.0.1:11434/v1', model: 'qwen' }, {});
  assert.ok(keyless);
  assert.equal(keyless.key, '');
  assert.equal(compileRoute({ ...base, base_url: 'https://compile.example.test/v1', retry_attempts: 99, timeout_seconds: 9999 }, ENV)!.attempts, 6);
});

test('retry schedule: up to `attempts` tries, backoff min(60, retry_delay * 2^(n-1)), state flags', async () => {
  const { db, session } = freshStore();
  appendRecord(db, { session_id: session, role: 'user', source: 'user', content: '我每周三晚上去上陶艺课。' });
  const delays: number[] = [];
  const timers: (() => void)[] = [];
  const d = new BatchDriver(db, {
    route: route(), retrieveConfig: {}, minTurns: 1,
    fetchImpl: stubFetch([() => new Response('err', { status: 503 })]),
    setTimer: (fn, ms) => { delays.push(ms); timers.push(fn); return { cancel() {} }; },
  });
  await d.runNow();
  assert.equal(JSON.parse(getFlag(db, COMPILE_STATE_FLAG)!).state, 'retrying');
  timers.shift()!(); await d.running;
  timers.shift()!(); await d.running;
  const last = JSON.parse(getFlag(db, COMPILE_STATE_FLAG)!);
  assert.deepEqual([last.state, last.attempts, last.error], ['failed', 3, 'APIStatusError']);
  assert.deepEqual(delays, [5000, 10000]);
});

test('compile stays off until base_url and model are set; a named key variable must hold a key', () => {
  const { db } = freshStore();
  const d = new BatchDriver(db, { route: compileRoute({ base_url: 'https://compile.example.test/v1' }, ENV), retrieveConfig: {}, minTurns: 1 });
  assert.equal(d.enabled, false);
  assert.equal(JSON.parse(getFlag(db, COMPILE_STATE_FLAG)!).state, 'disabled');
  d.schedule({ force: true });
  assert.equal(d.busy, false);
});

// ---- same reply fixture, same store state through both drivers ----

function seed(db: Db): void {
  const s = openSession(db, 'parity', 1_790_000_000);
  appendRecord(db, { session_id: s, role: 'user', source: 'user', content: '我每周二晚上去攀岩，因为那天人少。', ts: 1_790_000_010 });
  appendRecord(db, { session_id: s, role: 'assistant', source: 'assistant', content: '好的，周二人少确实舒服。', ts: 1_790_000_011 });
  appendRecord(db, { session_id: s, role: 'user', source: 'user', content: '以后回复我都用简体中文。', ts: 1_790_000_020 });
}

function replyFor(request: { user: string }) {
  const data = JSON.parse(request.user) as { records: { record_id: string; text: string; source: string }[] };
  const users = data.records.filter((r) => r.source === 'user');
  return {
    changes: [
      { op: 'add', id: 'c1', kind: 'plan', gist: '每周二晚上去攀岩', reason: '周二人少', status: 'confirmed', evidence: [{ record_id: users[0]!.record_id, quote: '我每周二晚上去攀岩，因为那天人少' }] },
      { op: 'add', id: 'c2', kind: 'directive', gist: '回复用简体中文', status: 'confirmed', importance: 3, evidence: [{ record_id: users[1]!.record_id, quote: '以后回复我都用简体中文' }] },
    ],
    profile: ['c1', 'c2'],
  };
}

function itemsOf(db: Db) {
  return db.prepare(`SELECT kind, gist, detail, status, visibility, importance, partition, scope FROM items ORDER BY gist`).all();
}

test('one reply fixture gives the pinned items, profile and watermark', async () => {
  const { db } = freshStore();
  seed(db);
  let sent: { system: string; user: string } | undefined;
  const fetchImpl = (async (_u: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init!.body));
    sent = { system: body.messages[0].content, user: body.messages[1].content };
    return ok(replyFor(sent))();
  }) as typeof fetch;
  const d = new BatchDriver(db, { route: route(), retrieveConfig: {}, minTurns: 2, fetchImpl, setTimer: () => ({ cancel() {} }) });
  await d.runNow(true);
  assert.ok(sent);
  assert.deepEqual(itemsOf(db).map((i) => { const r = i as { kind: string; gist: string; status: string; visibility: string }; return [r.kind, r.gist, r.status, r.visibility]; }), [
    ['plan', '每周二晚上去攀岩', 'confirmed', 'open'],
    ['directive', '回复用简体中文', 'confirmed', 'open'],
  ].sort((x, y) => (x[1]! < y[1]! ? -1 : 1)));
  const snap = (db.prepare('SELECT content FROM profile_snapshots ORDER BY rowid DESC').get() as { content: string } | undefined)?.content ?? '';
  assert.match(snap, /每周二晚上去攀岩/);
  assert.match(snap, /回复用简体中文/);
  const last = (db.prepare('SELECT max(rowid) n FROM records').get() as { n: number }).n;
  assert.equal(Number(getFlag(db, 'compiled_through_rowid')), last);
});

test('a keyless route sends no Authorization header; a keyed one sends the key from the named variable', async () => {
  const seen: (string | null)[] = [];
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    seen.push(new Headers(init.headers).get('authorization'));
    return new Response(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: '{}' } }] }), { status: 200 });
  }) as typeof fetch;
  await compileJson(compileRoute({ base_url: 'http://127.0.0.1:11434/v1', model: 'qwen' }, {})!, { system: 's', user: 'u' }, fetchImpl);
  await compileJson(compileRoute({ base_url: 'https://compile.example.test/v1', model: 'm', api_key_env: 'TEST_COMPILE_KEY' }, ENV)!, { system: 's', user: 'u' }, fetchImpl);
  assert.equal(seen[0], null);
  assert.equal(seen[1], `Bearer ${ENV.TEST_COMPILE_KEY}`);
});


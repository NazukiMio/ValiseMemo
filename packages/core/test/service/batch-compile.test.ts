// Parity of the ported batch compile path with the Hermes plugin (P1 Q1): request shape, route rules, rejection
// rules and retry schedule against the Hermes Python source, and the same store state through both drivers.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawn } from 'node:child_process';
import { copyFileSync, readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import {
  appendRecord, batchRequestBody, BatchDriver, COMPILE_STATE_FLAG, compileJson, compileRoute, CompileLengthError, getFlag, IncompleteBatchResponse,
  openSession, openStore, setFlag, type CompileRoute, type Db,
} from '../../src/index.ts';
import { freshStore } from '../helpers.ts';

const HERMES_DIR = fileURLToPath(new URL('.', import.meta.resolve('@valisememo/hermes/worker.ts')));
const PY = readFileSync(join(HERMES_DIR, '__init__.py'), 'utf8');
const ENV = { TEST_COMPILE_KEY: 'sk-test-not-a-real-key' };

function pyFunction(name: string): string {
  const start = PY.indexOf(`def ${name}(`);
  assert.ok(start >= 0, name);
  const next = PY.indexOf('\ndef ', start + 1);
  const nextClass = PY.indexOf('\nclass ', start + 1);
  const end = Math.min(...[next, nextClass, PY.length].filter((i) => i > start));
  return PY.slice(start, end);
}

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

test('request shape matches Hermes _compile_json: model, reasoning_effort high, json_object, no temperature, no redirects or retries', async () => {
  const src = pyFunction('_compile_json');
  assert.match(src, /reasoning_effort="high"/);
  assert.match(src, /response_format=\{"type": "json_object"\}/);
  assert.doesNotMatch(src, /temperature/);
  assert.match(src, /max_retries=0/);
  assert.match(src, /follow_redirects=False/);
  assert.match(src, /\{"role": "system", "content": request\["system"\]\},\s*\{"role": "user", "content": request\["user"\]\}/);
  assert.match(src, /choice\.finish_reason != "stop" or not choice\.message\.content/);

  const seen: { url: string; init: RequestInit }[] = [];
  const reply = await compileJson(route(), { system: 'S', user: 'U' }, stubFetch([ok({ changes: [] })], seen));
  assert.deepEqual(reply, { changes: [] });
  assert.equal(seen[0]!.url, 'https://compile.example.test/v1/chat/completions');
  assert.equal(seen[0]!.init.redirect, 'error');
  const body = JSON.parse(String(seen[0]!.init.body));
  assert.deepEqual(body, batchRequestBody({ model: 'test-model' }, { system: 'S', user: 'U' }));
  assert.deepEqual(Object.keys(body).sort(), ['messages', 'model', 'reasoning_effort', 'response_format']);
  assert.equal(body.reasoning_effort, 'high');
  assert.deepEqual(body.response_format, { type: 'json_object' });
});

test('rejects finish_reason != stop and empty content the same way (ValueError "Incomplete batch response")', async () => {
  await assert.rejects(compileJson(route(), { system: 'S', user: 'U' }, stubFetch([ok({ changes: [] }, 'content_filter')])), IncompleteBatchResponse);
  // `length` is the one deliberate difference from Hermes: the TS driver names it (CompileLengthError) and splits the batch.
  await assert.rejects(compileJson(route(), { system: 'S', user: 'U' }, stubFetch([ok({ changes: [] }, 'length')])), CompileLengthError);
  await assert.rejects(compileJson(route(), { system: 'S', user: 'U' }, stubFetch([ok('')])), (e: Error) => e.name === 'ValueError' && e.message === 'Incomplete batch response');
});

test('route rule matches Hermes _compile_route: https or loopback http, no credentials/query/fragment, key by env name', () => {
  const src = pyFunction('_compile_route');
  assert.match(src, /parsed\.username or parsed\.password or parsed\.query or parsed\.fragment/);
  assert.match(src, /\{"127\.0\.0\.1", "::1", "localhost"\}/);
  assert.match(src, /parsed\.scheme == "https" or \(loopback and parsed\.scheme == "http"\)/);
  const defaults = (key: string) => Number(new RegExp(`route\\.get\\("${key}", ([\\d.]+)\\)`).exec(src)![1]);
  const r = route();
  assert.equal(r.timeout, defaults('timeout_seconds'));
  assert.equal(r.delay, defaults('delay_seconds'));
  assert.equal(r.attempts, defaults('retry_attempts'));
  assert.equal(r.retry_delay, defaults('retry_delay_seconds'));
  assert.match(src, /max\(1, min\(6, int\(route\.get\("retry_attempts"/);
  assert.match(src, /max\(1, min\(600, float\(route\.get\("timeout_seconds"/);

  const base = { model: 'm', api_key_env: 'TEST_COMPILE_KEY' };
  assert.equal(compileRoute({ ...base, base_url: 'http://compile.example.test/v1' }, ENV), null, 'plain http off loopback');
  assert.equal(compileRoute({ ...base, base_url: 'https://u:p@compile.example.test/v1' }, ENV), null);
  assert.equal(compileRoute({ ...base, base_url: 'https://compile.example.test/v1?x=1' }, ENV), null);
  assert.equal(compileRoute({ ...base, base_url: 'https://compile.example.test/v1#f' }, ENV), null);
  assert.equal(compileRoute({ ...base, base_url: 'https://compile.example.test/v1', api_key_env: 'MISSING_KEY' }, ENV), null);
  assert.equal(compileRoute({ ...base, base_url: 'https://compile.example.test/v1', api_key_env: 'bad-name' }, ENV), null);
  assert.equal(compileRoute({ base_url: 'https://compile.example.test/v1', api_key_env: 'TEST_COMPILE_KEY' }, ENV), null, 'no model');
  assert.equal(compileRoute({ ...base, base_url: 'http://127.0.0.1:8080/v1' }, ENV)!.location, 'local');
  assert.equal(compileRoute({ ...base, base_url: 'http://localhost:8080/v1' }, ENV)!.location, 'local');
  assert.equal(compileRoute({ ...base, base_url: 'https://compile.example.test/v1' }, ENV)!.location, 'cloud');
  assert.equal(compileRoute({ ...base, base_url: 'https://compile.example.test/v1', retry_attempts: 99, timeout_seconds: 9999 }, ENV)!.attempts, 6);
});

test('retry schedule matches Hermes: up to `attempts` tries, backoff min(60, retry_delay * 2^(n-1)), state flags', async () => {
  const src = pyFunction('_compile');
  assert.match(src, /min\(60, self\.compile_route\["retry_delay"\] \* 2 \*\* \(attempt - 1\)\)/);
  assert.match(src, /retry = bool\(error and attempt < self\.compile_route\["attempts"\]\)/);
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

test('compile stays off until base_url, model and api_key_env are all set', () => {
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

async function hermesDriver(path: string): Promise<void> {
  const proc = spawn(process.execPath, ['--experimental-sqlite', '--no-warnings', join(HERMES_DIR, 'worker.ts')], { stdio: ['pipe', 'pipe', 'inherit'] });
  const lines = createInterface({ input: proc.stdout! })[Symbol.asyncIterator]();
  let id = 0;
  const call = async (op: string, input: unknown) => {
    proc.stdin!.write(JSON.stringify({ id: ++id, op, input }) + '\n');
    const out = JSON.parse((await lines.next()).value as string);
    if (out.error) throw new Error(out.error);
    return out.result;
  };
  await call('init', { database: path, owner: 'parity', mode: 'active', modelLocation: 'cloud', compileLocation: 'cloud', compileMinTurns: 2 });
  const request = await call('prepare', { force: true });
  await call('apply', { reply: replyFor(request) });
  proc.stdin!.end();
  await new Promise((r) => proc.on('close', r));
}

test('the same reply fixture gives the same items, profile and watermark through the Hermes driver and the port', async () => {
  const { db, dir, path } = freshStore();
  seed(db);
  setFlag(db, 'hermes_owner', 'parity'); // the Hermes worker refuses an unowned store with records
  db.close();
  const hermesPath = join(dir, 'hermes.db');
  const portPath = join(dir, 'port.db');
  for (const p of [hermesPath, portPath]) {
    copyFileSync(path, p);
  }
  await hermesDriver(hermesPath);

  const port = openStore(portPath);
  let sent: { system: string; user: string } | undefined;
  const fetchImpl = (async (_u: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init!.body));
    sent = { system: body.messages[0].content, user: body.messages[1].content };
    return ok(replyFor(sent))();
  }) as typeof fetch;
  const d = new BatchDriver(port, { route: route(), retrieveConfig: {}, minTurns: 2, fetchImpl, setTimer: () => ({ cancel() {} }) });
  await d.runNow(true);
  assert.ok(sent);

  const hermes = openStore(hermesPath);
  try {
    assert.ok(itemsOf(hermes).length === 2);
    assert.deepEqual(itemsOf(port), itemsOf(hermes));
    const snap = (x: Db) => (x.prepare('SELECT content FROM profile_snapshots ORDER BY rowid DESC').get() as { content: string } | undefined)?.content;
    assert.equal(snap(port), snap(hermes));
    for (const flag of ['compiled_through_rowid', 'experience_local_through_rowid']) assert.equal(getFlag(port, flag), getFlag(hermes, flag), flag);
  } finally {
    hermes.close();
    port.close();
  }
});

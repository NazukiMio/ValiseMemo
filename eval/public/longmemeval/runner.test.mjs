// E-lme-2: incremental evidence, partial record, concurrency, cache under concurrent writers, retry/switch logging, resume.
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { CachingClient } from './cache-client.mjs';
import { ChainClient, ChatProvider, JudgeFailed } from './chain.mjs';
import { runWithQuestion } from './calllog.mjs';
import { loadDataset } from './dataset.mjs';
import { Monitor, readJsonl } from './progress.mjs';
import { FIXTURE, runBenchmark } from './run.mjs';
import { StubChain } from './stub.mjs';

const script = (n) => fileURLToPath(new URL(`./${n}.mjs`, import.meta.url));
const tmp = () => mkdtempSync(join(tmpdir(), 'lme-r-'));
const cli = (args, env = {}) => spawnSync(process.execPath, [script('run'), ...args], { encoding: 'utf8', env: { ...process.env, ...env } });
const rows = (dir) => readJsonl(join(dir, 'questions.jsonl'));
const verdicts = (list) => Object.fromEntries(list.map((r) => [r.question_id, [r.answer, r.correct, r.judge_raw, r.attribution]]));

function stubArgs(dir, seed, extra = []) {
  return ['--stub', '--seed', seed, '--per-group', '1', '--ledger', join(dir, 'ledger.json'), '--out-root', dir, '--date', '2026-01-01', '--heartbeat', '0', ...extra];
}

test('a killed run leaves calls and finished questions on disk; partial record says complete:false; ledger untouched; resume skips finished', () => {
  const dir = tmp();
  const args = stubArgs(dir, 'k', ['--concurrency', '1']);
  const killed = cli(args, { LME_STUB_DIE_AFTER: '2' });
  assert.equal(killed.signal, 'SIGKILL');
  const runDir = join(dir, 'longmemeval-2026-01-01-k');
  const first = rows(runDir);
  assert.equal(first.length, 2);
  const calls = readJsonl(join(runDir, 'calls.jsonl'));
  assert.ok(calls.length > 10);
  assert.ok(calls.every((c) => c.event === 'call' && c.question_id && c.provider === 'stub' && 'ms' in c && 'tokens' in c && 'cost' in c && 'outcome' in c));
  assert.ok(!JSON.stringify(calls).includes('"user"') && !calls.some((c) => 'prompt' in c || 'reply' in c));
  assert.ok(!existsSync(join(runDir, 'record.json')));
  assert.ok(!existsSync(join(dir, 'ledger.json')), 'a killed run never writes the ledger');

  const p = spawnSync(process.execPath, [script('partial'), runDir], { encoding: 'utf8' });
  assert.equal(p.status, 0, p.stderr);
  const partial = JSON.parse(readFileSync(join(runDir, 'record.json'), 'utf8'));
  assert.equal(partial.complete, false);
  assert.deepEqual(partial.finished, { questions: 2, of: 5 });
  assert.equal(partial.scores.total.n, 2);
  assert.equal(partial.models.totalCalls, calls.length);
  assert.ok(!existsSync(join(dir, 'ledger.json')), 'a partial record never writes the ledger');

  const callsBefore = calls.length;
  const resumed = cli(['--resume', runDir, '--ledger', join(dir, 'ledger.json'), '--heartbeat', '0', '--concurrency', '1']);
  assert.equal(resumed.status, 0, resumed.stderr);
  assert.match(resumed.stderr, /2 already finished/);
  const all = rows(runDir);
  assert.equal(all.length, 5);
  const doneIds = first.map((r) => r.question_id);
  const after = readJsonl(join(runDir, 'calls.jsonl')).slice(callsBefore);
  assert.ok(after.length > 0 && after.every((c) => !doneIds.includes(c.question_id)), 'finished questions are not run again');
  const rec = JSON.parse(readFileSync(join(runDir, 'record.json'), 'utf8'));
  assert.equal(rec.complete, true);
  assert.deepEqual(rec.attempts.map((a) => [a.n, a.questions.length]), [[1, 2], [2, 3]]);
  assert.deepEqual(rec.attempts[0].questions, doneIds);
  const led = JSON.parse(readFileSync(join(dir, 'ledger.json'), 'utf8'));
  assert.equal(Object.values(led.entries).filter((e) => e.status === 'scored').length, 5);

  const bad = cli(['--resume', runDir, '--seed', 'other', '--stub', '--ledger', join(dir, 'ledger.json')]);
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /disagrees/);
});

test('stub run with --concurrency 6 gives the same answers, verdicts and attribution as --concurrency 1', () => {
  const run = (c) => {
    const dir = tmp();
    const r = cli([...stubArgs(dir, 'eq', ['--concurrency', String(c), '--oracle-pass'])].map((a) => (a === '1' ? '2' : a)));
    assert.equal(r.status, 0, r.stderr);
    const runDir = join(dir, 'longmemeval-2026-01-01-eq');
    return { q: rows(runDir), rec: JSON.parse(readFileSync(join(runDir, 'record.json'), 'utf8')), oracle: readJsonl(join(runDir, 'oracle.jsonl')) };
  };
  const a = run(1);
  const b = run(6);
  assert.equal(a.q.length, 10);
  assert.deepEqual(verdicts(b.q), verdicts(a.q));
  assert.deepEqual(b.rec.scores, a.rec.scores);
  assert.deepEqual(b.rec.oracleScores, a.rec.oracleScores);
  assert.deepEqual(b.rec.sampledIds, a.rec.sampledIds);
  assert.deepEqual(verdicts(b.oracle.map((o) => ({ ...o, judge_raw: null }))), verdicts(a.oracle.map((o) => ({ ...o, judge_raw: null }))));
});

test('compile cache under concurrent writers: no torn or lost entries, identical in-flight requests make one call', async () => {
  const dir = tmp();
  let calls = 0;
  const inner = { complete: async (r) => { calls++; await new Promise((res) => setTimeout(res, 5)); return { candidates: [r.user] }; } };
  const c = new CachingClient(inner, { dir, namespace: 'ns', publicData: true });
  const same = { task: 'extract', tier: 'cheap', system: 's', user: 'same' };
  const replies = await Promise.all(Array.from({ length: 8 }, () => c.complete(same)));
  assert.equal(calls, 1);
  assert.ok(replies.every((r) => r.candidates[0] === 'same'));
  assert.deepEqual(c.stats.extract, { hit: 7, miss: 1 });
  // many distinct keys, plus a second client (another process) writing the same keys at the same time
  const c2 = new CachingClient(inner, { dir, namespace: 'ns', publicData: true });
  const reqs = Array.from({ length: 40 }, (_, i) => ({ task: 'extract', tier: 'cheap', system: 's', user: `u${i % 20}` }));
  await Promise.all(reqs.map((r, i) => (i % 2 ? c : c2).complete(r)));
  const files = readdirSync(join(dir, 'ns', 'extract')).filter((f) => !f.startsWith('.'));
  assert.equal(files.length, 21, '20 new keys + the first one');
  for (const f of files) assert.ok(JSON.parse(readFileSync(join(dir, 'ns', 'extract', f), 'utf8')).reply.candidates.length === 1);
  assert.equal(readdirSync(join(dir, 'ns', 'extract')).filter((f) => f.startsWith('.')).length, 0, 'no stray temp files');
});

const resp = (status, retryAfter) => ({ ok: false, status, headers: { get: (h) => (h === 'retry-after' ? retryAfter ?? null : null) }, json: async () => ({}) });
const okResp = (content) => ({ ok: true, status: 200, json: async () => ({ choices: [{ message: { content } }], usage: { prompt_tokens: 1, completion_tokens: 1 } }) });
const prov = (name, queue) => new ChatProvider({ name, baseUrl: 'https://x.example/v1', apiKey: 'k', model: `${name}-m`, fetchImpl: async () => (typeof queue === 'function' ? queue() : queue.shift()) });
const req = { task: 'extract', tier: 'cheap', system: 's', user: 'u' };

test('retries back off (Retry-After honoured), then switch; every retry and switch is recorded as it happens', async () => {
  const events = [];
  const chain = new ChainClient({ providers: [prov('alibaba', [resp(429, '0.05'), okResp('{"candidates":[]}')]), prov('qwen', [])], backoffMs: 1, onRecord: (e, r) => events.push([e, r]) });
  await chain.complete(req);
  assert.deepEqual(events.map(([e]) => e), ['call', 'retry', 'call']);
  assert.equal(events[0][1].outcome, 'error:http:429');
  assert.equal(events[1][1].reason, 'http 429');
  assert.ok(events[1][1].wait_ms >= 50);
  assert.equal(events[2][1].outcome, 'ok');

  const ev2 = [];
  const c2 = new ChainClient({ providers: [prov('alibaba', () => resp(429)), prov('qwen', () => okResp('{"candidates":[]}'))], backoffMs: 1, maxBackoffMs: 4, attempts: 3, onRecord: (e, r) => ev2.push([e, r]) });
  await c2.complete(req);
  assert.deepEqual(ev2.map(([e]) => e), ['call', 'retry', 'call', 'retry', 'call', 'switch', 'call']);
  assert.ok(ev2.filter(([e]) => e === 'retry').every(([, r]) => r.wait_ms <= 4), 'backoff is capped');
  assert.equal(c2.summary().switches.length, 1);
  assert.equal(c2.summary().retries.count, 2);
  assert.equal(c2.summary().rows.find((r) => r.provider === 'alibaba').errors429, 3);
});

test('concurrent questions share the abandonment: one switch is recorded; calls carry the question id', async () => {
  const events = [];
  const chain = new ChainClient({ providers: [prov('alibaba', () => resp(429)), prov('qwen', () => okResp('{"candidates":[]}'))], backoffMs: 0, onRecord: (e, r) => events.push([e, r]) });
  await Promise.all(['q1', 'q2', 'q3'].map((id) => runWithQuestion(id, () => chain.complete(req))));
  assert.equal(chain.switches.length, 1);
  assert.equal(chain.start, 1);
  assert.ok(events.every(([, r]) => ['q1', 'q2', 'q3'].includes(r.question_id)));
  assert.ok(new Set(events.filter(([e, r]) => e === 'call' && r.provider === 'qwen').map(([, r]) => r.question_id)).size === 3);
});

test('an unrecoverable judge failure stops the run; finished rows were already handed to onRow', async () => {
  const qs = loadDataset(FIXTURE);
  const chain = new StubChain();
  let judged = 0;
  const stubJudge = chain.judge.bind(chain);
  chain.judge = async (p) => { if (++judged === 2) throw new JudgeFailed('judge down'); return stubJudge(p); };
  const seen = [];
  const cache = new CachingClient(chain, { dir: tmp(), namespace: 'stub', publicData: true });
  await assert.rejects(
    runBenchmark({ questions: qs, ids: qs.map((q) => q.question_id), chain, compiler: cache, judgePrompts: null, concurrency: 1, onRow: (r) => seen.push(r.question_id) }),
    JudgeFailed,
  );
  assert.equal(seen.length, 1);
});

test('heartbeat lines name the running question, sessions done/total, elapsed, calls by provider and 429 count', () => {
  const lines = [];
  let t = 0;
  const m = new Monitor({ total: 3, print: (l) => lines.push(l), now: () => t });
  m.begin('q9');
  m.session('q9', 12, 44);
  m.record('call', { provider: 'alibaba', question_id: 'q9', outcome: 'ok' });
  m.record('call', { provider: 'alibaba', question_id: 'q9', outcome: 'error:http:429' });
  t = 320_000;
  m.heartbeat();
  assert.equal(lines[0], '[running] q9 sessions 12/44 elapsed 5m20s calls alibaba:2 429:1');
  m.done({ question_id: 'q9', group: 'temporal', correct: true });
  assert.match(lines[1], /^\[done 1\/3\] q9 temporal correct elapsed 5m20s calls alibaba:2 429:1$/);
});

test('ping reports provider, model, outcome, ms and tokens only', async () => {
  const { ping } = await import('./ping.mjs');
  const out = await ping([prov('alibaba', [okResp('ok')]), prov('qwen', [resp(429)])]);
  assert.deepEqual(out.map((o) => [o.provider, o.outcome]), [['alibaba', 'ok'], ['qwen', 'error:http:429']]);
  assert.ok(!JSON.stringify(out).includes('x.example'));
});

// ---- E-lme-3: long calls, extra body, empty content ----
import http from 'node:http';
import { extraBodyTag, resolveExtraBodies } from './chain.mjs';
import { summarizeCalls } from './calllog.mjs';

function server(handler) {
  return new Promise((res) => {
    const s = http.createServer(handler);
    s.listen(0, '127.0.0.1', () => res({ s, url: `http://127.0.0.1:${s.address().port}/v1` }));
  });
}
const reply = (content, extra = {}) => JSON.stringify({ choices: [{ message: { content, ...extra } }], usage: { prompt_tokens: 4, completion_tokens: 9, completion_tokens_details: { reasoning_tokens: 7 } } });
const real = (url, o = {}) => new ChatProvider({ name: 'local', baseUrl: url, apiKey: 'k', model: 'm', ...o }); // default transport, no fetchImpl

test('default transport: a slow reply completes within --timeout-ms; a shorter timeout is error:timeout; a dropped socket is error:network', async () => {
  const slow = await server((req, res) => setTimeout(() => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(reply('done')); }, 400));
  const drop = await server((req) => req.socket.destroy());
  try {
    const ok = await real(slow.url, { timeoutMs: 5000 }).chat({ user: 'u' });
    assert.equal(ok.text, 'done');
    const t = await real(slow.url, { timeoutMs: 100 }).chat({ user: 'u' }).catch((e) => e);
    assert.equal(t.kind, 'timeout');
    const n = await real(drop.url, { timeoutMs: 5000 }).chat({ user: 'u' }).catch((e) => e);
    assert.equal(n.kind, 'network');
    const refused = await real('http://127.0.0.1:1/v1', { timeoutMs: 5000 }).chat({ user: 'u' }).catch((e) => e);
    assert.equal(refused.kind, 'network');
    const events = [];
    const chain = new ChainClient({ providers: [real(slow.url, { timeoutMs: 100 })], attempts: 1, backoffMs: 0, onRecord: (e, r) => events.push(r) });
    await chain.answer({ system: '', user: 'u' }).catch(() => {});
    assert.equal(events[0].outcome, 'error:timeout');
  } finally {
    slow.s.close();
    drop.s.close();
  }
});

test('--extra-body: parsing, scoping, refusals, env, override order, and the bytes the server receives', async () => {
  const names = ['alibaba', 'qwen'];
  const think = '{"chat_template_kwargs":{"enable_thinking":false}}';
  assert.deepEqual(resolveExtraBodies(names, [`qwen=${think}`]), { qwen: { chat_template_kwargs: { enable_thinking: false } } });
  assert.deepEqual(Object.keys(resolveExtraBodies(names, [think])).sort(), names);
  assert.deepEqual(resolveExtraBodies(names, [], { LME_QWEN_EXTRA_BODY: '{"a":1}' }), { qwen: { a: 1 } });
  assert.deepEqual(resolveExtraBodies(names, ['qwen={"a":2}'], { LME_QWEN_EXTRA_BODY: '{"a":1}' }), { qwen: { a: 2 } }, 'flag beats env');
  assert.throws(() => resolveExtraBodies(names, ['qwen={nope']), /not valid JSON/);
  assert.throws(() => resolveExtraBodies(names, ['qwen=[1]']), /must be a JSON object/);
  assert.throws(() => resolveExtraBodies(names, ['qwen={"model":"x"}']), /may not set "model"/);
  assert.throws(() => resolveExtraBodies(names, ['grok={"a":1}']), /not in the chain/);
  assert.equal(extraBodyTag({ a: 1, b: { c: 2, d: 3 } }), extraBodyTag({ b: { d: 3, c: 2 }, a: 1 }));
  assert.notEqual(extraBodyTag({ a: 1 }), extraBodyTag({ a: 2 }));
  let body;
  const srv = await server((req, res) => { let b = ''; req.on('data', (d) => (b += d)); req.on('end', () => { body = JSON.parse(b); res.writeHead(200); res.end(reply('ok')); }); });
  try {
    await real(srv.url, { extraBody: { chat_template_kwargs: { enable_thinking: false }, temperature: 0.2 } }).chat({ system: 'S', user: 'U', json: true });
    assert.deepEqual(body.chat_template_kwargs, { enable_thinking: false });
    assert.equal(body.temperature, 0.2);
    assert.equal(body.model, 'm');
    assert.deepEqual(body.messages.map((m) => m.role), ['system', 'user']);
    assert.deepEqual(body.response_format, { type: 'json_object' });
  } finally {
    srv.s.close();
  }
});

test('empty content (with or without reasoning_content) is error:empty_content with reasoning tokens kept; ok calls keep them too', async () => {
  const mk = (content, extra) => prov('local', [{ ok: true, status: 200, json: async () => JSON.parse(reply(content, extra)) }]);
  const e = await mk('', { reasoning_content: 'thinking...' }).chat({ user: 'u' }).catch((x) => x);
  assert.equal(e.kind, 'empty_content');
  assert.deepEqual(e.usage, { input: 4, output: 9, reasoning: 7 });
  assert.equal((await mk('  \n', {}).chat({ user: 'u' }).catch((x) => x)).kind, 'empty_content');
  assert.equal((await mk('hi', {}).chat({ user: 'u' })).usage.reasoning, 7);

  const events = [];
  const empty = () => ({ ok: true, status: 200, json: async () => JSON.parse(reply('', { reasoning_content: 'x' })) });
  const chain = new ChainClient({ providers: [prov('local', empty)], attempts: 2, backoffMs: 0, onRecord: (ev, r) => events.push([ev, r]) });
  await assert.rejects(chain.judge({ system: '', user: 'u' }), JudgeFailed);
  assert.deepEqual(events.filter(([ev]) => ev === 'call').map(([, r]) => [r.outcome, r.tokens.reasoning]), [['error:empty_content', 7], ['error:empty_content', 7]]);
  assert.equal(events.filter(([ev]) => ev === 'retry').length, 1);
  await assert.rejects(new ChainClient({ providers: [prov('local', empty)], attempts: 1, backoffMs: 0 }).answer({ system: '', user: 'u' }), /All providers failed/);
  const sum = summarizeCalls(events.filter(([ev]) => ev === 'call').map(([, r]) => ({ event: 'call', ...r })));
  assert.equal(sum.rows[0].reasoning, 14);
  assert.equal(sum.rows[0].errors, 2);
});

test('CLI: extra body is recorded in run.json and record.json, changes the cache namespace, and resume refuses a changed or missing value', async () => {
  const { writeFileSync, mkdirSync } = await import('node:fs');
  const { spawn: spawnAsync } = await import('node:child_process');
  const srv = await server((req, res) => {
    let b = '';
    req.on('data', (d) => (b += d));
    req.on('end', () => {
      const body = JSON.parse(b);
      const content = body.response_format ? '{"candidates":[],"profile":"p","relation":"unrelated","target":null}' : 'yes';
      res.writeHead(200);
      res.end(JSON.stringify({ choices: [{ message: { content } }], usage: { prompt_tokens: 1, completion_tokens: 1 } }));
    });
  });
  try {
    const cache = tmp();
    mkdirSync(join(cache, 'longmemeval'), { recursive: true });
    const t = 'Q {} A {} R {}';
    writeFileSync(join(cache, 'longmemeval', 'judge_prompts.json'), JSON.stringify({ source: {}, templates: Object.fromEntries(['single-session-user', 'single-session-assistant', 'single-session-preference', 'multi-session', 'temporal-reasoning', 'knowledge-update', 'abstention'].map((k) => [k, t])) }));
    const env = { VALISE_BENCH_CACHE: cache, LME_QWEN_BASE_URL: srv.url, LME_QWEN_API_KEY: 'k', LME_QWEN_MODEL: 'm', LME_ALIBABA_BASE_URL: '', LME_GROK_READY: '' };
    const go = (args) => new Promise((resolve) => {
      const c = spawnAsync(process.execPath, [script('run'), '--data-file', FIXTURE, '--chain', 'qwen', '--judge', 'qwen', '--per-group', '1', '--heartbeat', '0', '--date', '2026-01-01', ...args], { env: { ...process.env, ...env } });
      let err = '';
      c.stderr.on('data', (d) => (err += d));
      c.on('close', (status) => resolve({ status, err }));
    });
    const dir = tmp();
    const think = 'qwen={"chat_template_kwargs":{"enable_thinking":false}}';
    const a = await go(['--seed', 'x', '--ledger', join(dir, 'a.json'), '--out-root', dir, '--extra-body', think]);
    assert.equal(a.status, 0, a.err);
    const runDir = join(dir, 'longmemeval-2026-01-01-x');
    const manifest = JSON.parse(readFileSync(join(runDir, 'run.json'), 'utf8'));
    const record = JSON.parse(readFileSync(join(runDir, 'record.json'), 'utf8'));
    assert.deepEqual(manifest.config.extra_body, { qwen: { chat_template_kwargs: { enable_thinking: false } } });
    assert.deepEqual(record.config.extra_body, manifest.config.extra_body);
    assert.match(record.config.compile_chain, /^qwen:m#[0-9a-f]{8}$/);
    const b = await go(['--seed', 'y', '--ledger', join(dir, 'b.json'), '--out-root', dir]);
    assert.equal(b.status, 0, b.err);
    const plain = JSON.parse(readFileSync(join(dir, 'longmemeval-2026-01-01-y', 'record.json'), 'utf8'));
    assert.equal(plain.config.compile_chain, 'qwen:m');
    assert.deepEqual(plain.config.extra_body, {});
    assert.ok(readdirSync(join(cache, 'longmemeval-compile')).length === 2, 'thinking-on and thinking-off use separate cache namespaces');
    const missing = await go(['--resume', runDir, '--ledger', join(dir, 'a.json')]);
    assert.notEqual(missing.status, 0);
    assert.match(missing.err, /Extra request body differs/);
    const changed = await go(['--resume', runDir, '--ledger', join(dir, 'a.json'), '--extra-body', 'qwen={"chat_template_kwargs":{"enable_thinking":true}}']);
    assert.match(changed.err, /Extra request body differs/);
    const same = await go(['--resume', runDir, '--ledger', join(dir, 'a.json'), '--extra-body', 'qwen={"chat_template_kwargs":{"enable_thinking":false}}']);
    assert.ok(!/Extra request body differs/.test(same.err), 'the same value is accepted');
  } finally {
    srv.s.close();
  }
});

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

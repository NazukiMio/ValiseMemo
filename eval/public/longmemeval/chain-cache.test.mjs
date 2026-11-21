import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { CachingClient } from './cache-client.mjs';
import { ChainClient, ChatProvider, JudgeFailed, ChainExhausted } from './chain.mjs';
import { fetchAll, unpinned } from './fetch.mjs';
import { loadOfficialPrompts } from './judge.mjs';

const SECRET = 'sk-test-SECRET-123';
const ok = (content, extra = {}) => ({ ok: true, status: 200, json: async () => ({ choices: [{ message: { content } }], usage: { prompt_tokens: 3, completion_tokens: 2, ...extra } }) });
const bad = (status) => ({ ok: false, status, json: async () => ({}) });
const provider = (name, responses, model = `${name}-model`) => {
  const seen = [];
  const fetchImpl = async (url, init) => { seen.push({ url, body: init.body }); const r = responses.shift(); if (r instanceof Error) throw r; return r; };
  return { p: new ChatProvider({ name, baseUrl: `https://${name}.example/v1`, apiKey: SECRET, model, fetchImpl }), seen };
};
const req = { task: 'extract', tier: 'cheap', system: 's', user: 'u' };

test('chain falls through qwen -> alibaba -> grok and records each switch', async () => {
  const q = provider('qwen', [bad(429), bad(429), bad(429)]);
  const a = provider('alibaba', [bad(500), bad(500), bad(500)]);
  const g = provider('grok', [ok('{"candidates":[]}')]);
  const chain = new ChainClient({ providers: [q.p, a.p, g.p], backoffMs: 0 });
  assert.deepEqual(await chain.complete(req), { candidates: [] });
  assert.deepEqual(chain.switches.map((s) => [s.from, s.to, s.reason]), [['qwen', 'alibaba', 'http 429'], ['alibaba', 'grok', 'http 500']]);
  // sticky: the next call goes straight to grok
  g.seen.length = 0;
  await chain.complete(req).catch(() => {});
  assert.equal(q.seen.length, 3);
  assert.equal(chain.summary().switches.length, 2);
});

test('a non-transient error (401) is not retried; all failing -> ChainExhausted', async () => {
  const q = provider('qwen', [bad(401)]);
  const chain = new ChainClient({ providers: [q.p], backoffMs: 0 });
  await assert.rejects(chain.complete(req), ChainExhausted);
  assert.equal(q.seen.length, 1);
});

test('call log has task/provider/model/ms/tokens/cost/outcome and never a key, request or reply text', async () => {
  const q = provider('qwen', [ok('{"a":1}', { cost: 0.002 }), ok('hello answer')]);
  const chain = new ChainClient({ providers: [q.p], backoffMs: 0 });
  await chain.complete(req);
  await chain.answer({ system: 'SYS-TEXT', user: 'USER-TEXT' });
  assert.deepEqual(Object.keys(chain.calls[0]).sort(), ['at', 'cost', 'model', 'ms', 'outcome', 'provider', 'question_id', 'task', 'tokens']);
  assert.equal(chain.calls[0].cost, 0.002);
  const dump = JSON.stringify([chain.calls, chain.summary(), chain.switches]);
  assert.ok(!dump.includes(SECRET) && !dump.includes('USER-TEXT') && !dump.includes('hello answer'));
  assert.ok(!JSON.stringify(q.p).includes(SECRET), 'key not enumerable on the provider');
});

test('judge is fixed to one provider and never switches mid-run', async () => {
  const q = provider('qwen', [bad(500), bad(500), bad(500)]);
  const a = provider('alibaba', [ok('yes')]);
  const chain = new ChainClient({ providers: [q.p, a.p], judgeProvider: 'qwen', backoffMs: 0 });
  await assert.rejects(chain.judge({ system: 's', user: 'u' }), JudgeFailed);
  assert.equal(a.seen.length, 0);
  assert.equal(chain.switches.length, 0);
  assert.throws(() => new ChainClient({ providers: [q.p], judgeProvider: 'nope' }), /not configured/);
});

test('compile cache: same request compiles once, files are owner-only, namespaces do not mix', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lme-cc-'));
  let calls = 0;
  const inner = { complete: async () => { calls++; return { candidates: [] }; } };
  const c = new CachingClient(inner, { dir, namespace: 'm1', publicData: true });
  await c.complete(req);
  await c.complete(req);
  assert.equal(calls, 1);
  assert.deepEqual(c.stats, { extract: { hit: 1, miss: 1 } });
  const file = join(dir, 'm1', 'extract', readdirSync(join(dir, 'm1', 'extract'))[0]);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).reply, { candidates: [] });
  await new CachingClient(inner, { dir, namespace: 'm2', publicData: true }).complete(req);
  assert.equal(calls, 2);
});

test('compile cache refuses anything not declared public benchmark data', () => {
  assert.throws(() => new CachingClient({}, { dir: '/x', namespace: 'm' }), /public benchmark data only/);
  assert.throws(() => new CachingClient({}, { dir: '/x', namespace: 'm', publicData: 'yes' }), /public benchmark data only/);
});

test('fetch refuses unpinned pins, checks sha256, and never touches the network here', async () => {
  assert.equal(unpinned(), false, 'real pins are filled');
  const todo = { revision: { x: 'TODO-pin' }, files: {} };
  assert.ok(unpinned(todo));
  await assert.rejects(fetchAll({ pins: todo, fetchImpl: async () => { throw new Error('network'); } }), /TODO-pin/);
  const pins = { revision: { x: 'r' }, files: { s: { file: 's.json', url: 'u', sha256: '0'.repeat(64) } } };
  await assert.rejects(fetchAll({ pins, env: { VALISE_BENCH_CACHE: mkdtempSync(join(tmpdir(), 'lme-f-')) }, fetchImpl: async () => ({ ok: true, arrayBuffer: async () => new TextEncoder().encode('data').buffer }) }), /sha256 mismatch/);
});

test('official judge prompts are required for a real run (no prompts from memory)', () => {
  assert.throws(() => loadOfficialPrompts({ VALISE_BENCH_CACHE: mkdtempSync(join(tmpdir(), 'lme-j-')) }), /Official judge prompts not available/);
});

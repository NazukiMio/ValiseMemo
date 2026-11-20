import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { here, readJson } from '../protocol.mjs';
import { localGptOssOrigin, startLocalGptOss } from './local-gpt-oss.mjs';

const model = 'mlx-community/gpt-oss-20b-MXFP4-Q8';
const reply = '收到。';
const usage = { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 };

async function upstream(t, route, { streamCloseDelay = 0 } = {}) {
  const requests = [];
  const server = createServer(async (req, res) => {
    if (req.url !== '/v1/chat/completions') {
      res.writeHead(404).end();
      return;
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const payload = JSON.parse(Buffer.concat(chunks));
    requests.push({ headers: req.headers, payload });
    if (route?.(payload, res)) return;
    const base = { id: 'chatcmpl-stub', model, created: 0 };
    if (payload.stream) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const emit = (choices, extra) => res.write(`data: ${JSON.stringify({ ...base, object: 'chat.completion.chunk', choices, ...extra })}\n\n`);
      emit([{ index: 0, delta: { role: 'assistant', content: reply }, finish_reason: null }]);
      emit([{ index: 0, delta: {}, finish_reason: 'stop' }]);
      emit([], { usage });
      res.write('data: [DONE]\n\n');
      if (streamCloseDelay) {
        const timer = setTimeout(() => res.end(), streamCloseDelay);
        res.once('close', () => clearTimeout(timer));
      } else {
        res.end();
      }
    } else {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ...base, object: 'chat.completion',
        choices: [{ index: 0, message: { role: 'assistant', content: reply }, finish_reason: 'stop' }] }));
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return { origin: `http://127.0.0.1:${server.address().port}`, requests };
}

function scratch(t) {
  const root = mkdtempSync(join(tmpdir(), 'valise-gpt-oss-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test('local GPT-OSS only accepts an explicit numeric IPv4 loopback origin', () => {
  assert.equal(localGptOssOrigin('http://127.0.0.1:8000'), 'http://127.0.0.1:8000');
  for (const origin of ['http://localhost:8000', 'https://127.0.0.1:8000', 'http://127.0.0.1:8000/v1',
    'http://127.0.0.1:8000/?key=secret', 'http://192.0.2.1:8000']) {
    assert.throws(() => localGptOssOrigin(origin), /loopback|127\.0\.0\.1/);
  }
});

test('local relay separates capture and compile, records usage privately and rejects redirects', async (t) => {
  const root = scratch(t);
  const ledgerPath = join(root, 'ledger.jsonl');
  const source = await upstream(t, (payload, res) => {
    if (payload.messages[0].content !== 'redirect') return false;
    res.writeHead(307, { location: '/v1/chat/completions?unexpected' }).end();
    return true;
  });
  const relay = await startLocalGptOss({ origin: source.origin, model, laneIds: ['valisememo', 'mem0'], ledgerPath });
  async function request(lane, messages, { stream = false, capture = false, selected = model, authorized = true } = {}) {
    return fetch(`${relay.urls[lane]}${capture ? '/capture' : ''}/chat/completions`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${authorized ? relay.token : 'bad-token'}`,
        'content-type': 'application/json', 'x-api-key': 'do-not-forward',
      },
      body: JSON.stringify({ model: selected, messages, stream, reasoning_effort: 'low' }),
    });
  }
  try {
    const messages = [{ role: 'system', content: 'You turn a slice of a conversation into memory.' },
      { role: 'user', content: '用户喝不加糖的燕麦拿铁。' }];
    const stream = await request('valisememo', messages, { stream: true });
    assert.match(await stream.text(), /收到。/);
    const capture = await request('mem0', messages, { capture: true });
    assert.equal((await capture.json()).choices[0].message.content, reply);
    assert.equal((await request('mem0', messages, { selected: 'another-model' })).status, 400);
    assert.equal((await request('mem0', messages, { authorized: false })).status, 403);
    const redirect = await request('valisememo', [{ role: 'user', content: 'redirect' }]);
    assert.equal(redirect.status, 502);
  } finally {
    await relay.close();
  }
  assert.equal(source.requests.length, 3);
  for (const { headers, payload } of source.requests) {
    assert.equal(headers.authorization, undefined);
    assert.equal(headers['x-api-key'], undefined);
    assert.equal(payload.model, model);
    assert.equal(payload.reasoning_effort, undefined);
  }
  assert.equal(statSync(ledgerPath).mode & 0o777, 0o600);
  const ledger = readFileSync(ledgerPath, 'utf8');
  assert.doesNotMatch(ledger, /燕麦拿铁|收到|do-not-forward|Bearer/);
  assert.deepEqual(relay.rows.map(({ category, usage, status, outcome }) => ({ category, usage, status, outcome })), [
    { category: 'compile', usage, status: 200, outcome: 'stop' },
    { category: 'capture', usage: null, status: 200, outcome: 'stop' },
    { category: 'chat', usage: null, status: 307, outcome: 'error' },
  ]);
});

test('local relay closes an abandoned request and records its failure before returning', { timeout: 5000 }, async (t) => {
  const ledgerPath = join(scratch(t), 'ledger.jsonl');
  const seen = Promise.withResolvers();
  const source = await upstream(t, () => {
    seen.resolve();
    return true;
  });
  const relay = await startLocalGptOss({ origin: source.origin, model, laneIds: ['mem0'], ledgerPath });
  const waiting = assert.rejects(fetch(`${relay.urls.mem0}/capture/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${relay.token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model, messages: [{ role: 'user', content: '正在等待。' }] }),
  }), /fetch failed/);
  await seen.promise;
  await relay.close();
  await waiting;
  const row = JSON.parse(readFileSync(ledgerPath, 'utf8'));
  assert.equal(row.category, 'capture');
  assert.equal(row.outcome, 'error');
  assert.equal(row.usage, null);
});

test('local SSE observer rejects a truncated sentinel or an error after an apparent finish', async (t) => {
  const ledgerPath = join(scratch(t), 'ledger.jsonl');
  const source = await upstream(t, (payload, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: reply }, finish_reason: 'stop' }], usage })}\n\n`);
    if (payload.messages[0].content === 'cut') {
      res.end('data: [DONE]\n');
    } else {
      res.end('data: {"error":{"message":"provider error"}}\n\ndata: [DONE]\n\n');
    }
    return true;
  });
  const relay = await startLocalGptOss({ origin: source.origin, model, laneIds: ['valisememo'], ledgerPath });
  try {
    for (const content of ['cut', 'error']) {
      await assert.rejects(async () => {
        const response = await fetch(`${relay.urls.valisememo}/chat/completions`, {
          method: 'POST',
          headers: { authorization: `Bearer ${relay.token}`, 'content-type': 'application/json' },
          body: JSON.stringify({ model, stream: true, messages: [{ role: 'user', content }] }),
        });
        await response.text();
      });
    }
  } finally {
    await relay.close();
  }
  assert.deepEqual(relay.rows.map(({ status, finishReason, outcome }) => [status, finishReason, outcome]), [
    [200, 'stop', 'error'],
    [200, 'stop', 'error'],
  ]);
});

test('real pinned Pi RPC uses the exact slash-containing local model on the frozen fixture', async (t) => {
  const output = join(scratch(t), 'run');
  const source = await upstream(t, undefined, { streamCloseDelay: 250 });
  const child = spawn(process.execPath, [join(here, 'run.mjs'), '--lane', join(here, 'pi-only.json'), '--output', output,
    '--local-gpt-oss', source.origin, '--model', model, '--timeout-ms', '15000'], {
    env: { PATH: process.env.PATH, TMPDIR: tmpdir(), BENCHMARK_GATEWAY_TOKEN: 'must-not-use-cloud-token' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let details = '';
  child.stdout.on('data', (chunk) => details += chunk);
  child.stderr.on('data', (chunk) => details += chunk);
  assert.equal(await new Promise((resolve) => child.once('close', resolve)), 0, details);
  const summary = readJson(join(output, 'summary.json'));
  assert.equal(summary.mode, 'local-gpt-oss');
  assert.equal(summary.model, `benchmark/${model}`);
  assert.equal(summary.local.model, model);
  assert.equal(summary.local.reasoning, 'server-default');
  assert.deepEqual(summary.cost, { billedUsd: null, estimatedUsd: null, withinCap: null, mode: 'loopback-local-inference' });
  assert.equal(summary.lanes[0].status, 'completed');
  assert.equal(summary.lanes[0].gatewayUsage.chat.upstreamCalls, 17);
  assert.equal(summary.lanes[0].gatewayUsage.chat.inputTokens, 170);
  assert.equal(summary.lanes[0].gatewayUsage.chat.reasoningTokens, null);
  const rows = readFileSync(join(output, 'local-usage.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(rows.length, 17);
  assert.ok(rows.some(({ streamEnd }) => streamEnd === 'done-before-http-close'));
  assert.ok(rows.every(({ outcome }) => outcome === 'stop'));
  assert.equal(source.requests.length, 17);
  for (const { headers, payload } of source.requests) {
    assert.equal(headers.authorization, undefined);
    assert.equal(payload.model, model);
    assert.equal(payload.max_tokens, 1024);
    assert.equal(payload.reasoning_effort, undefined);
  }
});

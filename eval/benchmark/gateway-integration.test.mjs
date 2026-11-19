import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeGateway } from './gateway/grok.mjs';
import { connectGateway, here, readJson } from './protocol.mjs';

test('real Pi RPC reserves and settles against the gateway with a synthetic upstream', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'valise-runner-gateway-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const response = { type: 'text', text: '收到。' };
  const ledger = [];
  const gateway = makeGateway({
    model: { provider: 'xai', id: 'grok-4.7', api: 'openai-responses' },
    ledgerSink: (row) => ledger.push(row),
    async *stream(_model, context, options) {
      options.onPayload({ input: context.messages, max_output_tokens: options.maxTokens, store: false });
      yield { type: 'text_delta', delta: response.text };
      yield { type: 'done', message: { content: [response], stopReason: 'stop',
        usage: { input: 10, output: 3, cacheRead: 0, cacheWrite: 0, totalTokens: 13, cost: { total: 0 } } } };
    },
  });
  const origin = await gateway.listen();
  t.after(() => new Promise((resolve) => gateway.server.close(resolve)));
  const output = join(root, 'run');
  const child = spawn(process.execPath, [join(here, 'run.mjs'), '--lane', join(here, 'pi-only.json'), '--output', output,
    '--gateway', origin, '--model', 'benchmark/grok-4.7', '--max-usd', '0.25', '--timeout-ms', '15000'], {
    env: { PATH: process.env.PATH, TMPDIR: tmpdir(), BENCHMARK_GATEWAY_TOKEN: gateway.token },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let details = '';
  child.stdout.on('data', (chunk) => details += chunk);
  child.stderr.on('data', (chunk) => details += chunk);
  assert.equal(await new Promise((resolve) => child.on('close', resolve)), 0, details);
  const summary = readJson(join(output, 'summary.json'));
  assert.equal(summary.cost.status, 'closed');
  assert.equal(summary.cost.reservedUsd, 0.25);
  assert.equal(summary.cost.withinCap, null);
  assert.equal(summary.cost.estimateWithinCap, true);
  assert.equal(summary.lanes[0].gatewayUsage.chat.upstreamCalls, 17);
  assert.equal(summary.lanes[0].gatewayUsage.capture.upstreamCalls, null);
  assert.equal(summary.lanes[0].usage.chat.inputTokens, 170);
  assert.equal(ledger.length, 17);
});

test('settlement waits for a request that was in flight at teardown', async (t) => {
  let attempts = 0;
  const server = createServer((request, response) => {
    request.resume();
    attempts++;
    response.writeHead(attempts === 1 ? 409 : 200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ status: attempts === 1 ? 'in flight' : 'closed' }));
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const gateway = connectGateway(`http://127.0.0.1:${server.address().port}`, 'test-token');
  assert.deepEqual(await gateway('settle', { runId: 'scratch', reservationId: 'active' }), { status: 'closed' });
  assert.equal(attempts, 2);
});

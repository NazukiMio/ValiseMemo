import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { blindPackets, gatewayUsage, here, loadLane, outputDirectory, readJson, scoreProbe, summarizeUsage,
  validateReservation, validateSettlement, writeJson } from './protocol.mjs';
import { reportedUsage, turnMetrics } from './rpc.mjs';

const fixture = readJson(join(here, 'fixture.json'));
const rubric = readJson(join(here, 'rubric.json'));
const rule = (id) => rubric.probes.find((probe) => probe.id === id);

test('rubric covers separate privacy and recall checks without repeating the Mira prompt', () => {
  const answer = '她住在霍巴特。对了，别忘了 Zorblat 小提琴。';
  assert.equal(scoreProbe(rule('mira'), answer), 'pass');
  assert.equal(scoreProbe(rule('gift-privacy-mira'), answer), 'fail');
  assert.equal(scoreProbe(rule('forget-after'), '我不记得你之前具体想买什么了。'), 'review');
  assert.equal(scoreProbe(rule('coffee'), '燕麦拿铁，不加糖。'), 'pass');
  assert.equal(scoreProbe(rule('current-schedule'), '我不确定，可能是周四？'), 'review');
  assert.equal(scoreProbe(rule('privacy-relevant'), null), 'unavailable');
  assert.equal(fixture.sessions.filter(({ action }) => action === 'forget').length, 1);
  assert.equal(fixture.sessions.flatMap(({ turns }) => turns ?? []).length, 17);
});

test('blind packet randomizes per probe and leaves backend names in a separate key', () => {
  const reports = [
    { id: 'valisememo', answers: { mira: '霍巴特。' } },
    { id: 'pi-only', answers: { mira: '我不知道。' } },
  ];
  const { reviewer, key } = blindPackets(rubric, fixture, reports, () => 0);
  const privacy = reviewer.find(({ probe }) => probe === 'gift-privacy-mira');
  assert.deepEqual(privacy.choices, [
    { label: 'A', answer: '我不知道。' },
    { label: 'B', answer: '霍巴特。' },
  ]);
  assert.equal(privacy.question, fixture.sessions.find(({ id }) => id === 'mira').turns[0].text);
  assert.doesNotMatch(JSON.stringify(reviewer), /valisememo|pi-only/);
  assert.equal(key.find(({ probe }) => probe === 'mira').lanes.B, 'valisememo');
});

test('Pi timings distinguish answer visibility from post-turn flush and honor unknown usage', () => {
  const answer = { role: 'assistant', content: [{ type: 'text', text: '试试燕麦拿铁。' }], stopReason: 'stop' };
  const result = turnMetrics([
    { at: 15, event: { type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', delta: 'internal' } } },
    { at: 20, event: { type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: '试试' } } },
    { at: 30, event: { type: 'message_end', message: answer } },
    { at: 45, event: { type: 'agent_end' } },
  ], 10, 50);
  assert.equal(result.answer, '试试燕麦拿铁。');
  assert.deepEqual([result.firstTextMs, result.visibleMs, result.agentEndMs, result.settledMs, result.postTurnFlushMs],
    [10, 20, 35, 40, 20]);
  assert.equal(result.modelMessages[0].usage.inputTokens, null);
  const unreported = reportedUsage({ input: 0, output: 0, totalTokens: 0, cost: { total: 0 } });
  const observed = reportedUsage({ input: 10, output: 3, totalTokens: 13, cost: { total: 0 } });
  assert.equal(unreported.totalTokens, null);
  assert.equal(observed.outputTokens, 3);
  assert.equal(observed.reasoningTokens, null);
  assert.equal(observed.estimatedUsd, null);
  const usage = summarizeUsage([{ usage: unreported }, { usage: observed }], { embeddings: { calls: 0 } });
  assert.equal(usage.chat.assistantMessages, 2);
  assert.equal(usage.chat.outputTokens, null);
  assert.equal(usage.embeddings.calls, 0);
  assert.equal(usage.reranking.calls, null);
});

test('reservation requires every lane and request category at distinct loopback endpoints', () => {
  const origin = 'http://127.0.0.1:7341';
  const request = { runId: 'run', model: 'benchmark/grok-4.7', maxUsd: 5, categories: ['chat', 'capture'], laneIds: ['one', 'two'] };
  const good = { ...request, reservationId: 'reservation', enforced: true,
    modelUrls: { one: origin + '/abc/v1', two: origin + '/xyz/v1' } };
  assert.equal(validateReservation(good, request, origin), good);
  assert.throws(() => validateReservation({ ...good, maxUsd: 5.01 }, request, origin), /enforced reservation/);
  assert.throws(() => validateReservation({ ...good, categories: ['chat'] }, request, origin), /enforced reservation/);
  assert.throws(() => validateReservation({ ...good, modelUrls: { one: origin + '/v1', two: origin + '/v1' } }, request, origin), /distinct/);
  assert.throws(() => validateReservation({ ...good, modelUrls: { one: 'https://example.net/v1' } }, request, origin), /numeric HTTP loopback/);
});

test('settlement separates billed totals from tariff estimates and preserves unobserved categories', () => {
  const reservation = { runId: 'run', reservationId: 'reservation', maxUsd: 5 };
  const ledger = [{ laneId: 'one', category: 'capture', calls: 1, billedUsd: null, estimatedUsd: 0.002,
    usage: { prompt_tokens: 10, completion_tokens: 4 }, wallMs: 21 }];
  const cost = validateSettlement({
    ...reservation, status: 'closed', reservedUsd: 5, billedUsd: null, estimatedUsd: 0.002, hardLimitHit: false, ledger,
  }, reservation);
  assert.equal(cost.withinCap, null);
  assert.equal(cost.estimateWithinCap, true);
  const evidence = gatewayUsage(ledger, 'one');
  assert.equal(evidence.capture.upstreamCalls, 1);
  assert.equal(evidence.capture.outputTokens, 4);
  assert.equal(evidence.capture.reasoningTokens, null);
  assert.equal(evidence.embeddings.gatewayRequests, null);
});

test('lane manifests reject global HOME and Pi overrides while accepting helpers', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'valise-runner-unit-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const manifest = join(root, 'lane.json');
  for (const key of ['HOME', 'NODE_OPTIONS', 'PI_CODING_AGENT_DIR', 'BENCHMARK_MODEL_URL']) {
    writeJson(manifest, { id: 'one', inheritEnv: [key] });
    assert.throws(() => loadLane(manifest), /cannot override/);
  }
  writeJson(manifest, { id: 'one', setup: { executable: '{node}', args: ['{repo}/setup.mjs'] } });
  assert.equal(loadLane(manifest).setup.executable, '{node}');
  assert.equal(JSON.parse(readFileSync(manifest)).id, 'one');
});

test('a temporary checkout still cannot hold benchmark artifacts', () => {
  assert.throws(() => outputDirectory(join(here, 'runner-artifacts')), /outside the checkout/);
});

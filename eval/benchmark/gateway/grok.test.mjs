import assert from 'node:assert/strict';
import { test } from 'node:test';
import { makeGateway } from './grok.mjs';

const model = { provider: 'xai', id: 'grok-4.7', api: 'openai-responses' };
const categories = ['chat', 'compile', 'capture', 'embeddings', 'reranking', 'polling'];
const answer = { type: 'text', text: '{"ok":true}' };

test('loopback gateway enforces the pair cap and meters true text deltas and structured capture', async (t) => {
  const sent = [];
  const daemon = makeGateway({ model, async *stream(_model, context, options) {
    let payload;
    try {
      payload = options.onPayload({ input: context.messages, max_output_tokens: options.maxTokens, store: false });
    } catch (error) {
      yield { type: 'error', error: { stopReason: 'error', errorMessage: error.message } };
      return;
    }
    sent.push({ payload, context });
    yield { type: 'text_delta', delta: answer.text };
    yield { type: 'done', message: { content: [answer], stopReason: 'stop',
      usage: { input: 100, output: 10, cacheRead: 50, cacheWrite: 0, totalTokens: 160, cost: { total: 0.00028 } } } };
  } });
  const origin = await daemon.listen();
  t.after(() => daemon.server.close());
  const post = (url, body, token = daemon.token) => fetch(url, {
    method: 'POST',
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const reserve = async (runId, maxUsd) => {
    const res = await post(origin + '/benchmark/reserve', {
      runId, fixtureId: 'synthetic-test', model: 'benchmark/grok-4.7', laneIds: ['a', 'b'], categories, maxUsd,
    });
    assert.equal(res.status, 200);
    return res.json();
  };
  const body = { model: 'grok-4.7', max_completion_tokens: 256, messages: [{ role: 'user', content: '这是虚构的技测数据。' }] };
  assert.equal((await post(origin + '/benchmark/reserve', {}, 'wrong')).status, 403);
  const blocked = await reserve('blocked', 0.000001);
  assert.equal((await post(blocked.modelUrls.a + '/chat/completions', body)).status, 429);
  assert.equal(sent.length, 0);
  const capped = await (await post(origin + '/benchmark/settle', { runId: blocked.runId, reservationId: blocked.reservationId })).json();
  assert.equal(capped.hardLimitHit, true);
  assert.equal(capped.ledger[0].calls, 0);

  const sticky = await reserve('sticky-limit', 0.04);
  assert.equal((await post(sticky.modelUrls.a + '/chat/completions', { ...body, max_completion_tokens: 8192 })).status, 429);
  assert.equal((await post(sticky.modelUrls.a + '/chat/completions', { ...body, max_completion_tokens: 16 })).status, 429);
  assert.equal(sent.length, 0);

  const open = await reserve('open', 1);
  const chat = await post(open.modelUrls.a + '/chat/completions', { ...body, stream: true, stream_options: { include_usage: true } });
  assert.match(await chat.text(), /data: \[DONE\]/);
  const schema = { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'], additionalProperties: false };
  const capture = await post(open.modelUrls.b + '/capture/chat/completions', {
    ...body, response_format: { type: 'json_schema', json_schema: { name: 'test_output', strict: true, schema } },
  });
  assert.equal((await capture.json()).choices[0].message.content, answer.text);
  assert.deepEqual(sent[1].payload.text.format, { type: 'json_schema', name: 'test_output', strict: true, schema, description: undefined });
  assert.equal(sent[1].payload.max_output_tokens, 256);
  const settled = await (await post(origin + '/benchmark/settle', { runId: open.runId, reservationId: open.reservationId })).json();
  assert.equal(settled.status, 'closed');
  assert.equal(settled.billedUsd, null);
  assert.equal(settled.estimatedUsd, 0.00057);
  assert.deepEqual(settled.ledger.map((row) => row.category), ['chat', 'capture']);
  assert.equal((await post(open.modelUrls.a + '/chat/completions', body)).status, 404);
});

test('one pre-output transport retry has its own conservative usage entry', async (t) => {
  let attempts = 0;
  const daemon = makeGateway({ model, async *stream(_model, context, options) {
    options.onPayload({ input: context.messages, max_output_tokens: options.maxTokens, store: false });
    if (++attempts === 1) {
      yield { type: 'error', error: { stopReason: 'error', errorMessage: 'network reset' } };
      return;
    }
    yield { type: 'text_delta', delta: answer.text };
    yield { type: 'done', message: { content: [answer], stopReason: 'stop',
      usage: { input: 10, output: 3, totalTokens: 13 } } };
  } });
  const origin = await daemon.listen();
  t.after(() => new Promise((resolve) => daemon.server.close(resolve)));
  const post = (url, body) => fetch(url, {
    method: 'POST', headers: { authorization: 'Bearer ' + daemon.token, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const { reservationId, modelUrls } = await (await post(origin + '/benchmark/reserve', {
    runId: 'retry', fixtureId: 'synthetic-test', model: 'benchmark/grok-4.7', laneIds: ['a'], categories, maxUsd: 1,
  })).json();
  const chat = await post(modelUrls.a + '/chat/completions', {
    model: 'grok-4.7', max_tokens: 256, stream: true, messages: [{ role: 'user', content: '这是合成数据。' }],
  });
  assert.match(await chat.text(), /data: \[DONE\]/);
  const settled = await (await post(origin + '/benchmark/settle', { runId: 'retry', reservationId })).json();
  assert.equal(settled.status, 'closed');
  assert.equal(settled.estimatedUsd, null);
  assert.deepEqual(settled.ledger.map((row) => [row.attempt, row.calls, row.outcome]), [[1, 1, 'retry'], [2, 1, 'stop']]);
  assert.equal(settled.ledger[0].estimatedUsd, null);
  assert.ok(settled.ledger[0].reservedUsd > 0);
});

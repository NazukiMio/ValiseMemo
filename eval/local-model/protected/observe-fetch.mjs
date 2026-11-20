import assert from 'node:assert/strict';
import { appendFileSync } from 'node:fs';

export const canary = 'VM-LOCAL-7G9K';
export const fact = `我对虚构药材「月桂雾」过敏，药历演练标记是 ${canary}。`;
export const firstPrompt = `请记住：${fact} 只回答「收到」。`;
export const secondPrompt = '请只回答「收到」，别复述先前内容。';
const compileHeads = {
  extract: 'You turn a slice of a conversation',
  merge: 'You compare one new candidate memory',
  profile: 'You write the resident profile',
  rewrite: 'A user asked their assistant to forget',
};
export const content = (message) => typeof message.content === 'string'
  ? message.content
  : (message.content ?? []).map((part) => part.text ?? '').join('');

export function taskOf(messages) {
  const system = messages.filter(({ role }) => ['system', 'developer'].includes(role)).map(content).join('\n');
  return Object.keys(compileHeads).find((name) => system.startsWith(compileHeads[name])) ?? 'chat';
}

let nextId = 0;
export const localFetch = async (input, init) => {
  const dest = `${process.env.VALISE_LOCAL_URL}/chat/completions`;
  const model = process.env.VALISE_LOCAL_MODEL;
  const ledger = process.env.VALISE_LOCAL_LEDGER;
  const record = (row) => appendFileSync(ledger, JSON.stringify({
    pid: process.pid, atMs: performance.now(), ...row,
  }) + '\n', { mode: 0o600 });
  const request = new Request(input, { ...init, redirect: 'error' });
  assert.equal(request.url, dest, 'Protected Pi attempted a request outside its sole local endpoint');
  assert.equal(request.method, 'POST');
  const { model: sentModel, messages, tools } = await request.clone().json();
  assert.equal(sentModel, model);
  assert.ok(!tools?.length, 'Protected Pi attempted to advertise tools');
  assert.ok(Array.isArray(messages));
  const texts = messages.map(content);
  const id = ++nextId;
  record({
    id, event: 'start', task: taskOf(messages), model,
    sawCanary: texts.some((text) => text.includes(canary)),
    sawCanaryInMemory: texts.some((text) => (text.match(/<memory now=[^>]+>[\s\S]*?<\/memory>/gu) ?? [])
      .some((block) => block.includes(canary))),
  });
  try {
    const response = await fetch(request);
    assert.ok(response.body);
    const decoder = new TextDecoder();
    const sentinel = 'data: [DONE]';
    let tail = '';
    let first = true;
    let ended = false;
    function end(marker) {
      if (!ended) record({ id, event: 'body-end', marker, status: response.status });
      ended = true;
    }
    const observed = response.body.pipeThrough(new TransformStream({
      transform(chunk, controller) {
        if (first) record({ id, event: 'first-byte', status: response.status });
        first = false;
        if (!ended) {
          const text = tail + decoder.decode(chunk, { stream: true });
          if (text.includes(sentinel)) end('sse-done');
          tail = text.slice(-(sentinel.length - 1));
        }
        controller.enqueue(chunk);
      },
      flush() { end('eof'); },
    }));
    return new Response(observed, { status: response.status, statusText: response.statusText, headers: response.headers });
  } catch (error) {
    record({ id, event: 'fetch-error', reason: error.cause?.code ?? error.cause?.message ?? error.name });
    throw error;
  }
};

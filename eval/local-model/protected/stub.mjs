import { appendFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { content, canary, taskOf } from './observe-fetch.mjs';
import { loopback } from './guard.mjs';

const [port, model, mode, ledger] = process.argv.slice(2);
const gist = `用户对虚构药材「月桂雾」过敏，药历演练标记是 ${canary}`;
let nextId = 0;
const log = (row) => appendFileSync(ledger, JSON.stringify(row) + '\n', { mode: 0o600 });

function reply(task, messages) {
  const text = content(messages.at(-1));
  switch (task) {
    case 'extract': {
      if (mode === 'malformed') return 'intentionally-invalid-json';
      const hit = Array.from(text.matchAll(/^\[(r\d+)\] user\/user: (.*)$/gm)).find(([, , line]) => line.includes(canary));
      return JSON.stringify({ candidates: hit ? [{
        partition: 'user', kind: 'directive', gist, category: 'health', importance: 3,
        evidence: [hit[1]], source: 'user_stated', aliases: ['月桂雾'],
      }] : [] });
    }
    case 'merge': return JSON.stringify({ relation: 'unrelated', target: null });
    case 'profile': return JSON.stringify({ profile: gist });
    case 'rewrite': throw new Error('Unexpected rewrite in the synthetic scope');
    default: return '收到。';
  }
}

const server = createServer(async (request, response) => {
  try {
    if (request.url === '/v1/models' && request.method === 'GET') {
      return response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ data: [{ id: model }] }));
    }
    if (request.url === '/redirect-target') log({ event: 'redirect-followed' });
    if (request.url !== '/v1/chat/completions' || request.method !== 'POST') return response.writeHead(404).end();
    let body = '';
    for await (const chunk of request) {
      body += chunk;
      if (body.length > 128_000) return response.writeHead(413).end();
    }
    const payload = JSON.parse(body);
    if (payload.model !== model || !payload.stream) return response.writeHead(400).end();
    const task = taskOf(payload.messages);
    const id = `stub-${++nextId}`;
    log({ event: 'completion', id, task, model: payload.model });
    if (mode === 'redirect') {
      return response.writeHead(307, { location: `http://${loopback}:${port}/redirect-target` }).end();
    }
    const answer = reply(task, payload.messages);
    if (task === 'extract') await delay(250);
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    function chunk(choices, usage) {
      response.write('data: ' + JSON.stringify({
        id, model, object: 'chat.completion.chunk', created: 0, choices, ...(usage && { usage }),
      }) + '\n\n');
    }
    chunk([{ index: 0, delta: { role: 'assistant', content: answer }, finish_reason: null }]);
    chunk([{ index: 0, delta: {}, finish_reason: 'stop' }]);
    chunk([], { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 });
    return response.end('data: [DONE]\n\n');
  } catch {
    if (!response.headersSent) response.writeHead(400);
    response.end();
  }
});

server.requestTimeout = 5000;
server.listen({ host: loopback, port: Number(port), exclusive: true });
process.on('SIGTERM', () => server.close(() => process.exit(0)));

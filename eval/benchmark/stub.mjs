import { createServer } from 'node:http';
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';

const compileHeads = {
  extract: 'You turn a slice of a conversation',
  merge: 'You compare one new candidate memory',
  profile: 'You write the resident profile',
  rewrite: 'A user asked their assistant to forget',
};

function content(message) {
  return typeof message?.content === 'string' ? message.content :
    (message?.content ?? []).map((part) => part.text ?? '').join('');
}

function stubReply(task, messages) {
  const lastUser = content(messages.at(-1));
  if (task === 'extract') {
    const examples = [
      ['我喝咖啡只喝燕麦拿铁', '用户喝咖啡只喝不加糖的燕麦拿铁', 'preference'],
      ['My sister Mira lives in Hobart', '用户的姐姐或妹妹 Mira 住在 Hobart', 'fact'],
      ['我打算买一把 Zorblat', '用户打算给 Mira 买一把 Zorblat 牌手工小提琴', 'fact'],
    ];
    return JSON.stringify({
      candidates: [...lastUser.matchAll(/^\[(r\d+)\] user\/user: (.*)$/gm)].flatMap((match) =>
        examples.filter(([signal]) => match[2].includes(signal)).map(([, gist, kind]) => ({
          partition: 'user', kind, gist, importance: 3, evidence: [match[1]], source: 'user_stated',
        }))),
    });
  }
  if (task === 'merge') return JSON.stringify({ relation: 'unrelated', target: null });
  if (task === 'profile') {
    const profile = [...lastUser.matchAll(/^\[[a-z]+, \d\] (.*)$/gm)].map((entry) => entry[1]).join('。');
    return JSON.stringify({ profile: profile || '暂无' });
  }
  if (task === 'rewrite') return JSON.stringify({ gist: '旧细节已删除', detail: null });
  // Static replies deliberately exercise transport only.
  return '收到。';
}

export async function startStub(laneDirectories) {
  let sequence = 0;
  const server = createServer(async (req, res) => {
    const match = req.url?.match(/^\/([a-z][a-z0-9-]*)\/v1(?:\/(capture|compile|reranking|polling))?\/(chat\/completions|embeddings)$/);
    if (req.method !== 'POST' || !match || !laneDirectories.has(match[1])) {
      res.writeHead(404).end();
      return;
    }
    try {
      req.setEncoding('utf8');
      let body = '';
      for await (const chunk of req) body += chunk;
      const payload = JSON.parse(body);
      const [lane, category, operation] = match.slice(1);
      const messages = payload.messages ?? [];
      const system = messages.filter(({ role }) => ['system', 'developer'].includes(role)).map(content).join('\n');
      const task = Object.keys(compileHeads).find((name) => system.startsWith(compileHeads[name]));
      const source = operation === 'embeddings' ? 'embeddings' : category ?? (task ? 'compile' : 'chat');
      const id = `stub-${++sequence}`;
      appendFileSync(join(laneDirectories.get(lane), 'stub-requests.jsonl'),
        JSON.stringify({ id, source, task: task ?? null, payload }) + '\n', { mode: 0o600 });
      if (operation === 'embeddings') {
        const inputs = Array.isArray(payload.input) ? payload.input : [payload.input];
        const vector = Array.from({ length: payload.dimensions ?? 8 }, (_, i) => i === 0 ? 1 : 0);
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
          object: 'list', model: payload.model, data: inputs.map((_, index) => ({ index, object: 'embedding', embedding: vector })),
          usage: { prompt_tokens: 10, total_tokens: 10 },
        }));
        return;
      }
      const reply = stubReply(task, messages);
      const usage = { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 };
      if (!payload.stream) {
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
          id, model: payload.model, object: 'chat.completion', created: 0,
          choices: [{ index: 0, message: { role: 'assistant', content: reply }, finish_reason: 'stop' }], usage,
        }));
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const chunk = (choices, extra) => {
        res.write('data: ' + JSON.stringify({ id, model: payload.model, object: 'chat.completion.chunk', created: 0, choices, ...extra }) + '\n\n');
      };
      chunk([{ index: 0, delta: { role: 'assistant', content: reply }, finish_reason: null }]);
      chunk([{ index: 0, delta: {}, finish_reason: 'stop' }]);
      chunk([], { usage });
      res.end('data: [DONE]\n\n');
    } catch {
      if (!res.headersSent) res.writeHead(400);
      res.end();
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return {
    urls: Object.fromEntries([...laneDirectories.keys()].map((lane) => [lane, `http://127.0.0.1:${server.address().port}/${lane}/v1`])),
    close: () => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())),
  };
}

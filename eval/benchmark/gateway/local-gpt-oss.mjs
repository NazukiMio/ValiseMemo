import { randomBytes, timingSafeEqual } from 'node:crypto';
import { appendFileSync, writeFileSync } from 'node:fs';
import { createServer, request as httpRequest } from 'node:http';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { StringDecoder } from 'node:string_decoder';
import { loopbackUrl } from '../protocol.mjs';

export const localCaptureMaxTokens = 8192;
const maxBody = 2 * 1024 * 1024;
const compilePrefixes = [
  'You turn a slice of a conversation',
  'You compare one new candidate memory',
  'You write the resident profile',
  'A user asked their assistant to forget',
];

export function localGptOssOrigin(value) {
  const url = loopbackUrl(value);
  if (url.hostname !== '127.0.0.1' || url.pathname !== '/') {
    throw new Error('Local GPT-OSS requires an explicit 127.0.0.1 HTTP origin');
  }
  return url.origin;
}

async function readBody(stream) {
  const chunks = [];
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.length;
    if (size > maxBody) throw new Error('Oversized model body');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function classify(messages, capture) {
  if (capture) return 'capture';
  const system = messages.find(({ role }) => role === 'system' || role === 'developer');
  const content = typeof system?.content === 'string' ? system.content : system?.content?.[0]?.text;
  return typeof content === 'string' && compilePrefixes.some((prefix) => content.startsWith(prefix)) ? 'compile' : 'chat';
}

function observe(row, frame, streaming, started) {
  const validCount = (value) => Number.isSafeInteger(value) && value >= 0 ? value : undefined;
  if (frame.usage) {
    const { prompt_tokens, completion_tokens, total_tokens, completion_tokens_details } = frame.usage;
    row.usage = {
      ...row.usage,
      ...(validCount(prompt_tokens) !== undefined && { prompt_tokens }),
      ...(validCount(completion_tokens) !== undefined && { completion_tokens }),
      ...(validCount(total_tokens) !== undefined && { total_tokens }),
      ...(validCount(completion_tokens_details?.reasoning_tokens) !== undefined && {
        completion_tokens_details: { reasoning_tokens: completion_tokens_details.reasoning_tokens },
      }),
    };
  }
  for (const choice of frame.choices ?? []) {
    if ((streaming ? choice.delta : choice.message)?.content?.length) {
      row.firstMs ??= Math.round(performance.now() - started);
    }
    if (['stop', 'length', 'tool_calls', 'content_filter', 'function_call'].includes(choice.finish_reason)) {
      row.finishReason ??= choice.finish_reason;
    }
  }
}

function observeSse(row, started, sse) {
  const decoder = new StringDecoder('utf8');
  let tail = '';
  let sentinel = false;
  function consume(line) {
    if (sse.done) return;
    if (line === '' || line === '\r') {
      sse.done = sentinel;
      return;
    }
    if (/^event:\s*error\s*$/.test(line)) throw new Error('Local model streamed an error event');
    if (!line.startsWith('data:')) return;
    const data = line.slice('data:'.length).trim();
    if (sentinel) throw new Error('Invalid SSE completion sentinel');
    if (data === '[DONE]') {
      sentinel = true;
    } else if (data) {
      const frame = JSON.parse(data);
      if (frame.error) throw new Error('Local model streamed an error payload');
      observe(row, frame, true, started);
    }
  }
  return new Transform({
    transform(chunk, _encoding, callback) {
      try {
        const lines = (tail + decoder.write(chunk)).split('\n');
        tail = lines.pop();
        if (tail.length > maxBody) throw new Error('Oversized model stream frame');
        lines.forEach(consume);
        callback(null, chunk);
      } catch (error) {
        callback(error);
      }
    },
    flush(callback) {
      try {
        const remaining = tail + decoder.end();
        if (remaining) consume(remaining);
        if (sentinel && !sse.done) throw new Error('Incomplete SSE completion sentinel');
        callback();
      } catch (error) {
        callback(error);
      }
    },
  });
}

export async function startLocalGptOss({ origin, model, laneIds, ledgerPath }) {
  const endpoint = new URL('/v1/chat/completions', localGptOssOrigin(origin));
  const token = randomBytes(32).toString('hex');
  const credential = Buffer.from('Bearer ' + token);
  const rows = [];
  const pending = new Set();
  let handlerFailure;
  writeFileSync(ledgerPath, '', { flag: 'wx', mode: 0o600 });
  async function handle(req, res) {
    const match = /^\/([a-z][a-z0-9-]*)\/v1(\/capture)?\/chat\/completions$/.exec(req.url);
    const supplied = Buffer.from(req.headers.authorization ?? '');
    if (supplied.length !== credential.length || !timingSafeEqual(supplied, credential)) {
      res.writeHead(403).end();
      return;
    }
    if (req.method !== 'POST' || !match || !laneIds.includes(match[1])) {
      res.writeHead(404).end();
      return;
    }
    let payload;
    try {
      payload = JSON.parse(await readBody(req));
      if (payload?.model !== model || !Array.isArray(payload.messages) || !payload.messages.length ||
          payload.messages.some((message) => typeof message?.role !== 'string')) throw new Error();
    } catch {
      res.writeHead(400).end();
      return;
    }

    const started = performance.now();
    const streaming = payload.stream === true;
    const row = {
      laneId: match[1], category: classify(payload.messages, match[2]), model, streaming,
      calls: 0, outcome: 'error', status: null, firstMs: null, finishReason: null, usage: null,
      billedUsd: null, estimatedUsd: null,
    };
    try {
      // Leave the service's reasoning effort at its configured default for both lanes.
      delete payload.reasoning_effort;
      delete payload.reasoning;
      if (payload.max_tokens === undefined && payload.max_completion_tokens === undefined) {
        payload.max_tokens = localCaptureMaxTokens;
      }
      const body = JSON.stringify(payload);
      if (res.destroyed) throw new Error('Local relay client disconnected');
      const response = await new Promise((resolve, reject) => {
        // Direct HTTP ignores ambient proxies and does not follow redirects or forward client credentials.
        const upstream = httpRequest(endpoint, {
          method: 'POST', agent: false,
          headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
        }, resolve);
        res.once('close', () => { if (!res.writableFinished) upstream.destroy(); });
        upstream.once('error', reject);
        row.calls = 1;
        upstream.end(body);
      });
      row.status = response.statusCode;
      if (row.status !== 200) {
        response.destroy();
        throw new Error('Local model rejected the request');
      }
      if (streaming) {
        if (!response.headers['content-type']?.startsWith('text/event-stream')) {
          response.destroy();
          throw new Error('Expected a model event stream');
        }
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        const sse = { done: false };
        try {
          await pipeline(response, observeSse(row, started, sse), res);
          row.streamEnd = sse.done ? 'done' : 'eof';
        } catch (error) {
          // The OpenAI SDK cancels the HTTP reader as soon as it receives [DONE].
          // A complete terminal SSE event and finish reason precede that close.
          if (!sse.done || !row.finishReason || !['ERR_STREAM_PREMATURE_CLOSE', 'ECONNRESET', 'ABORT_ERR'].includes(error.code)) {
            throw error;
          }
          row.streamEnd = 'done-before-http-close';
        }
      } else {
        const reply = await readBody(response);
        observe(row, JSON.parse(reply), false, started);
        res.writeHead(200, { 'content-type': 'application/json' }).end(reply);
      }
      if (row.finishReason) row.outcome = row.finishReason;
    } catch {
      if (!res.headersSent && !res.destroyed) {
        res.writeHead(502, { 'content-type': 'application/json' }).end(JSON.stringify({
          error: { message: 'The loopback GPT-OSS completion failed.' },
        }));
      }
    } finally {
      row.wallMs = Math.round(performance.now() - started);
      rows.push(row);
      appendFileSync(ledgerPath, JSON.stringify(row) + '\n', { mode: 0o600 });
    }
  }
  const server = createServer((req, res) => {
    const task = handle(req, res);
    pending.add(task);
    task.then(() => pending.delete(task), (error) => {
      pending.delete(task);
      handlerFailure ??= error;
      res.destroy();
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    token, rows,
    urls: Object.fromEntries(laneIds.map((lane) => [lane, `${base}/${lane}/v1`])),
    async close() {
      const settled = Promise.allSettled(pending);
      const closed = new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
      // An incomplete lane may leave a client waiting on the upstream. Closing the
      // client socket aborts its upstream request, then the handler records the failure.
      server.closeAllConnections();
      await Promise.all([closed, settled]);
      if (handlerFailure) throw new Error('Local GPT-OSS request or ledger handling failed', { cause: handlerFailure });
    },
  };
}

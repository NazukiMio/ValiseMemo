// Benchmark-only, metered loopback adapter. Pi resolves its own existing xAI subscription.
import { createServer } from 'node:http';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const MODEL = 'grok-4.7';
const LANE_MODEL = 'benchmark/' + MODEL;
const CATEGORIES = ['chat', 'compile', 'capture', 'embeddings', 'reranking', 'polling'];
const MAX_BODY = 128 * 1024;
const MAX_OUTPUT = 8192;
// Use upper-tier xAI API prices even for a smaller prompt or cache hit when reserving.
// These are conservative API-equivalent limits for subscription requests, not billed totals.
const RESERVED_INPUT_RATE = 4;
const RESERVED_OUTPUT_RATE = 12;
const COMPILE_HEADS = [
  'You turn a slice of a conversation',
  'You compare one new candidate memory',
  'You write the resident profile',
  'A user asked their assistant to forget',
];

class GatewayError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function sendJson(res, status, value) {
  if (res.destroyed || res.writableEnded) return;
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(value));
}

function authorized(req, token) {
  const actual = Buffer.from(req.headers.authorization ?? '');
  const expected = Buffer.from('Bearer ' + token);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

async function bodyOf(req) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > MAX_BODY) throw new GatewayError(413, 'Benchmark request is too large.');
    chunks.push(chunk);
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!value || Array.isArray(value) || typeof value !== 'object') throw new Error('Invalid body');
    return value;
  } catch {
    throw new GatewayError(400, 'Expected a JSON object.');
  }
}

function messageText(content) {
  if (typeof content === 'string') return content;
  if (content === null || content === undefined) return '';
  if (Array.isArray(content) && content.every((part) => part?.type === 'text' && typeof part.text === 'string')) {
    return content.map((part) => part.text).join('\n');
  }
  throw new GatewayError(400, 'The benchmark gateway accepts text messages only.');
}

function chatContext(request, model) {
  if (!Array.isArray(request.messages) || request.messages.length === 0 || (request.n ?? 1) !== 1) {
    throw new GatewayError(400, 'Expected one completion from a non-empty message list.');
  }
  const system = [];
  const messages = [];
  const toolNames = new Map();
  for (const message of request.messages) {
    const text = messageText(message.content);
    const timestamp = Date.now();
    switch (message.role) {
      case 'system':
      case 'developer':
        system.push(text);
        break;
      case 'user':
        messages.push({ role: 'user', content: text, timestamp });
        break;
      case 'assistant': {
        const content = text ? [{ type: 'text', text }] : [];
        for (const call of message.tool_calls ?? []) {
          if (call.type !== 'function' || typeof call.id !== 'string' || typeof call.function?.name !== 'string') {
            throw new GatewayError(400, 'Malformed historical function call.');
          }
          let args;
          try {
            args = JSON.parse(call.function.arguments || '{}');
            if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('Invalid arguments');
          } catch {
            throw new GatewayError(400, 'Historical function arguments must be a JSON object.');
          }
          toolNames.set(call.id, call.function.name);
          content.push({ type: 'toolCall', id: call.id, name: call.function.name, arguments: args });
        }
        if (content.length) messages.push({
          role: 'assistant', content, timestamp, provider: model.provider, model: model.id,
          api: model.api, stopReason: (message.tool_calls?.length ? 'toolUse' : 'stop'),
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        });
        break;
      }
      case 'tool': {
        const id = message.tool_call_id;
        if (!toolNames.has(id)) throw new GatewayError(400, 'Unmatched historical tool result.');
        messages.push({ role: 'toolResult', toolCallId: id, toolName: toolNames.get(id),
          content: [{ type: 'text', text }], isError: false, timestamp });
        break;
      }
      default:
        throw new GatewayError(400, 'Unsupported message role.');
    }
  }
  const tools = (request.tools ?? []).map((tool) => {
    const spec = tool.function;
    if (tool.type !== 'function' || typeof spec?.name !== 'string') {
      throw new GatewayError(400, 'Only client-side function tools are allowed.');
    }
    return { name: spec.name, description: spec.description ?? '', parameters: spec.parameters ?? { type: 'object' } };
  });
  return { systemPrompt: system.join('\n\n'), messages, ...(tools.length && { tools }) };
}

function formatFor(value) {
  if (!value || value.type === 'text') return undefined;
  if (value.type === 'json_object') return { type: 'json_object' };
  if (value.type === 'json_schema' && typeof value.json_schema?.name === 'string' && value.json_schema.schema) {
    const { name, schema, strict, description } = value.json_schema;
    return { type: 'json_schema', name, schema, strict, description };
  }
  throw new GatewayError(400, 'Unsupported response format.');
}

function requestOptions(request, onPayload) {
  const max = request.max_completion_tokens ?? request.max_tokens ?? MAX_OUTPUT;
  if (!Number.isInteger(max) || max < 1) throw new GatewayError(400, 'Invalid output limit.');
  const format = formatFor(request.response_format);
  const choice = request.tool_choice;
  const reasoning = request.reasoning_effort ?? 'low';
  if (!['low', 'medium', 'high', 'xhigh'].includes(reasoning)) throw new GatewayError(400, 'Unsupported reasoning effort.');
  return {
    maxTokens: Math.min(MAX_OUTPUT, Math.max(16, max)),
    maxRetries: 0,
    timeoutMs: 150_000,
    transport: 'sse',
    disableContinuation: true,
    reasoning,
    ...(typeof request.temperature === 'number' && { temperature: request.temperature }),
    onPayload(payload) {
      if (format) payload.text = { ...payload.text, format };
      if (choice) payload.tool_choice = typeof choice === 'string' ? choice : {
        type: 'function', name: choice.function?.name,
      };
      return onPayload(payload);
    },
  };
}

function roundDollars(value) {
  return Math.round(value * 1e9) / 1e9;
}

function costs(usage) {
  if (!usage || !(usage.totalTokens > 0)) return { billedUsd: null, estimatedUsd: null, usage: null };
  const cached = usage.cacheRead ?? 0;
  const prompt = usage.input + cached + (usage.cacheWrite ?? 0);
  const long = prompt > 200_000 ? 2 : 1;
  return {
    billedUsd: usage.cost?.totalFromProvider ? usage.cost.total : null,
    estimatedUsd: roundDollars(((prompt - cached) * 2 + cached * 0.5 + usage.output * 6) * long / 1e6),
    usage: { prompt_tokens: prompt, completion_tokens: usage.output, total_tokens: prompt + usage.output,
      prompt_tokens_details: { cached_tokens: cached },
      ...(typeof usage.reasoning === 'number' && { completion_tokens_details: { reasoning_tokens: usage.reasoning } }) },
  };
}

function serializedTool(call) {
  return { id: call.id, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.arguments) } };
}

function failureTag(error) {
  if (error instanceof GatewayError) return error.message;
  const detail = String(error?.message ?? error ?? '');
  if (/quota|rate limit|429/i.test(detail)) return 'Provider quota or rate limit.';
  if (/auth|401|403|credential/i.test(detail)) return 'Provider authentication unavailable.';
  if (/\b(?:400|422)\b|invalid (?:request|schema)/i.test(detail)) return 'Provider rejected the request.';
  if (/abort|cancel/i.test(detail)) return 'Upstream model call cancelled.';
  if (/timeout|timed out/i.test(detail)) return 'Upstream model call timed out.';
  return 'Upstream model call failed.';
}

export function makeGateway({ model, stream, token = randomBytes(32).toString('hex'), ledgerSink = () => {} }) {
  let origin;
  const reservations = new Map();
  function reserve(request) {
    if (typeof request.runId !== 'string' || !request.runId || reservations.has(request.runId) ||
        request.model !== LANE_MODEL || typeof request.maxUsd !== 'number' || !(request.maxUsd > 0 && request.maxUsd <= 5) ||
        !Array.isArray(request.laneIds) || !request.laneIds.length || request.laneIds.length > 2 ||
        new Set(request.laneIds).size !== request.laneIds.length ||
        !request.laneIds.every((id) => typeof id === 'string' && /^[a-z][a-z0-9_-]{0,31}$/.test(id)) ||
        !Array.isArray(request.categories) || !CATEGORIES.every((category) => request.categories.includes(category))) {
      throw new GatewayError(400, 'Invalid benchmark reservation.');
    }
    const reservation = { id: randomUUID(), request, ledger: [], reserved: 0, inFlight: 0, closed: false, hardLimitHit: false };
    reservations.set(request.runId, reservation);
    return { runId: request.runId, reservationId: reservation.id, maxUsd: request.maxUsd, enforced: true,
      model: request.model, laneIds: request.laneIds, categories: CATEGORIES,
      modelUrls: Object.fromEntries(request.laneIds.map((id) => [id, origin + '/models/' + reservation.id + '/' + id + '/v1'])) };
  }

  function settle({ runId, reservationId }) {
    const entry = reservations.get(runId);
    if (!entry || entry.id !== reservationId) throw new GatewayError(404, 'Unknown benchmark reservation.');
    if (entry.inFlight) throw new GatewayError(409, 'Benchmark requests are still in flight.');
    entry.closed = true;
    const sum = (field) => entry.ledger.length && entry.ledger.every((row) => row[field] !== null)
      ? roundDollars(entry.ledger.reduce((total, row) => total + row[field], 0)) : null;
    return { runId, reservationId, status: entry.ledger.some((row) => row.outcome === 'error') ? 'failed' : 'closed',
      reservedUsd: entry.request.maxUsd, billedUsd: sum('billedUsd'), estimatedUsd: sum('estimatedUsd'),
      ledger: entry.ledger, hardLimitHit: entry.hardLimitHit, basis: 'conservative-xai-api-equivalent' };
  }

  async function complete(req, res, route, request) {
    const [, reservationId, laneId, explicitCapture] = route;
    const reservation = [...reservations.values()].find((entry) => entry.id === reservationId);
    if (!reservation || reservation.closed || !reservation.request.laneIds.includes(laneId)) {
      throw new GatewayError(404, 'No active reservation for that lane.');
    }
    if (request.model !== MODEL) throw new GatewayError(400, 'The lane must request the pinned benchmark model.');
    const context = chatContext(request, model);
    const category = explicitCapture ? 'capture' : COMPILE_HEADS.some((prefix) => context.systemPrompt.startsWith(prefix)) ? 'compile' : 'chat';
    const id = 'chatcmpl-' + randomUUID();
    const created = Math.floor(Date.now() / 1000);
    const abort = new AbortController();
    res.on('close', () => { if (!res.writableEnded) abort.abort(); });
    const streaming = request.stream === true;
    const base = { id, created, model: MODEL };
    function emit(choices, usage) {
      if (res.destroyed) return;
      if (!res.headersSent) res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      res.write('data: ' + JSON.stringify({ ...base, object: 'chat.completion.chunk', choices, ...(usage && { usage }) }) + '\n\n');
    }
    function delta(value, finish_reason = null) {
      emit([{ index: 0, delta: value, finish_reason }]);
    }

    async function attempt(number) {
      const started = performance.now();
      let reservedUsd = 0;
      let rejectedByBudget = false;
      let firstMs = null;
      let outcome = 'error';
      let result = costs(null);
      let problem = null;
      let completion;
      let toolIndex = 0;
      let sentRole = false;
      const opts = requestOptions(request, (payload) => {
        if (reservedUsd) throw new GatewayError(500, 'Unexpected duplicate upstream request.');
        if (!Number.isInteger(payload.max_output_tokens) || payload.max_output_tokens > MAX_OUTPUT || payload.store !== false) {
          throw new GatewayError(500, 'Upstream did not preserve the bounded text-request settings.');
        }
        // Include the serialized text payload and allowance for server-added wrappers.
        const inputCeiling = Buffer.byteLength(JSON.stringify(payload)) + 4096;
        const ceiling = (inputCeiling * RESERVED_INPUT_RATE + payload.max_output_tokens * RESERVED_OUTPUT_RATE) / 1e6;
        if (reservation.hardLimitHit || reservation.reserved + ceiling > reservation.request.maxUsd) {
          reservation.hardLimitHit = true;
          rejectedByBudget = true;
          throw new GatewayError(429, 'Benchmark cost limit reached.');
        }
        reservation.reserved += ceiling;
        reservedUsd = ceiling;
        return payload;
      });
      try {
        for await (const event of stream(model, context, { ...opts, signal: abort.signal })) {
          if (event.type === 'text_delta' && event.delta) {
            firstMs ??= Math.round(performance.now() - started);
            if (streaming) {
              if (!sentRole) { delta({ role: 'assistant' }); sentRole = true; }
              delta({ content: event.delta });
            }
          } else if (event.type === 'toolcall_end') {
            if (streaming) {
              if (!sentRole) { delta({ role: 'assistant' }); sentRole = true; }
              delta({ tool_calls: [{ index: toolIndex, ...serializedTool(event.toolCall) }] });
            }
            toolIndex++;
          } else if (event.type === 'done' || event.type === 'error') {
            completion = event.type === 'done' ? event.message : event.error;
          }
        }
        result = costs(completion?.usage);
        if (rejectedByBudget) throw new GatewayError(429, 'Benchmark cost limit reached.');
        if (!reservedUsd || !completion || !['stop', 'toolUse', 'length'].includes(completion.stopReason)) {
          throw new GatewayError(502, failureTag(completion?.errorMessage));
        }
        outcome = completion.stopReason;
        const finish = outcome === 'toolUse' ? 'tool_calls' : outcome;
        if (streaming) {
          if (!sentRole) delta({ role: 'assistant' });
          delta({}, finish);
          if (request.stream_options?.include_usage && result.usage) emit([], result.usage);
          res.end('data: [DONE]\n\n');
        } else {
          const content = completion.content.filter((piece) => piece.type === 'text').map((piece) => piece.text).join('');
          const tools = completion.content.filter((piece) => piece.type === 'toolCall').map(serializedTool);
          sendJson(res, 200, { ...base, object: 'chat.completion',
            choices: [{ index: 0, message: { role: 'assistant', content: content || null, ...(tools.length && { tool_calls: tools }) }, finish_reason: finish }],
            ...(result.usage && { usage: result.usage }) });
        }
      } catch (error) {
        problem = failureTag(error);
        const earlyFailure = ['Upstream model call failed.', 'Upstream model call timed out.'].includes(problem);
        if (number === 1 && earlyFailure && reservedUsd && !res.headersSent &&
            !abort.signal.aborted && firstMs === null && !toolIndex) {
          outcome = 'retry';
          return false;
        }
        if (res.headersSent && !res.destroyed) {
          res.end('data: ' + JSON.stringify({ error: { message: problem, type: 'benchmark_gateway_error' } }) + '\n\n');
        } else {
          sendJson(res, error instanceof GatewayError ? error.status : 502,
            { error: { message: problem, type: 'benchmark_gateway_error' } });
        }
      } finally {
        if (reservedUsd) {
          const observed = result.estimatedUsd === null ? reservedUsd : Math.max(result.estimatedUsd, result.billedUsd ?? 0);
          reservation.reserved += observed - reservedUsd;
        }
        const row = { laneId, category, attempt: number, outcome, problem, firstMs, wallMs: Math.round(performance.now() - started),
          calls: Number(reservedUsd > 0), reservedUsd: roundDollars(reservedUsd), ...result };
        reservation.ledger.push(row);
        ledgerSink({ runId: reservation.request.runId, reservationId, ...row });
      }
      return true;
    }

    reservation.inFlight++;
    try {
      if (!await attempt(1)) await attempt(2);
    } finally {
      reservation.inFlight--;
    }
  }

  const server = createServer(async (req, res) => {
    try {
      if (req.method !== 'POST' || !authorized(req, token)) throw new GatewayError(403, 'Benchmark gateway authorization required.');
      const path = new URL(req.url, 'http://127.0.0.1').pathname;
      const request = await bodyOf(req);
      if (path === '/benchmark/reserve') return sendJson(res, 200, reserve(request));
      if (path === '/benchmark/settle') return sendJson(res, 200, settle(request));
      const route = /^\/models\/([a-z0-9-]+)\/([a-z0-9_-]+)\/v1(\/capture)?\/chat\/completions$/.exec(path);
      if (!route) throw new GatewayError(404, 'Unsupported benchmark endpoint.');
      await complete(req, res, route, request);
    } catch (error) {
      sendJson(res, error instanceof GatewayError ? error.status : 500, { error: { message: failureTag(error), type: 'benchmark_gateway_error' } });
    }
  });

  return { token, server, listen: async () => {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    origin = 'http://127.0.0.1:' + server.address().port;
    return origin;
  } };
}

async function main() {
  const { ModelRuntime, getAgentDir } = await import('../../harnesses/pi/node_modules/@earendil-works/pi-coding-agent/dist/index.js');
  const { ReadOnlyAuthStorage } = await import('../../harnesses/pi/node_modules/@earendil-works/pi-coding-agent/dist/core/auth-storage.js');
  const runtime = await ModelRuntime.create({
    credentials: new ReadOnlyAuthStorage(join(getAgentDir(), 'auth.json')),
    modelsPath: null,
    allowModelNetwork: false,
    refreshOnCreate: false,
  });
  const model = runtime.getModel('xai', MODEL);
  const auth = await runtime.checkAuth('xai');
  if (!model || model.api !== 'openai-responses' || !auth) {
    throw new Error('Pinned xAI model or existing Pi authentication is unavailable.');
  }
  if (process.argv[2] === '--check') {
    console.log(JSON.stringify({ model: LANE_MODEL, upstream: 'xai/' + MODEL, subscription: auth.type === 'oauth' }));
    return;
  }
  const ready = process.argv[2];
  const ledger = process.argv[3];
  if (!ready || !ledger) throw new Error('Usage: node grok.mjs <private ready JSON path> <private ledger JSONL path>');
  writeFileSync(ledger, '', { flag: 'wx', mode: 0o600 });
  const gateway = makeGateway({ model, stream: runtime.streamSimple.bind(runtime),
    ledgerSink: (row) => writeFileSync(ledger, JSON.stringify(row) + '\n', { flag: 'a', mode: 0o600 }) });
  const origin = await gateway.listen();
  try {
    writeFileSync(ready, JSON.stringify({ origin, token: gateway.token, model: LANE_MODEL }) + '\n', { flag: 'wx', mode: 0o600 });
  } catch (error) {
    gateway.server.close();
    throw error;
  }
  console.log('Benchmark gateway listening on loopback.');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(failureTag(error));
    process.exitCode = 1;
  });
}

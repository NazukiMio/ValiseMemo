// Model chain: qwen free -> Alibaba -> Grok (cost-capped gateway). Keys are read from the environment by the
// caller and live only in provider objects; nothing here logs, stores or echoes a credential, a request or a reply.
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { currentQuestion, summarizeCalls } from './calllog.mjs';
import { httpFetch } from './transport.mjs';

export class ProviderError extends Error {
  name = 'ProviderError';
  constructor(kind, status, retryAfterMs = null, usage = null) {
    super(`provider ${kind}${status ? ` ${status}` : ''}`);
    this.usage = usage; // token counts the server reported, when the call got that far
    this.kind = kind; // http | timeout | network | reply | empty_content
    this.status = status ?? null;
    this.retryAfterMs = retryAfterMs;
  }
  get transient() {
    return this.kind === 'timeout' || this.kind === 'network' || (this.kind === 'http' && (this.status === 429 || this.status >= 500));
  }
}
export class ChainExhausted extends Error {
  name = 'ChainExhausted';
}
export class JudgeFailed extends Error {
  name = 'JudgeFailed';
}
export class RunHalted extends Error {
  name = 'RunHalted';
}

/** Retry-After as milliseconds (seconds or an HTTP date); null when absent or unreadable. */
function retryAfter(res) {
  const raw = res.headers?.get?.('retry-after');
  if (!raw) return null;
  const secs = Number(raw);
  if (Number.isFinite(secs)) return Math.max(0, secs * 1000);
  const at = Date.parse(raw);
  return Number.isNaN(at) ? null : Math.max(0, at - Date.now());
}

export function parseJsonReply(text) {
  const t = String(text).trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  try {
    return JSON.parse(t);
  } catch {
    throw new ProviderError('reply');
  }
}

const RESERVED_BODY_KEYS = ['model', 'messages', 'stream'];

/** Validate one extra-body value: a JSON object that does not override model, messages or stream. */
export function checkExtraBody(value, where = 'extra body') {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${where} must be a JSON object.`);
  for (const k of RESERVED_BODY_KEYS) if (k in value) throw new Error(`${where} may not set "${k}".`);
  return value;
}

/**
 * `--extra-body` values (`name=<json>` for one provider, bare `<json>` for all) over per-provider env values.
 * Returns { providerName: object } for the given provider names; throws before any call on bad input.
 */
export function resolveExtraBodies(names, specs = [], env = process.env, prefixes = { qwen: 'LME_QWEN', alibaba: 'LME_ALIBABA' }) {
  const out = {};
  const parse = (text, where) => {
    let v;
    try {
      v = JSON.parse(text);
    } catch {
      throw new Error(`${where} is not valid JSON.`);
    }
    return checkExtraBody(v, where);
  };
  for (const n of names) {
    const raw = prefixes[n] && env[`${prefixes[n]}_EXTRA_BODY`];
    if (raw) out[n] = parse(raw, `${prefixes[n]}_EXTRA_BODY`);
  }
  for (const spec of specs) {
    const m = /^([a-z][a-z0-9_-]*)=([\s\S]*)$/.exec(spec);
    const target = m ? m[1] : null;
    const text = m ? m[2] : spec;
    if (target && !names.includes(target)) throw new Error(`--extra-body names provider ${target}, which is not in the chain (${names.join(',')}).`);
    const v = parse(text, '--extra-body');
    for (const n of target ? [target] : names) out[n] = v;
  }
  return out;
}

/** Short stable id of an extra body; part of the compile cache namespace so thinking-on and thinking-off never share entries. */
export function extraBodyTag(obj) {
  const canon = (v) => (Array.isArray(v) ? v.map(canon) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canon(v[k])])) : v);
  return createHash('sha256').update(JSON.stringify(canon(obj))).digest('hex').slice(0, 8);
}

/** OpenAI-compatible chat provider. `model` serves cheap tier, `mainModel` the main tier. */
export class ChatProvider {
  constructor({ name, baseUrl, apiKey, model, mainModel, fetchImpl, timeoutMs = 120_000, extraHeaders = {}, extraBody = null }) {
    this.name = name;
    this.extraBody = extraBody ? checkExtraBody(extraBody, `extra body for ${name}`) : null;
    this.model = model;
    this.mainModel = mainModel ?? model;
    Object.defineProperty(this, '_cfg', { value: { baseUrl, apiKey, fetchImpl, timeoutMs, extraHeaders }, enumerable: false });
  }

  async chat({ system, user, tier = 'cheap', json = false }) {
    const { baseUrl, apiKey, fetchImpl, timeoutMs, extraHeaders } = this._cfg;
    let res;
    try {
      res = await (fetchImpl ?? httpFetch)(`${baseUrl.replace(/\/$/, '')}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}`, ...extraHeaders },
        signal: AbortSignal.timeout(timeoutMs),
        body: JSON.stringify({
          temperature: 0,
          ...(json && { response_format: { type: 'json_object' } }),
          ...this.extraBody, // may override the defaults above, never model, messages or stream
          model: tier === 'main' ? this.mainModel : this.model,
          messages: [...(system ? [{ role: 'system', content: system }] : []), { role: 'user', content: user }],
        }),
      });
    } catch (err) {
      throw new ProviderError(err?.name === 'TimeoutError' || err?.name === 'AbortError' ? 'timeout' : 'network');
    }
    if (!res.ok) throw new ProviderError('http', res.status, retryAfter(res));
    let body;
    try {
      body = await res.json();
    } catch {
      throw new ProviderError('reply');
    }
    const message = body?.choices?.[0]?.message;
    const u = body?.usage ?? {};
    const usage = { input: u.prompt_tokens ?? null, output: u.completion_tokens ?? null, reasoning: u.completion_tokens_details?.reasoning_tokens ?? null };
    const text = message?.content;
    if (typeof text !== 'string') throw new ProviderError('reply', null, null, usage);
    // A thinking model can spend its whole budget on reasoning_content and return no content: a failed call, not an empty answer.
    if (!text.trim()) throw new ProviderError('empty_content', null, null, usage);
    return { text, usage, cost: typeof u.cost === 'number' ? u.cost : null };
  }
}

/** Providers from the environment. Names are the documented placeholders (README.md). Missing ones are skipped. */
export function providersFromEnv(env = process.env, fetchImpl, { timeoutMs, extraBodies = {} } = {}) {
  const out = [];
  const add = (name, prefix, defaultModel) => {
    const baseUrl = env[`${prefix}_BASE_URL`];
    const apiKey = env[`${prefix}_API_KEY`];
    const model = env[`${prefix}_MODEL`] || defaultModel;
    if (baseUrl && apiKey && model) out.push(new ChatProvider({ name, baseUrl, apiKey, model, mainModel: env[`${prefix}_MODEL_MAIN`] || model, ...(fetchImpl && { fetchImpl }), ...(timeoutMs && { timeoutMs }), ...(extraBodies[name] && { extraBody: extraBodies[name] }) }));
  };
  add('qwen', 'LME_QWEN', 'qwen/qwen4-max:free');
  add('alibaba', 'LME_ALIBABA', undefined);
  return out;
}

const GATEWAY_CATEGORIES = ['chat', 'compile', 'capture', 'embeddings', 'reranking', 'polling'];
/**
 * Grok through eval/benchmark/gateway/grok.mjs. The ready file (path from LME_GROK_READY, written by the
 * gateway) holds origin and token; they stay in memory. Reserves once with maxUsd; settle() returns the ledger totals.
 * Shapes follow grok.mjs reserve/settle; not exercised against a live gateway in this task.
 */
export async function grokProvider({ readyPath, maxUsd, runId, fetchImpl = fetch }) {
  const ready = JSON.parse(readFileSync(readyPath, 'utf8'));
  const post = async (path, body) => {
    const res = await fetchImpl(`${ready.origin}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${ready.token}` },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new ProviderError('http', res.status);
    return res.json();
  };
  const lane = 'lme';
  const reservation = await post('/benchmark/reserve', { runId, model: ready.model, maxUsd, laneIds: [lane], categories: GATEWAY_CATEGORIES });
  const provider = new ChatProvider({ name: 'grok', baseUrl: reservation.modelUrls[lane], apiKey: ready.token, model: ready.model, fetchImpl });
  return {
    provider,
    async settle() {
      const s = await post('/benchmark/settle', { runId, reservationId: reservation.reservationId });
      return { status: s.status, reservedUsd: s.reservedUsd, billedUsd: s.billedUsd, estimatedUsd: s.estimatedUsd, hardLimitHit: s.hardLimitHit, basis: s.basis };
    },
  };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Tries providers in order. Transient failures (429, 5xx, timeout, network) back off and retry up to `attempts` times on
 * the same provider (Retry-After honoured, capped by maxBackoffMs); then the provider is abandoned for the rest of the
 * run and the chain moves on. The abandonment is shared by all concurrent questions and only moves forward.
 * Every call, retry and switch goes to `onRecord(event, record)` as it happens. Judge calls never switch.
 */
export class ChainClient {
  constructor({ providers, judgeProvider, backoffMs = 500, maxBackoffMs = 30_000, attempts = 3, random = Math.random, onRecord, now = () => performance.now() }) {
    if (!providers.length) throw new Error('No model provider configured (see README.md for LME_* variables).');
    this.providers = providers;
    this.judgeProvider = judgeProvider ?? providers[0].name;
    if (!providers.some((p) => p.name === this.judgeProvider)) throw new Error(`Judge provider ${this.judgeProvider} is not configured.`);
    this.backoffMs = backoffMs;
    this.maxBackoffMs = maxBackoffMs;
    this.attempts = attempts;
    this.random = random;
    this.onRecord = onRecord;
    this.now = now;
    this.start = 0;
    this.calls = [];
    this.retries = [];
    this.switches = [];
    this.halted = null;
  }

  /** Stop the run: every later call fails with RunHalted so in-flight questions end at their next model call. */
  halt(reason) {
    this.halted ??= new RunHalted(reason);
  }

  #emit(event, rec) {
    this.onRecord?.(event, rec);
  }

  async #attempt(provider, task, args) {
    if (this.halted) throw this.halted;
    const t0 = this.now();
    const at = new Date().toISOString();
    const question_id = currentQuestion();
    try {
      const r = await provider.chat(args);
      const rec = { at, question_id, task, provider: provider.name, model: args.tier === 'main' ? provider.mainModel : provider.model, ms: Math.round(this.now() - t0), tokens: r.usage, cost: r.cost, outcome: 'ok' };
      this.calls.push(rec);
      this.#emit('call', rec);
      return r;
    } catch (err) {
      const e = err instanceof ProviderError ? err : new ProviderError('network');
      const rec = { at, question_id, task, provider: provider.name, model: provider.model, ms: Math.round(this.now() - t0), tokens: e.usage ?? null, cost: null, outcome: `error:${e.kind}${e.status ? `:${e.status}` : ''}` };
      this.calls.push(rec);
      this.#emit('call', rec);
      throw e;
    }
  }

  #wait(i, err) {
    if (!this.backoffMs) return 0;
    const exp = Math.min(this.maxBackoffMs, this.backoffMs * 2 ** i);
    const jittered = exp * (0.5 + this.random() / 2);
    return Math.round(Math.min(this.maxBackoffMs, Math.max(jittered, err.retryAfterMs ?? 0)));
  }

  async #tryProvider(provider, task, args, parse) {
    let last;
    for (let i = 0; i < this.attempts; i++) {
      try {
        const r = await this.#attempt(provider, task, args);
        return parse ? parse(r.text) : r.text;
      } catch (err) {
        last = err;
        if (err instanceof RunHalted || (!err.transient && err.kind !== 'reply' && err.kind !== 'empty_content')) break;
        if (i + 1 >= this.attempts) break;
        const wait_ms = this.#wait(i, err);
        const rec = { at: new Date().toISOString(), question_id: currentQuestion(), task, provider: provider.name, attempt: i + 1, reason: `${err.kind}${err.status ? ` ${err.status}` : ''}`, wait_ms };
        this.retries.push(rec);
        this.#emit('retry', rec);
        if (wait_ms) await sleep(wait_ms);
      }
    }
    throw last;
  }

  async #chain(task, args, parse) {
    let last;
    for (let i = this.start; i < this.providers.length; i++) {
      if (i < this.start) continue; // another question already abandoned this provider
      try {
        return await this.#tryProvider(this.providers[i], task, args, parse);
      } catch (err) {
        if (err instanceof RunHalted) throw err;
        last = err;
        const next = this.providers[i + 1];
        if (next && this.start <= i) {
          const rec = { at: new Date().toISOString(), question_id: currentQuestion(), at_call: this.calls.length, task, from: this.providers[i].name, to: next.name, reason: `${err.kind}${err.status ? ` ${err.status}` : ''}` };
          this.switches.push(rec);
          this.start = i + 1;
          this.#emit('switch', rec);
        }
      }
    }
    throw new ChainExhausted(`All providers failed for ${task} (last: ${last?.message}).`);
  }

  /** ModelClient for compile. */
  async complete(req) {
    return this.#chain('compile', { system: req.system, user: req.user, tier: req.tier, json: true }, parseJsonReply);
  }

  /** Free-text call for answer. Judge calls go through judge(). */
  async answer({ system, user }) {
    return this.#chain('answer', { system, user, tier: 'main' });
  }

  /** Fixed-provider judge call: no switching. */
  async judge({ system, user }) {
    const provider = this.providers.find((p) => p.name === this.judgeProvider);
    try {
      return await this.#tryProvider(provider, 'judge', { system, user, tier: 'main' });
    } catch (err) {
      if (err instanceof RunHalted) throw err;
      throw new JudgeFailed(`Judge provider ${provider.name} failed (${err.message}); the judge is fixed for a run.`);
    }
  }

  summary() {
    const s = summarizeCalls([...this.calls.map((c) => ({ event: 'call', ...c })), ...this.switches.map((c) => ({ event: 'switch', ...c })), ...this.retries.map((c) => ({ event: 'retry', ...c }))]);
    return { ...s, judgeProvider: this.judgeProvider };
  }
}

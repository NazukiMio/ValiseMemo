// Model chain: qwen free -> Alibaba -> Grok (cost-capped gateway). Keys are read from the environment by the
// caller and live only in provider objects; nothing here logs, stores or echoes a credential, a request or a reply.
import { readFileSync } from 'node:fs';

export class ProviderError extends Error {
  name = 'ProviderError';
  constructor(kind, status) {
    super(`provider ${kind}${status ? ` ${status}` : ''}`);
    this.kind = kind; // http | timeout | network | reply
    this.status = status ?? null;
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

export function parseJsonReply(text) {
  const t = String(text).trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  try {
    return JSON.parse(t);
  } catch {
    throw new ProviderError('reply');
  }
}

/** OpenAI-compatible chat provider. `model` serves cheap tier, `mainModel` the main tier. */
export class ChatProvider {
  constructor({ name, baseUrl, apiKey, model, mainModel, fetchImpl, timeoutMs = 120_000, extraHeaders = {} }) {
    this.name = name;
    this.model = model;
    this.mainModel = mainModel ?? model;
    Object.defineProperty(this, '_cfg', { value: { baseUrl, apiKey, fetchImpl, timeoutMs, extraHeaders }, enumerable: false });
  }

  async chat({ system, user, tier = 'cheap', json = false }) {
    const { baseUrl, apiKey, fetchImpl, timeoutMs, extraHeaders } = this._cfg;
    let res;
    try {
      res = await (fetchImpl ?? fetch)(`${baseUrl.replace(/\/$/, '')}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}`, ...extraHeaders },
        signal: AbortSignal.timeout(timeoutMs),
        body: JSON.stringify({
          model: tier === 'main' ? this.mainModel : this.model,
          temperature: 0,
          ...(json && { response_format: { type: 'json_object' } }),
          messages: [...(system ? [{ role: 'system', content: system }] : []), { role: 'user', content: user }],
        }),
      });
    } catch (err) {
      throw new ProviderError(err?.name === 'TimeoutError' || err?.name === 'AbortError' ? 'timeout' : 'network');
    }
    if (!res.ok) throw new ProviderError('http', res.status);
    let body;
    try {
      body = await res.json();
    } catch {
      throw new ProviderError('reply');
    }
    const text = body?.choices?.[0]?.message?.content;
    if (typeof text !== 'string') throw new ProviderError('reply');
    const u = body.usage ?? {};
    return { text, usage: { input: u.prompt_tokens ?? null, output: u.completion_tokens ?? null }, cost: typeof u.cost === 'number' ? u.cost : null };
  }
}

/** Providers from the environment. Names are the documented placeholders (README.md). Missing ones are skipped. */
export function providersFromEnv(env = process.env, fetchImpl) {
  const out = [];
  const add = (name, prefix, defaultModel) => {
    const baseUrl = env[`${prefix}_BASE_URL`];
    const apiKey = env[`${prefix}_API_KEY`];
    const model = env[`${prefix}_MODEL`] || defaultModel;
    if (baseUrl && apiKey && model) out.push(new ChatProvider({ name, baseUrl, apiKey, model, mainModel: env[`${prefix}_MODEL_MAIN`] || model, ...(fetchImpl && { fetchImpl }) }));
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
 * Tries providers in order. A provider that fails an attempt (and its one retry when transient) is abandoned for the
 * rest of the run: the chain moves on and records the switch. Judge calls never switch: they use one provider.
 */
export class ChainClient {
  constructor({ providers, judgeProvider, backoffMs = 500, now = () => performance.now() }) {
    if (!providers.length) throw new Error('No model provider configured (see README.md for LME_* variables).');
    this.providers = providers;
    this.judgeProvider = judgeProvider ?? providers[0].name;
    if (!providers.some((p) => p.name === this.judgeProvider)) throw new Error(`Judge provider ${this.judgeProvider} is not configured.`);
    this.backoffMs = backoffMs;
    this.now = now;
    this.start = 0;
    this.calls = [];
    this.switches = [];
  }

  async #attempt(provider, task, args) {
    const t0 = this.now();
    try {
      const r = await provider.chat(args);
      this.calls.push({ task, provider: provider.name, model: args.tier === 'main' ? provider.mainModel : provider.model, ms: Math.round(this.now() - t0), tokens: r.usage, cost: r.cost, outcome: 'ok' });
      return r;
    } catch (err) {
      const e = err instanceof ProviderError ? err : new ProviderError('network');
      this.calls.push({ task, provider: provider.name, model: provider.model, ms: Math.round(this.now() - t0), tokens: null, cost: null, outcome: `error:${e.kind}${e.status ? `:${e.status}` : ''}` });
      throw e;
    }
  }

  async #tryProvider(provider, task, args, parse) {
    let last;
    for (let i = 0; i < 2; i++) {
      try {
        const r = await this.#attempt(provider, task, args);
        return parse ? parse(r.text) : r.text;
      } catch (err) {
        last = err;
        if (!err.transient && err.kind !== 'reply') break;
        if (this.backoffMs) await sleep(this.backoffMs * (i + 1));
      }
    }
    throw last;
  }

  async #chain(task, args, parse) {
    let last;
    for (let i = this.start; i < this.providers.length; i++) {
      try {
        return await this.#tryProvider(this.providers[i], task, args, parse);
      } catch (err) {
        last = err;
        const next = this.providers[i + 1];
        if (next) {
          this.switches.push({ at_call: this.calls.length, task, from: this.providers[i].name, to: next.name, reason: `${err.kind}${err.status ? ` ${err.status}` : ''}` });
          this.start = i + 1;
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
      throw new JudgeFailed(`Judge provider ${provider.name} failed (${err.message}); the judge is fixed for a run.`);
    }
  }

  summary() {
    const by = {};
    for (const c of this.calls) {
      const k = `${c.task}|${c.provider}|${c.model}`;
      const r = (by[k] ??= { task: c.task, provider: c.provider, model: c.model, calls: 0, errors: 0, ms: 0, input: 0, output: 0, cost: 0, costKnown: true });
      r.calls++;
      if (c.outcome !== 'ok') r.errors++;
      r.ms += c.ms;
      r.input += c.tokens?.input ?? 0;
      r.output += c.tokens?.output ?? 0;
      if (c.cost === null) r.costKnown = false;
      else r.cost += c.cost;
    }
    return { rows: Object.values(by), switches: this.switches, judgeProvider: this.judgeProvider, totalCalls: this.calls.length };
  }
}

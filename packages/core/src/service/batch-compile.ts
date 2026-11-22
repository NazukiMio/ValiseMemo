// The one compile path (docs/09 §9.10) outside Hermes: the batch driver and the model call, ported 1:1 from the
// Hermes plugin so memory behavior does not change.
//   - route rules:     packages/hermes/__init__.py `_compile_route`
//   - model call:      packages/hermes/__init__.py `_compile_json`
//   - retry schedule:  packages/hermes/__init__.py `_Worker.schedule` / `_compile`
//   - paging:          packages/hermes/worker.ts `prepare` / `apply`
// `prepareExperienceBatch` / `applyExperienceBatch` (compile/experience.ts) are used unchanged.

import { applyExperienceBatch, pendingExperienceUserTurns, prepareExperienceBatch, type PreparedExperienceBatch } from '../compile/experience.ts';
import { type Db, setFlag } from '../store/db.ts';
import type { ModelLocation, RetrieveConfig } from '../retrieve/config.ts';
import type { CompileRouteConfig } from './config.ts';

export const COMPILE_STATE_FLAG = 'service_compile_state';

export interface CompileRoute {
  base_url: string;
  model: string;
  key: string;
  location: ModelLocation;
  /** Seconds. */
  timeout: number;
  delay: number;
  attempts: number;
  retry_delay: number;
}

const LOOPBACK = new Set(['127.0.0.1', '::1', '[::1]', 'localhost']);
const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
const num = (v: unknown, d: number) => (v === undefined || v === null ? d : Number(v));

/** Same acceptance rules as Hermes `_compile_route`; null means compile stays off. Never returns a key to print. */
export function compileRoute(cfg: CompileRouteConfig | undefined, env: Record<string, string | undefined>): CompileRoute | null {
  const route = cfg ?? {};
  let parsed: URL;
  try {
    parsed = new URL(String(route.base_url ?? ''));
  } catch {
    return null;
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) return null;
  const host = parsed.hostname;
  const loopback = LOOPBACK.has(host);
  if (!host || !(parsed.protocol === 'https:' || (loopback && parsed.protocol === 'http:'))) return null;
  const model = route.model;
  const keyName = route.api_key_env;
  const key = typeof keyName === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(keyName) ? (env[keyName] ?? '').trim() : '';
  if (typeof model !== 'string' || !model.trim() || !key) return null;
  return {
    base_url: String(route.base_url), model, key,
    location: loopback ? 'local' : 'cloud',
    timeout: clamp(num(route.timeout_seconds, 120), 1, 600),
    delay: Math.max(0, num(route.delay_seconds, 30)),
    attempts: clamp(Math.trunc(num(route.retry_attempts, 3)), 1, 6),
    retry_delay: clamp(num(route.retry_delay_seconds, 5), 0.05, 60),
  };
}

export class IncompleteBatchResponse extends Error {
  override name = 'ValueError';
  constructor() {
    super('Incomplete batch response');
  }
}

export class CompileHttpError extends Error {
  override name = 'APIStatusError';
  readonly status: number;
  constructor(status: number) {
    super(`compile model HTTP ${status}`);
    this.status = status;
  }
}

/** The request body Hermes sends through the OpenAI SDK: no temperature, reasoning_effort high, JSON object output. */
export function batchRequestBody(route: Pick<CompileRoute, 'model'>, request: { system: string; user: string }) {
  return {
    model: route.model,
    reasoning_effort: 'high',
    response_format: { type: 'json_object' },
    messages: [
      { role: 'system', content: request.system },
      { role: 'user', content: request.user },
    ],
  };
}

/** One model call (Hermes `_compile_json`): no redirects, no SDK retries, finish_reason must be "stop". */
export async function compileJson(route: CompileRoute, request: { system: string; user: string }, fetchImpl: typeof fetch = fetch): Promise<unknown> {
  // The OpenAI SDK joins base_url and the path with exactly one slash.
  const url = `${route.base_url.replace(/\/+$/, '')}/chat/completions`;
  const res = await fetchImpl(url, {
    method: 'POST',
    redirect: 'error',
    headers: { 'content-type': 'application/json', accept: 'application/json', authorization: `Bearer ${route.key}` },
    body: JSON.stringify(batchRequestBody(route, request)),
    signal: AbortSignal.timeout(route.timeout * 1000),
  });
  if (!res.ok) throw new CompileHttpError(res.status);
  const body = (await res.json()) as { choices?: { finish_reason?: string; message?: { content?: string | null } }[] };
  const choice = body.choices?.[0];
  if (!choice || choice.finish_reason !== 'stop' || !choice.message?.content) throw new IncompleteBatchResponse();
  return JSON.parse(choice.message.content);
}

export interface CompileStateRecord {
  state: 'idle' | 'running' | 'retrying' | 'failed' | 'disabled';
  attempts: number;
  error?: string;
  ts?: number;
}

export interface BatchDriverOptions {
  route: CompileRoute | null;
  retrieveConfig: Partial<RetrieveConfig>;
  minTurns: number;
  fetchImpl?: typeof fetch;
  now?: () => number;
  /** Timer seam for tests. */
  setTimer?: (fn: () => void, ms: number) => { cancel(): void };
}

/**
 * Hermes worker `prepare` / `apply` plus the Python scheduler, in one place. One compile at a time; a request
 * while running sets `reschedule`, as in Hermes.
 */
export class BatchDriver {
  readonly #db: Db;
  readonly #o: BatchDriverOptions;
  #pending: PreparedExperienceBatch | null = null;
  #timer: { cancel(): void } | null = null;
  #serial = 0;
  #running: Promise<void> | null = null;
  #reschedule = false;
  #force = false;
  #retryAttempt = 0;
  #stopped = false;

  constructor(db: Db, opts: BatchDriverOptions) {
    this.#db = db;
    this.#o = opts;
    if (!opts.route) this.#state({ state: 'disabled', attempts: 0 });
  }

  get enabled(): boolean {
    return !!this.#o.route;
  }

  get busy(): boolean {
    return !!this.#running || !!this.#timer;
  }

  /** The current compile, if any (tests and shutdown). */
  get running(): Promise<void> | null {
    return this.#running;
  }

  #state(s: CompileStateRecord): void {
    try {
      setFlag(this.#db, COMPILE_STATE_FLAG, JSON.stringify({ ...s, ts: Math.floor((this.#o.now?.() ?? Date.now()) / 1000) }));
    } catch {
      // The store is gone; nothing to record.
    }
  }

  #compileConfig(): Partial<RetrieveConfig> {
    return { ...this.#o.retrieveConfig, model_location: this.#o.route?.location ?? 'cloud' };
  }

  /** Hermes worker.ts `prepare`. */
  prepare(force = false): { system: string; user: string } | { advance: true } | null {
    const config = this.#compileConfig();
    const ready = force || pendingExperienceUserTurns(this.#db, config) >= this.#o.minTurns;
    for (let page = 0; page < 16; page++) {
      const batch = prepareExperienceBatch(this.#db, { config });
      this.#pending = batch;
      if (!batch) return null;
      if (batch.rewrites.length || (ready && batch.records.length)) return batch.request;
      if (batch.records.length) return null;
      this.apply({ changes: [] });
    }
    return { advance: true };
  }

  /** Hermes worker.ts `apply`. */
  apply(reply: unknown) {
    const batch = this.#pending;
    this.#pending = null;
    if (!batch) throw new Error('Compile batch was not prepared');
    return applyExperienceBatch(this.#db, batch, reply);
  }

  #arm(delaySeconds: number): void {
    this.#timer?.cancel();
    const serial = ++this.#serial;
    const set = this.#o.setTimer ?? ((fn, ms) => {
      const t = setTimeout(fn, ms);
      t.unref?.();
      return { cancel: () => clearTimeout(t) };
    });
    this.#timer = set(() => void this.#compile(serial), Math.round(delaySeconds * 1000));
  }

  /** Hermes `schedule`: a forced batch skips the pending-turns threshold; the timer delay is the route's delay. */
  schedule({ force = false, immediate = false }: { force?: boolean; immediate?: boolean } = {}): void {
    const route = this.#o.route;
    if (!route || this.#stopped) return;
    this.#force ||= force;
    if (this.#running) {
      this.#reschedule = true;
      return;
    }
    if (!this.#timer || !this.#retryAttempt) this.#arm(immediate ? 0 : route.delay);
  }

  /** Hermes `defer`: user activity pushes a waiting (non-retry) batch back. */
  defer(): void {
    if (this.#timer && !this.#retryAttempt) {
      this.#serial++;
      this.#timer.cancel();
      this.#timer = null;
    }
  }

  shutdown(): void {
    this.#stopped = true;
    this.#timer?.cancel();
    this.#timer = null;
  }

  #compile(serial: number): Promise<void> {
    if (this.#stopped || serial !== this.#serial) return Promise.resolve();
    const route = this.#o.route!;
    this.#timer = null;
    const force = this.#force;
    this.#force = false;
    const attempt = this.#retryAttempt + 1;
    const run = (async () => {
      await null; // let `#running` be set before a synchronous path reaches `finally`
      let advance = false;
      let error: string | null = null;
      try {
        const request = this.prepare(force);
        advance = !!request && 'advance' in request;
        if (request && !advance) {
          this.#state({ state: 'running', attempts: attempt });
          const reply = await compileJson(route, request as { system: string; user: string }, this.#o.fetchImpl);
          this.apply(reply);
          advance = true;
        }
        if (!request) this.#state({ state: 'idle', attempts: 0 });
      } catch (exc) {
        this.#pending = null;
        const name = exc instanceof Error ? exc.name : 'Error';
        error = /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) ? name : 'Error';
      } finally {
        const retry = !!error && attempt < route.attempts;
        if (error) this.#state({ state: retry ? 'retrying' : 'failed', attempts: attempt, error });
        this.#running = null;
        const reschedule = this.#reschedule;
        this.#reschedule = false;
        this.#retryAttempt = retry ? attempt : 0;
        if (!this.#stopped && retry) {
          this.#force ||= force;
          this.#arm(Math.min(60, route.retry_delay * 2 ** (attempt - 1)));
        } else if (!this.#stopped && !error && (advance || reschedule)) {
          this.#force ||= advance;
          this.#arm(reschedule ? route.delay : 0);
        }
      }
    })();
    this.#running = run;
    return run;
  }

  /** Run one scheduled step now (tests): arms with no delay and waits for it. */
  async runNow(force = true): Promise<void> {
    if (!this.#o.route) return;
    this.#force ||= force;
    this.#timer?.cancel();
    this.#timer = null;
    await this.#compile(++this.#serial);
  }
}

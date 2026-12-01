// The one compile path (docs/09 §9.10), for every host (Hermes included since HERMES-V2): the batch driver and the
// model call. They were ported 1:1 from the old Hermes plugin's compile loop (route rules `_compile_route`, model
// call `_compile_json`, retry schedule `_Worker._compile`, paging worker `prepare` / `apply`); that loop is gone and
// test/service/batch-compile.test.ts pins the values.
// `prepareExperienceBatch` / `applyExperienceBatch` (compile/experience.ts) are used unchanged.

import { recordAgendaPass, runAgendaPass, type AgendaPassResult } from '../compile/agenda.ts';
import { applyExperienceBatch, pendingExperienceUserTurns, prepareExperienceBatch, skipExperienceTurn, type PreparedExperienceBatch } from '../compile/experience.ts';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { type Db, getFlag, setFlag } from '../store/db.ts';
import { audit } from '../store/audit.ts';
import type { ModelLocation, RetrieveConfig } from '../retrieve/config.ts';
import { recordCuePass, runCuePass, type CuePassResult } from '../compile/cues.ts';
import { recordUsePass, runUsePass, type UsePassResult } from '../compile/use.ts';
import { compiledThrough } from '../compile/watermark.ts';
import { validateCompileRoute, type CompileRouteConfig, type PassRouteOverride, type ReasoningEffort } from './config.ts';

export const COMPILE_STATE_FLAG = 'service_compile_state';
export const DEFAULT_COMPILE_EFFORT: ReasoningEffort = 'medium';
export const DEFAULT_AUX_EFFORT: ReasoningEffort = 'none';

/** A route's provider for the agenda pass's same-provider rule: the endpoint host (content-free). */
export function routeProvider(route: Pick<CompileRoute, 'base_url'>): string {
  try { return new URL(route.base_url).host; } catch { return route.base_url; }
}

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
  /** Sent as `max_tokens`; absent means no cap in the request. */
  max_output_tokens?: number;
  /** `null` omits the field. Default `medium` (two-tier default; `high` significantly raises latency and token cost). */
  reasoning_effort?: 'low' | 'medium' | 'high' | null;
}

export interface PassRoutes {
  compile: CompileRoute | null;
  cue: CompileRoute | null;
  use: CompileRoute | null;
  /** AG-1c: the agenda pass (the cue route unless `agenda_route` overrides it). */
  agenda: CompileRoute | null;
}

const LOOPBACK = new Set(['127.0.0.1', '::1', '[::1]', 'localhost']);
const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
const num = (v: unknown, d: number) => (v === undefined || v === null ? d : Number(v));

/**
 * The route's identity for a local registration: base URL, model and key variable name (never the key). Any change
 * to one of them gives another fingerprint, so a registration does not carry over to a changed route.
 */
export function routeFingerprint(cfg: CompileRouteConfig | undefined): string {
  const base = String(cfg?.base_url ?? '').trim().replace(/\/+$/, '');
  return createHash('sha256').update(`${base}\n${cfg?.model ?? ''}\n${cfg?.api_key_env ?? ''}`).digest('hex').slice(0, 16);
}

export const LOCAL_ROUTE_FLAG = 'compile_local_route';

/** The fingerprint the user registered as a local model (`valise model local`), or null. */
export function localRegistration(db: Db): string | null {
  return getFlag(db, LOCAL_ROUTE_FLAG) ?? null;
}

/** The same, read without migrating or writing (doctor, status before a store is in use). */
export function localRegistrationAt(store: string): string | null {
  if (!existsSync(store)) return null;
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(store, { readOnly: true });
    return (db.prepare('SELECT value FROM flags WHERE name = ?').get(LOCAL_ROUTE_FLAG) as { value: string } | undefined)?.value ?? null;
  } catch {
    return null;
  } finally {
    db?.close();
  }
}

/** Why a configured route is not used, in words for status and doctor; null when it is usable. */
export function routeProblem(cfg: CompileRouteConfig | undefined, env: Record<string, string | undefined>): string | null {
  if (!cfg?.base_url || !cfg.model) return 'not configured: set an endpoint and a model (valise setup)';
  let url: URL;
  try {
    url = new URL(cfg.base_url);
  } catch {
    return `the endpoint ${JSON.stringify(cfg.base_url)} is not a URL`;
  }
  if (url.username || url.password || url.search || url.hash) return 'the endpoint must not carry a user, password, query or fragment';
  if (!(url.protocol === 'https:' || (LOOPBACK.has(url.hostname) && url.protocol === 'http:'))) return 'the endpoint must be https, or http on this machine (127.0.0.1, ::1, localhost)';
  if (cfg.api_key_env !== undefined && cfg.api_key_env !== '' && typeof cfg.api_key_env !== 'string') return 'api_key_env must be a variable name, or left out for a keyless route';
  if (cfg.api_key_env && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(cfg.api_key_env)) return `api_key_env ${JSON.stringify(cfg.api_key_env)} is not a variable name`;
  if (cfg.api_key_env && !(env[cfg.api_key_env] ?? '').trim()) return `the key variable ${cfg.api_key_env} is not set here (the service needs it in its environment)`;
  return null;
}

/**
 * The compile route the service uses (daemon, migrate and doctor share it); null means compile stays off. Never returns a key to print.
 * C4: the key variable is optional (a local model or a local gateway that holds the provider keys needs none; then no
 * Authorization header is sent). The route is `cloud` unless the user registered exactly this route as local: the
 * address alone never decides it, since a loopback gateway can forward to a cloud provider.
 */
export function compileRoute(cfg: CompileRouteConfig | undefined, env: Record<string, string | undefined>, registeredLocal: string | null = null): CompileRoute | null {
  validateCompileRoute(cfg);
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
  if (typeof model !== 'string' || !model.trim()) return null;
  let key = '';
  if (keyName !== undefined && keyName !== '') {
    key = typeof keyName === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(keyName) ? (env[keyName] ?? '').trim() : '';
    if (!key) return null;
  }
  return {
    base_url: String(route.base_url), model, key,
    location: registeredLocal !== null && registeredLocal === routeFingerprint(cfg) ? 'local' : 'cloud',
    timeout: clamp(num(route.timeout_seconds, 120), 1, 600),
    delay: Math.max(0, num(route.delay_seconds, 30)),
    attempts: clamp(Math.trunc(num(route.retry_attempts, 3)), 1, 6),
    retry_delay: clamp(num(route.retry_delay_seconds, 5), 0.05, 60),
    ...(route.max_output_tokens !== undefined ? { max_output_tokens: route.max_output_tokens } : {}),
    ...(route.reasoning_effort !== undefined ? { reasoning_effort: route.reasoning_effort === 'none' ? null : route.reasoning_effort } : {}),
  };
}

/** What a failed reply tells us, with no content, URL or key. */
export interface ReplyDiagnostics {
  finish_reason?: string;
  usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
}

export class IncompleteBatchResponse extends Error {
  override name = 'ValueError';
  readonly diagnostics: ReplyDiagnostics;
  constructor(diagnostics: ReplyDiagnostics = {}) {
    super('Incomplete batch response');
    this.diagnostics = diagnostics;
  }
}

/** The reply was cut by the output cap (`finish_reason: "length"`). The driver splits the batch instead of retrying it whole. */
export class CompileLengthError extends Error {
  override name = 'CompileLengthError';
  readonly diagnostics: ReplyDiagnostics;
  constructor(diagnostics: ReplyDiagnostics = {}) {
    super('Compile reply was cut by the output cap');
    this.diagnostics = diagnostics;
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

function mergePassOverride(base: CompileRouteConfig, over?: PassRouteOverride): CompileRouteConfig {
  if (!over) return { ...base };
  const merged: CompileRouteConfig = { ...base, ...over };
  // Cross-endpoint override never inherits the old endpoint's API key variable unless explicitly specified.
  if (over.base_url !== undefined && over.base_url !== base.base_url && over.api_key_env === undefined) {
    delete merged.api_key_env;
  }
  return merged;
}

/** Resolved pass config (`compile`, `cue`, or `use`) applying two-tier defaults and per-pass overrides (P0-1). */
export function passConfigFor(cfg: CompileRouteConfig | undefined, pass: 'compile' | 'cue' | 'use' | 'agenda'): CompileRouteConfig {
  const base = cfg ?? {};
  if (pass === 'compile') return { ...base, reasoning_effort: base.reasoning_effort ?? DEFAULT_COMPILE_EFFORT };
  const passOver = pass === 'use' ? base.use_route : base.cue_route;
  const shortEffort = pass === 'use' ? base.use_reasoning_effort : base.cue_reasoning_effort;
  // The agenda pass follows the cue route and effort, then its own override on top.
  const merged = mergePassOverride(mergePassOverride(mergePassOverride(base, base.aux), passOver), pass === 'agenda' ? base.agenda_route : undefined);
  merged.reasoning_effort = (pass === 'agenda' ? base.agenda_route?.reasoning_effort : undefined) ?? shortEffort ?? passOver?.reasoning_effort ?? base.aux?.reasoning_effort ?? DEFAULT_AUX_EFFORT;
  return merged;
}

/** Passes currently configured with `reasoning_effort: "high"` (warn users of elevated latency & cost). */
export function highReasoningPasses(cfg: CompileRouteConfig | undefined): ('compile' | 'cue' | 'use')[] {
  if (!cfg?.base_url || !cfg?.model) return [];
  return (['compile', 'cue', 'use'] as const).filter((pass) => passConfigFor(cfg, pass).reasoning_effort === 'high');
}

/** Resolve Tier-1 (`compile`) and Tier-2 (`cue`, `use`) routes with default two-tier efforts (compile=medium, cue/use=none). */
export function resolvePassRoutes(
  cfg: CompileRouteConfig | undefined,
  env: Record<string, string | undefined>,
  registeredLocal: string | null = null,
): PassRoutes {
  validateCompileRoute(cfg);
  const compile = compileRoute(cfg, env, registeredLocal);
  if (!compile) return { compile: null, cue: null, use: null, agenda: null };
  return {
    compile,
    cue: compileRoute(passConfigFor(cfg, 'cue'), env, registeredLocal),
    use: compileRoute(passConfigFor(cfg, 'use'), env, registeredLocal),
    agenda: compileRoute(passConfigFor(cfg, 'agenda'), env, registeredLocal),
  };
}

/** The request body for batch compile/cue/use: default `medium` when `reasoning_effort` is unset, `none`/`null` omits it. */
export function batchRequestBody(route: Pick<CompileRoute, 'model' | 'max_output_tokens' | 'reasoning_effort'>, request: { system: string; user: string }) {
  const effort = route.reasoning_effort === undefined ? DEFAULT_COMPILE_EFFORT : route.reasoning_effort;
  return {
    model: route.model,
    ...(effort ? { reasoning_effort: effort } : {}),
    ...(route.max_output_tokens !== undefined ? { max_tokens: route.max_output_tokens } : {}),
    response_format: { type: 'json_object' },
    messages: [
      { role: 'system', content: request.system },
      { role: 'user', content: request.user },
    ],
  };
}

function replyDiagnostics(finish: unknown, usage: unknown): ReplyDiagnostics {
  const out: ReplyDiagnostics = {};
  if (typeof finish === 'string' && /^[A-Za-z_][A-Za-z0-9_]{0,40}$/.test(finish)) out.finish_reason = finish;
  if (usage && typeof usage === 'object') {
    const u: NonNullable<ReplyDiagnostics['usage']> = {};
    for (const k of ['prompt_tokens', 'completion_tokens', 'total_tokens'] as const) {
      const v = (usage as Record<string, unknown>)[k];
      if (typeof v === 'number' && Number.isFinite(v)) u[k] = v;
    }
    if (Object.keys(u).length) out.usage = u;
  }
  return out;
}

/** One model call (Hermes `_compile_json`): no redirects, no SDK retries, finish_reason must be "stop". */
export async function compileJson(route: CompileRoute, request: { system: string; user: string }, fetchImpl: typeof fetch = fetch,
  onReply?: (diagnostics: ReplyDiagnostics) => void): Promise<unknown> {
  // The OpenAI SDK joins base_url and the path with exactly one slash.
  const url = `${route.base_url.replace(/\/+$/, '')}/chat/completions`;
  const res = await fetchImpl(url, {
    method: 'POST',
    redirect: 'error',
    headers: { 'content-type': 'application/json', accept: 'application/json', ...(route.key && { authorization: `Bearer ${route.key}` }) },
    body: JSON.stringify(batchRequestBody(route, request)),
    signal: AbortSignal.timeout(route.timeout * 1000),
  });
  if (!res.ok) throw new CompileHttpError(res.status);
  const body = (await res.json()) as { choices?: { finish_reason?: string; message?: { content?: string | null } }[]; usage?: Record<string, unknown> };
  const choice = body.choices?.[0];
  const diagnostics = replyDiagnostics(choice?.finish_reason, body.usage);
  if (choice?.finish_reason === 'length') throw new CompileLengthError(diagnostics);
  if (!choice || choice.finish_reason !== 'stop' || !choice.message?.content) throw new IncompleteBatchResponse(diagnostics);
  onReply?.(diagnostics);
  return JSON.parse(choice.message.content);
}

/**
 * First half, then the rest. A split point never separates an assistant row from the user row it answers
 * when there is room to move it (a batch holds user rows and the assistant rows after them).
 */
export function splitPlan(sources: readonly string[]): number[] {
  const n = sources.length;
  let a = Math.floor(n / 2);
  if (sources[a] === 'assistant' && a + 1 < n) a++;
  return [a, n - a];
}

/**
 * HERMES-V2 shadow guarantee: the agents in shadow mode (store flag `host_mode:<agent>`) that have records past the
 * compile watermark. While this is non-empty nothing reaches the compile route: no batch, no cue pass, no use pass.
 * The watermark is one rowid cursor, so the held records are not skipped: when the agent switches to active the hold
 * lifts and the backlog compiles from where the cursor stands. In a store shared with an active host, that host's
 * later records wait too (a shared store is not the default).
 */
export function shadowHold(db: Db): string[] {
  const through = compiledThrough(db);
  const agents = (db.prepare(`SELECT substr(name, 11) AS agent FROM flags WHERE name LIKE 'host_mode:%' AND value = 'shadow'`)
    .all() as { agent: string }[]).map((r) => r.agent);
  return agents.filter((agent) => db.prepare('SELECT 1 FROM records WHERE rowid > ? AND source_agent = ? LIMIT 1').get(through, agent));
}

/**
 * Failures that repeat on the same records (a refusal, a reply that never validates, a cut reply): after the last
 * attempt the oldest turn is skipped (F4). Transport failures (HTTP status, network, timeout) and a forget during
 * the run (StaleExperienceBatch) never skip a record.
 */
export const CONTENT_FAILURES: ReadonlySet<string> = new Set(['CompileLengthError', 'ValueError', 'ExperienceReplyError', 'SyntaxError']);

export interface CompileStateRecord {
  /** `held`: a shadow-mode host has uncompiled records (see `shadowHold`); nothing is sent until it is active. */
  state: 'idle' | 'running' | 'retrying' | 'failed' | 'disabled' | 'held';
  attempts: number;
  error?: string;
  /** Of the reply that failed, when the route sent them. Never content, URL or key. */
  finish_reason?: string;
  usage?: ReplyDiagnostics['usage'];
  /** A cut batch is being split: records in the batch that was cut, and the planned smaller batch sizes. */
  split?: { from: number; plan: number[] };
  /** F4: after the last attempt failed on content, this many records of the oldest turn were skipped (ids audited). */
  skipped?: number;
  ts?: number;
}

export interface BatchDriverOptions {
  route: CompileRoute | null;
  /** Tier-2 overrides for `cue` and `use`; omitted derives from `route` with `reasoning_effort: null` (`none`). */
  cueRoute?: CompileRoute | null;
  /** AG-1c: the agenda pass route (default: the cue route). */
  agendaRoute?: CompileRoute | null;
  useRoute?: CompileRoute | null;
  retrieveConfig: Partial<RetrieveConfig>;
  minTurns: number;
  fetchImpl?: typeof fetch;
  now?: () => number;
  /** Timer seam for tests. */
  setTimer?: (fn: () => void, ms: number) => { cancel(): void };
  /** P4-cue-1: one cue call after each successful batch (`compile.cues`; the daemon turns it on by default). */
  cues?: boolean;
  /** Opt-in private item cues on non-strict cloud routes (`compile.private_cues`). */
  privateCues?: boolean;
  /** AG-1c: an agenda pass after each successful batch (`compile.agenda`, default off). */
  agenda?: boolean;
  /** Called after every agenda pass that did work (tests, the lab runner). */
  onAgendaPass?: (result: AgendaPassResult) => void;
  /** Called after every cue pass that did work (tests, the lab runner). */
  onCuePass?: (result: CuePassResult) => void;
  /** USE-1: one use call after each successful batch (`compile.use`, default off). */
  use?: boolean;
  /** Called after every use pass that did work (tests, the lab runner). */
  onUsePass?: (result: UsePassResult) => void;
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
  /** Record limits for the next batches after a cut reply (first half, then the rest, recursively). Empty: default paging. */
  #plan: number[] = [];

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

  /**
   * AG-1c: the agenda pass. Never throws, never touches the compile state or memory rows; a failure leaves the
   * records for a later pass (fail-open). Returns whether records remain after a pass that did not fail.
   */
  async #agendaPass(route: CompileRoute | null): Promise<boolean> {
    if (!this.#o.agenda || !route) return false;
    const strict = this.#compileConfig().privacy_mode === 'strict';
    const result = await runAgendaPass(this.#db, { location: route.location, strict, provider: routeProvider(route) }, async (request) => {
      let usage: Record<string, number> | undefined;
      const reply = await compileJson(route, request, this.#o.fetchImpl, (d) => { usage = d.usage as Record<string, number> | undefined; });
      return { reply, ...(usage && { usage }) };
    }, { config: this.#compileConfig() });
    recordAgendaPass(this.#db, result);
    if (result.state !== 'idle') this.#o.onAgendaPass?.(result);
    return result.state === 'ok' && result.remaining > 0;
  }

  /**
   * The cue pass. Never throws and never touches the compile state, retries or splits. Returns whether due items
   * remain after a pass that did not fail (the caller then re-arms; an idle store catches up one pass per arm).
   */
  async #cuePass(route: CompileRoute | null): Promise<boolean> {
    if (!this.#o.cues || !route) return false;
    const strict = this.#compileConfig().privacy_mode === 'strict';
    const result = await runCuePass(this.#db, { location: route.location, strict, ...(this.#o.privateCues && { includePrivate: true }) }, async (request) => {
      let usage: Record<string, number> | undefined;
      const reply = await compileJson(route, request, this.#o.fetchImpl, (d) => { usage = d.usage as Record<string, number> | undefined; });
      return { reply, ...(usage && { usage }) };
    }, this.#o.now ? { now: () => Math.floor(this.#o.now!() / 1000) } : {});
    recordCuePass(this.#db, result);
    if (result.state !== 'idle') this.#o.onCuePass?.(result);
    return result.state !== 'failed' && result.state !== 'idle' && result.remaining > 0;
  }

  /**
   * The use pass (USE-1). Never throws and never touches the compile state, retries or splits. Up to 4 calls per
   * arm while judged turns remain (a P2 session fits one).
   */
  async #usePass(route: CompileRoute | null): Promise<void> {
    if (!this.#o.use || !route) return;
    const strict = this.#compileConfig().privacy_mode === 'strict';
    for (let k = 0; k < 4; k++) {
      const result = await runUsePass(this.#db, { location: route.location, strict }, async (request) => {
        let usage: Record<string, number> | undefined;
        const reply = await compileJson(route, request, this.#o.fetchImpl, (d) => { usage = d.usage as Record<string, number> | undefined; });
        return { reply, ...(usage && { usage }) };
      }, this.#o.now ? { now: () => Math.floor(this.#o.now!() / 1000) } : {});
      recordUsePass(this.#db, result);
      if (result.state !== 'idle') this.#o.onUsePass?.(result);
      if (result.state !== 'ok' || !result.remaining) return;
    }
  }

  /** One page of the batch (the old Hermes worker `prepare`). */
  prepare(force = false): { system: string; user: string } | { advance: true } | null {
    const config = this.#compileConfig();
    const ready = force || pendingExperienceUserTurns(this.#db, config) >= this.#o.minTurns;
    for (let page = 0; page < 16; page++) {
      const batch = prepareExperienceBatch(this.#db, this.#plan.length ? { config, recordLimit: this.#plan[0]! } : { config });
      this.#pending = batch;
      if (!batch) return null;
      if (batch.rewrites.length || (ready && batch.records.length)) return batch.request;
      if (batch.records.length) return null;
      this.apply({ changes: [] });
    }
    return { advance: true };
  }

  /** Applies the reply to the page (the old Hermes worker `apply`). */
  apply(reply: unknown, route?: CompileRoute | null) {
    const batch = this.#pending;
    this.#pending = null;
    if (!batch) throw new Error('Compile batch was not prepared');
    return applyExperienceBatch(this.#db, batch, reply, route ? { provider: routeProvider(route) } : {});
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
    const cueRoute = this.#o.cueRoute !== undefined ? this.#o.cueRoute : (route ? { ...route, reasoning_effort: null } : null);
    const useRoute = this.#o.useRoute !== undefined ? this.#o.useRoute : (route ? { ...route, reasoning_effort: null } : null);
    const agendaRoute = this.#o.agendaRoute !== undefined ? this.#o.agendaRoute : cueRoute;
    this.#timer = null;
    const force = this.#force;
    this.#force = false;
    const attempt = this.#retryAttempt + 1;
    const run = (async () => {
      await null; // let `#running` be set before a synchronous path reaches `finally`
      let advance = false;
      let error: string | null = null;
      let diag: ReplyDiagnostics = {};
      let split: { from: number; plan: number[] } | null = null;
      let cueMore = false;
      try {
        const held = shadowHold(this.#db);
        if (held.length) {
          // Shadow collects only: the batch, the cue pass and the use pass all wait. Activation re-schedules.
          this.#state({ state: 'held', attempts: 0, error: `shadow:${held.join(',')}` });
          return;
        }
        const request = this.prepare(force);
        advance = !!request && 'advance' in request;
        if (request && !advance) {
          this.#state({ state: 'running', attempts: attempt });
          let compileDiag: ReplyDiagnostics | undefined;
          const reply = await compileJson(route, request as { system: string; user: string }, this.#o.fetchImpl, (d) => { compileDiag = d; });
          this.apply(reply, route);
          if (compileDiag?.usage) {
            audit(this.#db, 'compiler', 'compile_usage', 'compile', undefined, {
              model: route.model,
              reasoning_effort: route.reasoning_effort === undefined ? DEFAULT_COMPILE_EFFORT : route.reasoning_effort ?? 'none',
              usage: compileDiag.usage,
            });
          }
          this.#plan.shift();
          advance = true;
          // After the batch is committed: a failure here leaves the compile result as it is.
          await this.#cuePass(cueRoute);
          await this.#agendaPass(agendaRoute);
          await this.#usePass(useRoute);
        }
        if (!request) {
          this.#state({ state: 'idle', attempts: 0 });
          // Nothing to compile: an idle pass lets a store that predates cues (or had failures) catch up, one pass
          // per arm, re-armed after the route delay while due items remain.
          cueMore = await this.#cuePass(cueRoute);
          cueMore = (await this.#agendaPass(agendaRoute)) || cueMore;
        }
      } catch (exc) {
        const records = this.#pending?.records ?? [];
        this.#pending = null;
        const name = exc instanceof Error ? exc.name : 'Error';
        error = /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) ? name : 'Error';
        if (exc instanceof CompileLengthError || exc instanceof IncompleteBatchResponse) diag = exc.diagnostics;
        if (exc instanceof CompileLengthError && records.length > 1) {
          const rest = this.#plan.slice(1);
          this.#plan = splitPlan(records.map((r) => r.source));
          split = { from: records.length, plan: [...this.#plan] };
          this.#plan.push(...rest);
        }
      } finally {
        const retry = !split && !!error && attempt < route.attempts;
        // F4 (ported from v1, N7): the last attempt failed on content, so give up on the oldest turn. The next
        // trigger (a turn, idle, a session end) compiles the rest; nothing re-arms here, so a broken model costs
        // at most `attempts` calls per trigger.
        let skipped = 0;
        if (!split && error && !retry && CONTENT_FAILURES.has(error)) {
          try {
            skipped = skipExperienceTurn(this.#db, this.#compileConfig()).length;
          } catch {
            skipped = 0;
          }
          if (skipped) this.#plan = [];
        }
        if (split) this.#state({ state: 'retrying', attempts: this.#retryAttempt, error: error!, ...diag, split });
        else if (error) this.#state({ state: retry ? 'retrying' : 'failed', attempts: attempt, error, ...diag, ...(skipped && { skipped }) });
        this.#running = null;
        const reschedule = this.#reschedule;
        this.#reschedule = false;
        // A split is not a failed attempt: the same attempt number is tried again with smaller batches, at once.
        this.#retryAttempt = split ? this.#retryAttempt : retry ? attempt : 0;
        if (!this.#stopped && split) {
          this.#force ||= force;
          this.#arm(0);
        } else if (!this.#stopped && retry) {
          this.#force ||= force;
          this.#arm(Math.min(60, route.retry_delay * 2 ** (attempt - 1)));
        } else if (!this.#stopped && !error && (advance || reschedule)) {
          this.#force ||= advance;
          this.#arm(reschedule ? route.delay : 0);
        } else if (!this.#stopped && !error && cueMore) {
          this.#arm(route.delay);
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

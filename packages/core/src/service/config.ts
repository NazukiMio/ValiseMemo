// Service config (docs/09 §9.2–9.3): one JSON file next to the store, `valise.json`. The host API takes only the
// fields the contract lists; everything else (compile route, model location, budgets, timers) lives here.
// Secrets are references only: `compile.api_key_env` names an environment variable, never a key.

import { existsSync, readFileSync, writeFileSync, renameSync, chmodSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { ModelLocation } from '../retrieve/config.ts';
import { resolveEmbedding, type EmbeddingConfig } from '../retrieve/embedding.ts';
import { resolveRerank, type RerankConfig } from '../retrieve/rerank.ts';
import { MAIN_POLICIES, type MainPolicy } from '../iam/builtin.ts';
import { isPresetName, PRESET_NAMES, resolvePreset, type ForgetMode } from './presets.ts';

export const SERVICE_CONFIG_FILE = 'valise.json';

export const REASONING_EFFORTS = ['low', 'medium', 'high', 'none'] as const;
export type ReasoningEffort = (typeof REASONING_EFFORTS)[number];

/** Fine-grained per-pass route and effort override inside `compile` (P0-1). */
export interface PassRouteOverride {
  base_url?: string;
  model?: string;
  api_key_env?: string;
  timeout_seconds?: number;
  max_output_tokens?: number;
  reasoning_effort?: ReasoningEffort;
}

export interface CompileRouteConfig {
  base_url?: string;
  model?: string;
  /** Name of the environment variable that holds the key. Optional: a local model or gateway may need none. */
  api_key_env?: string;
  timeout_seconds?: number;
  /** Delay before a scheduled (non-forced) batch starts, as in the Hermes route. */
  delay_seconds?: number;
  retry_attempts?: number;
  retry_delay_seconds?: number;
  /** Output cap sent as `max_tokens`. Absent: the request carries no cap (the route default applies). */
  max_output_tokens?: number;
  /** Tier-1 compile reasoning effort (`none` omits the field). Default `medium` (two-tier default); `high` raises latency and cost. */
  reasoning_effort?: ReasoningEffort;
  /** P4-cue-1: one "applies when" cue call after each successful batch, on this route. Default true (BETA-1); false turns it off. Private items get cues only on a local route unless private_cues is true. */
  cues?: boolean;
  /** Opt-in: generate write-time cues for private items on non-strict cloud routes. */
  private_cues?: boolean;
  /** AG-1c (docs/13): a separate agenda pass after each batch records dated events and plans as agenda rows. Default false. */
  agenda?: boolean;
  /** USE-1/USE-2: one use call after each successful batch. Default true; false turns it off. */
  use?: boolean;
  /** Tier-2 default override for lightweight auxiliary passes (`cue` and `use`, default effort `none`). */
  aux?: PassRouteOverride;
  /** Fine-grained override for the `cue` pass (wins over `aux`). */
  cue_route?: PassRouteOverride;
  /** Fine-grained override for the `use` pass (wins over `aux`). */
  use_route?: PassRouteOverride;
  /** AG-1c: override for the agenda pass (wins over `cue_route`, which it follows by default, and `aux`). */
  agenda_route?: PassRouteOverride;
  /** Shorthand to set `cue` pass reasoning effort (`none` by default). */
  cue_reasoning_effort?: ReasoningEffort;
  /** Shorthand to set `use` pass reasoning effort (`none` by default). */
  use_reasoning_effort?: ReasoningEffort;
}

const PASS_OVERRIDE_KEYS = new Set(['base_url', 'model', 'api_key_env', 'timeout_seconds', 'max_output_tokens', 'reasoning_effort']);

function validatePassOverride(raw: unknown, where: string): void {
  if (raw === undefined) return;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error(`${where}: expected an object`);
  const o = raw as Record<string, unknown>;
  for (const k of Object.keys(o)) {
    if (!PASS_OVERRIDE_KEYS.has(k)) throw new Error(`${where}.${k}: unknown key`);
  }
  for (const k of ['base_url', 'model', 'api_key_env'] as const) {
    if (o[k] !== undefined && typeof o[k] !== 'string') throw new Error(`${where}.${k}: must be a string`);
  }
  for (const k of ['timeout_seconds', 'max_output_tokens'] as const) {
    const v = o[k];
    if (v !== undefined && (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 1)) {
      throw new Error(`${where}.${k}: must be a positive integer, got ${JSON.stringify(v)}`);
    }
  }
  if (o.reasoning_effort !== undefined && !(REASONING_EFFORTS as readonly unknown[]).includes(o.reasoning_effort)) {
    throw new Error(`${where}.reasoning_effort: must be one of ${REASONING_EFFORTS.join(', ')}, got ${JSON.stringify(o.reasoning_effort)}`);
  }
}

/** Throws a clear message for an invalid compile route knob. */
export function validateCompileRoute(c: unknown, where = 'compile'): void {
  if (c === undefined) return;
  if (!c || typeof c !== 'object' || Array.isArray(c)) throw new Error(`${where}: expected an object`);
  const cfg = c as CompileRouteConfig;
  const { max_output_tokens: m, reasoning_effort: r } = cfg;
  if (m !== undefined && (typeof m !== 'number' || !Number.isSafeInteger(m) || m < 1)) throw new Error(`${where}.max_output_tokens: must be a positive integer, got ${JSON.stringify(m)}`);
  if (r !== undefined && !(REASONING_EFFORTS as readonly unknown[]).includes(r)) throw new Error(`${where}.reasoning_effort: must be one of ${REASONING_EFFORTS.join(', ')}, got ${JSON.stringify(r)}`);
  if (cfg.cue_reasoning_effort !== undefined && !(REASONING_EFFORTS as readonly unknown[]).includes(cfg.cue_reasoning_effort)) {
    throw new Error(`${where}.cue_reasoning_effort: must be one of ${REASONING_EFFORTS.join(', ')}, got ${JSON.stringify(cfg.cue_reasoning_effort)}`);
  }
  if (cfg.use_reasoning_effort !== undefined && !(REASONING_EFFORTS as readonly unknown[]).includes(cfg.use_reasoning_effort)) {
    throw new Error(`${where}.use_reasoning_effort: must be one of ${REASONING_EFFORTS.join(', ')}, got ${JSON.stringify(cfg.use_reasoning_effort)}`);
  }
  const cues = cfg.cues;
  if (cues !== undefined && typeof cues !== 'boolean') throw new Error(`${where}.cues: must be true or false, got ${JSON.stringify(cues)}`);
  if (cfg.private_cues !== undefined && typeof cfg.private_cues !== 'boolean') throw new Error(`${where}.private_cues: must be true or false, got ${JSON.stringify(cfg.private_cues)}`);
  if (cfg.agenda !== undefined && typeof cfg.agenda !== 'boolean') throw new Error(`${where}.agenda: must be true or false, got ${JSON.stringify(cfg.agenda)}`);
  const use = cfg.use;
  if (use !== undefined && typeof use !== 'boolean') throw new Error(`${where}.use: must be true or false, got ${JSON.stringify(use)}`);
  validatePassOverride(cfg.aux, `${where}.aux`);
  validatePassOverride(cfg.cue_route, `${where}.cue_route`);
  validatePassOverride(cfg.agenda_route, `${where}.agenda_route`);
  validatePassOverride(cfg.use_route, `${where}.use_route`);
}

export interface AgentOptions {
  /** Where this agent's answering model runs. Private sections are stripped for a cloud model. */
  model_location?: ModelLocation;
  /** When nothing passes the gates, emit `<memory now="…"></memory>` (true) or nothing at all (false). */
  empty_time_line?: boolean;
  /** Per-host override of `privacy.main_policy`. */
  main_policy?: MainPolicy;
  /** Optional IAM principal/role id (e.g. `worker`, `external`, or custom role name) bound to this agent. */
  role?: string;
}

/**
 * `privacy.main_policy` (IAM-1, docs/11 §11.8): how `main` treats private memories in a one-to-one session.
 *   - `care` (default): a private memory is injected when the user's message touches its topic (lexical, or semantic
 *     at the private threshold), with no "it is about me" proof; it is still held back when the message is about
 *     another person, asks general information or is a writing sample. Plus a resident private care area (at most
 *     150 tokens) in the session profile: confirmed private health or trauma items and private boundaries and
 *     directives. A usage note replaces the guide's private sentence, heads the care area and heads each turn's
 *     private section.
 *   - `topic`: the same topical rule and guide note, no care area.
 *   - `legacy`: the behaviour before IAM-1 (owner proof required), for tests and rollback.
 * `privacy_mode: strict` with a non-local model keeps private memories out of the turn and the care area in every
 * mode. Hermes reads it like every other host through the service (HERMES-V2).
 * Per host: `agents.<agent>.main_policy` (or `default_agent.main_policy`) overrides it.
 */
export interface ServicePrivacyConfig {
  main_policy?: MainPolicy;
}

export interface ServiceConfig {
  /** C3: warm (default), careful or light; sets main_policy, care area, cues, use pass, budgets and forget mode. Explicit keys win. */
  preset?: string;
  /** C5: what forget does by default: keepsake (the user-only notebook) or simple (purge). The preset decides when absent. */
  forget?: { mode?: ForgetMode };
  compile?: CompileRouteConfig;
  /** Per-agent options, keyed by the `agent` given to session.open. */
  agents?: Record<string, AgentOptions>;
  /** Defaults for agents without an entry. */
  default_agent?: AgentOptions;
  privacy?: ServicePrivacyConfig;
  timezone?: string;
  /** Compile when this many user turns are pending (Hermes compileMinTurns). */
  compile_min_turns?: number;
  /** Idle compile: seconds after the last assistant turn. */
  idle_compile_seconds?: number;
  /** Daemon exits after this many seconds with no call and no compile running. */
  idle_exit_seconds?: number;
  /** Injection budgets; each optional, defaults are `BUDGETS`. The P2 curve varies these per store. */
  budgets?: Partial<Budgets>;
  /**
   * Local vector channel for turn.user (off when absent). See retrieve/embedding.ts for keys and presets and
   * packages/core/sidecar/README.md for the sidecar. Default preset `jina-v5-small`: jinaai/jina-embeddings-v5-text-small,
   * licence CC-BY-NC-4.0 (non-commercial use only); open_similarity 0.375 and private_similarity 0.365 (the lab's
   * open threshold minus 0.01, as P2-recall-1 applied it); 400 ms fail-open timeout.
   */
  embedding?: EmbeddingConfig;
  /** Optional local Cross-Encoder reranker for widened Top-K coarse recall (M2). */
  rerank?: RerankConfig;
  /** MIGRATE-1: `valise migrate import` may run without a dry-run token when its estimated calls are at most this. */
  migrate?: { max_calls?: number };
}

export interface Budgets {
  profile_tokens: number;
  turn_tokens: number;
  standing_tokens: number;
  max_chars: number;
  /** The resident private care area (care policy). */
  care_tokens: number;
  /** AG-2: the `<agenda>` block on turns that ask about time (`compile.agenda`); on top of turn_tokens. */
  agenda_tokens: number;
  /** AG-3: the `<agenda>` block on plans and range turns with a schedule-intent word (capacity only, any occasion). */
  agenda_own_tokens: number;
}

export interface ResolvedAgentOptions {
  model_location: ModelLocation;
  empty_time_line: boolean;
  main_policy: MainPolicy;
  role?: string;
}

/** Throws a clear message for an invalid `privacy` block or per-agent `main_policy`. */
export function validatePrivacy(cfg: ServiceConfig, where = 'valise.json'): void {
  const check = (v: unknown, at: string) => {
    if (v !== undefined && !(MAIN_POLICIES as readonly unknown[]).includes(v)) throw new Error(`${where}: ${at}: must be one of ${MAIN_POLICIES.join(', ')}, got ${JSON.stringify(v)}`);
  };
  const checkRole = (v: unknown, at: string) => {
    if (v !== undefined && (typeof v !== 'string' || !v.trim())) throw new Error(`${where}: ${at}: must be a non-empty string, got ${JSON.stringify(v)}`);
  };
  const p = cfg.privacy as unknown;
  if (p !== undefined) {
    if (!p || typeof p !== 'object' || Array.isArray(p)) throw new Error(`${where}: privacy: expected an object`);
    for (const k of Object.keys(p)) if (k !== 'main_policy') throw new Error(`${where}: privacy.${k}: unknown key (allowed: main_policy)`);
    check((p as ServicePrivacyConfig).main_policy, 'privacy.main_policy');
  }
  check(cfg.default_agent?.main_policy, 'default_agent.main_policy');
  checkRole(cfg.default_agent?.role, 'default_agent.role');
  for (const [agent, o] of Object.entries(cfg.agents ?? {})) {
    check(o?.main_policy, `agents.${agent}.main_policy`);
    checkRole(o?.role, `agents.${agent}.role`);
  }
}

export const SERVICE_DEFAULTS = {
  compile_min_turns: 2,
  idle_compile_seconds: 120,
  idle_exit_seconds: 600,
} as const;

/** Budgets from docs/09 §9.2, §9.4. */
export const BUDGETS = {
  profile_tokens: 800,
  /** Recall + standing items + notes per turn. */
  turn_tokens: 1500,
  /** Claude Code caps additionalContext at 10,000 characters; stay under it with a margin. */
  max_chars: 9500,
  /** Standing instructions get their own slice inside turn_tokens. */
  standing_tokens: 300,
  care_tokens: 150,
  agenda_tokens: 120,
  agenda_own_tokens: 200,
} as const;

/** Claude Code caps additionalContext at 10,000 characters; max_chars may not exceed this. */
export const MAX_CHARS_LIMIT = 9500;
const BUDGET_KEYS = ['profile_tokens', 'turn_tokens', 'standing_tokens', 'max_chars', 'care_tokens', 'agenda_tokens', 'agenda_own_tokens'] as const;

/** Throws a clear message for an invalid `budgets` value. */
export function validateBudgets(b: unknown, where = 'budgets'): void {
  if (b === undefined) return;
  if (!b || typeof b !== 'object' || Array.isArray(b)) throw new Error(`${where}: expected an object`);
  for (const [k, v] of Object.entries(b)) {
    if (!(BUDGET_KEYS as readonly string[]).includes(k)) throw new Error(`${where}.${k}: unknown key (allowed: ${BUDGET_KEYS.join(', ')})`);
    if (typeof v !== 'number' || !Number.isInteger(v) || v < 0) throw new Error(`${where}.${k}: must be a non-negative integer, got ${JSON.stringify(v)}`);
  }
  const mc = (b as Partial<Budgets>).max_chars;
  if (mc !== undefined && mc > MAX_CHARS_LIMIT) throw new Error(`${where}.max_chars: ${mc} exceeds the limit of ${MAX_CHARS_LIMIT}`);
}

/** The preset's budgets, overlaid with the configured ones. */
export function resolveBudgets(cfg: ServiceConfig): Budgets {
  validateBudgets(cfg.budgets);
  return { ...presetBudgets(cfg.preset), ...cfg.budgets };
}

function presetBudgets(preset: string | undefined): Budgets {
  const v = resolvePreset({ ...(preset !== undefined && { preset }) }).values;
  return { ...BUDGETS, profile_tokens: v.profile_tokens, turn_tokens: v.turn_tokens, care_tokens: v.care_tokens };
}

/** `valise status` lines for budgets that valise.json sets away from the preset. */
export function budgetStatusLines(cfg: ServiceConfig): string[] {
  const b = resolveBudgets(cfg);
  const base = presetBudgets(cfg.preset);
  return BUDGET_KEYS.filter((k) => b[k] !== base[k]).map((k) => `${k} ${b[k]} (preset ${base[k]})`);
}

/** The cue pass runs when the preset or an explicit `compile.cues` says so. */
export function effectiveCues(cfg: ServiceConfig): boolean {
  return resolvePreset(cfg).values.cues;
}

/** Opt-in private cues on non-strict cloud compile routes. */
export function effectivePrivateCues(cfg: ServiceConfig): boolean {
  return cfg.compile?.private_cues === true;
}

/** AG-1c: the agenda pass after each experience batch, opt-in (`compile.agenda`). */
export function effectiveAgenda(cfg: ServiceConfig): boolean {
  return cfg.compile?.agenda === true;
}

/** The use pass runs when the preset or an explicit `compile.use` says so. */
export function effectiveUse(cfg: ServiceConfig): boolean {
  return resolvePreset(cfg).values.use;
}

export function serviceConfigPath(storePath: string): string {
  return join(dirname(storePath), SERVICE_CONFIG_FILE);
}

export function loadServiceConfig(storePath: string): ServiceConfig {
  const path = serviceConfigPath(storePath);
  if (!existsSync(path)) return {};
  const parsed = JSON.parse(readFileSync(path, 'utf8')) as unknown;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error(`${path}: expected a JSON object`);
  validateBudgets((parsed as ServiceConfig).budgets, `${path}: budgets`);
  validateCompileRoute((parsed as ServiceConfig).compile, `${path}: compile`);
  validatePrivacy(parsed as ServiceConfig, path);
  const preset = (parsed as ServiceConfig).preset;
  if (preset !== undefined && !isPresetName(preset)) throw new Error(`${path}: preset: must be one of ${PRESET_NAMES.join(', ')}, got ${JSON.stringify(preset)}`);
  const fm = (parsed as ServiceConfig).forget?.mode;
  if (fm !== undefined && fm !== 'keepsake' && fm !== 'simple') throw new Error(`${path}: forget.mode: must be keepsake or simple, got ${JSON.stringify(fm)}`);
  if ((parsed as ServiceConfig).embedding !== undefined) resolveEmbedding((parsed as ServiceConfig).embedding, `${path}: embedding`);
  if ((parsed as ServiceConfig).rerank !== undefined) resolveRerank((parsed as ServiceConfig).rerank, `${path}: rerank`);
  const mc = (parsed as ServiceConfig).migrate?.max_calls;
  if (mc !== undefined && (!Number.isInteger(mc) || mc < 0)) throw new Error(`${path}: migrate.max_calls must be a whole number >= 0`);
  return parsed as ServiceConfig;
}

/** Atomic owner-only write. */
export function saveServiceConfig(storePath: string, cfg: ServiceConfig): string {
  const path = serviceConfigPath(storePath);
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(cfg, null, 2) + '\n', { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
  return path;
}

export function agentOptions(cfg: ServiceConfig, agent: string): ResolvedAgentOptions {
  const o = { ...cfg.default_agent, ...cfg.agents?.[agent] };
  const loc = o.model_location ?? 'cloud';
  if (loc !== 'local' && loc !== 'cloud') throw new Error(`model_location for ${agent}: must be local or cloud`);
  validatePrivacy(cfg);
  return {
    model_location: loc,
    empty_time_line: o.empty_time_line ?? false,
    main_policy: o.main_policy ?? resolvePreset(cfg).values.main_policy,
    ...(o.role !== undefined && { role: o.role.trim() }),
  };
}

/** Compile is configured when base_url and model are set; the key variable is optional (C4: keyless local routes). */
export function compileConfigured(cfg: ServiceConfig): boolean {
  const c = cfg.compile;
  return !!(c?.base_url && c.model);
}

// Service config (docs/09 §9.2–9.3): one JSON file next to the store, `valise.json`. The host API takes only the
// fields the contract lists; everything else (compile route, model location, budgets, timers) lives here.
// Secrets are references only: `compile.api_key_env` names an environment variable, never a key.

import { existsSync, readFileSync, writeFileSync, renameSync, chmodSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { ModelLocation } from '../retrieve/config.ts';
import { resolveEmbedding, type EmbeddingConfig } from '../retrieve/embedding.ts';
import { MAIN_POLICIES, type MainPolicy } from '../iam/builtin.ts';
import { isPresetName, PRESET_NAMES, resolvePreset, type ForgetMode } from './presets.ts';

export const SERVICE_CONFIG_FILE = 'valise.json';

export interface CompileRouteConfig {
  base_url?: string;
  model?: string;
  /** Name of the environment variable that holds the key. */
  api_key_env?: string;
  timeout_seconds?: number;
  /** Delay before a scheduled (non-forced) batch starts, as in the Hermes route. */
  delay_seconds?: number;
  retry_attempts?: number;
  retry_delay_seconds?: number;
  /** Output cap sent as `max_tokens`. Absent: the request carries no cap (the route default applies). */
  max_output_tokens?: number;
  /** `none` omits the field. Absent: `high`, as in the Hermes plugin. */
  reasoning_effort?: 'low' | 'medium' | 'high' | 'none';
  /** P4-cue-1: one "applies when" cue call after each successful batch, on this route. Default true (BETA-1); false turns it off. Private items get cues only on a local route. */
  cues?: boolean;
  /** USE-1/USE-2: one use call after each successful batch. Default true; false turns it off. */
  use?: boolean;
}

export const REASONING_EFFORTS = ['low', 'medium', 'high', 'none'] as const;

/** Throws a clear message for an invalid compile route knob. */
export function validateCompileRoute(c: unknown, where = 'compile'): void {
  if (c === undefined) return;
  if (!c || typeof c !== 'object' || Array.isArray(c)) throw new Error(`${where}: expected an object`);
  const { max_output_tokens: m, reasoning_effort: r } = c as CompileRouteConfig;
  if (m !== undefined && (typeof m !== 'number' || !Number.isSafeInteger(m) || m < 1)) throw new Error(`${where}.max_output_tokens: must be a positive integer, got ${JSON.stringify(m)}`);
  if (r !== undefined && !(REASONING_EFFORTS as readonly unknown[]).includes(r)) throw new Error(`${where}.reasoning_effort: must be one of ${REASONING_EFFORTS.join(', ')}, got ${JSON.stringify(r)}`);
  const cues = (c as CompileRouteConfig).cues;
  if (cues !== undefined && typeof cues !== 'boolean') throw new Error(`${where}.cues: must be true or false, got ${JSON.stringify(cues)}`);
  const use = (c as CompileRouteConfig).use;
  if (use !== undefined && typeof use !== 'boolean') throw new Error(`${where}.use: must be true or false, got ${JSON.stringify(use)}`);
}

/** BETA-1: the cue pass runs unless the compile route config says `cues: false`. */
export function cuesEnabled(compile: { cues?: boolean } | undefined): boolean {
  return compile?.cues !== false;
}

/** USE-2: the use pass runs unless the compile route config says `use: false`. */
export function useEnabled(compile: { use?: boolean } | undefined): boolean {
  return compile?.use !== false;
}

export interface AgentOptions {
  /** Where this agent's answering model runs. Private sections are stripped for a cloud model. */
  model_location?: ModelLocation;
  /** When nothing passes the gates, emit `<memory now="…"></memory>` (true) or nothing at all (false). */
  empty_time_line?: boolean;
  /** Per-host override of `privacy.main_policy`. */
  main_policy?: MainPolicy;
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
}

export interface ResolvedAgentOptions {
  model_location: ModelLocation;
  empty_time_line: boolean;
  main_policy: MainPolicy;
}

export const DEFAULT_MAIN_POLICY: MainPolicy = 'care';

/** Throws a clear message for an invalid `privacy` block or per-agent `main_policy`. */
export function validatePrivacy(cfg: ServiceConfig, where = 'valise.json'): void {
  const check = (v: unknown, at: string) => {
    if (v !== undefined && !(MAIN_POLICIES as readonly unknown[]).includes(v)) throw new Error(`${where}: ${at}: must be one of ${MAIN_POLICIES.join(', ')}, got ${JSON.stringify(v)}`);
  };
  const p = cfg.privacy as unknown;
  if (p !== undefined) {
    if (!p || typeof p !== 'object' || Array.isArray(p)) throw new Error(`${where}: privacy: expected an object`);
    for (const k of Object.keys(p)) if (k !== 'main_policy') throw new Error(`${where}: privacy.${k}: unknown key (allowed: main_policy)`);
    check((p as ServicePrivacyConfig).main_policy, 'privacy.main_policy');
  }
  check(cfg.default_agent?.main_policy, 'default_agent.main_policy');
  for (const [agent, o] of Object.entries(cfg.agents ?? {})) check(o?.main_policy, `agents.${agent}.main_policy`);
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
} as const;

/** Claude Code caps additionalContext at 10,000 characters; max_chars may not exceed this. */
export const MAX_CHARS_LIMIT = 9500;
const BUDGET_KEYS = ['profile_tokens', 'turn_tokens', 'standing_tokens', 'max_chars', 'care_tokens'] as const;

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
  return { model_location: loc, empty_time_line: o.empty_time_line ?? false, main_policy: o.main_policy ?? resolvePreset(cfg).values.main_policy };
}

/** Compile is on only when base_url, model and api_key_env are all set (P1 sheet §3). */
export function compileConfigured(cfg: ServiceConfig): boolean {
  const c = cfg.compile;
  return !!(c?.base_url && c.model && c.api_key_env);
}

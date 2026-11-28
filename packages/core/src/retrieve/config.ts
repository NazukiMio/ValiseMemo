// Retrieval parameters. Defaults from docs/appendix/parameters.md.

export interface RetrieveConfig {
  w_imp: number;
  w_ev: number;
  w_use: number;
  w_rec: number;
  w_rel: number;
  /** Recency decay scale, in interaction ticks (user messages). */
  tau_ticks: number;
  ev_cap: number;
  use_cap: number;
  /** A user-message-triggered recall counts as "used" only above this relevance. */
  use_relevance_threshold: number;
  retrieval_budget_tokens: number;
  gist_max_chars: number;
  /** The local day starts at this hour; used for "today" in rule rendering. */
  day_boundary_hour: number;
  /** IANA time zone for rendering dates and for rule arithmetic. */
  timezone: string;
  /** How many FTS candidates to pull before scoring. */
  candidate_limit: number;
  /**
   * Standing instructions (confirmed directive/boundary items, importance >= 3) are shown in the first
   * this-many injections of a logical session even without keyword overlap, unless the frozen profile
   * already holds them. Stopgap until handoff cards exist (M-final F2).
   */
  standing_injections: number;
  /** At most this many standing items per injection, newest first (M-final-2 N1). */
  standing_max: number;
  /** Token budget for standing items, on top of retrieval_budget_tokens (M-final-2 N1). */
  standing_budget_tokens: number;
  /**
   * Sibling recall (M-fix-15): a directly recalled item brings at most this many items that cite the same user
   * record (one statement split into several items). 0 turns siblings off.
   */
  sibling_max_per_item: number;
  /** At most this many siblings per recall, over all recalled items. */
  sibling_max_total: number;
  /** Whether open (non-private) recalled items bring siblings too. Off by default: siblings tripled open recall in a mixed-topic fixture. */
  sibling_open_roots: boolean;
  /** Forget-time sweep: a unit in more than this share of ≥ 5 documents is ignored as generic (04 §4.6). */
  forget_sweep_df_max: number;
  /** Privacy preset (06 §6.2): local = all open; balanced = sensitive categories private; strict = they ask first. */
  privacy_mode: PrivacyMode;
  /** Where the compile model runs. Set by the user, never inferred from a host's model address. */
  model_location: ModelLocation;
  /** Per-category overrides of the preset. */
  privacy: Partial<Record<PrivacyCategory, PrivacyLevel>>;
  /** Score multiplier (< 1) for relation / other-person items so they never outrank comparable user items (docs/10 §10.5). */
  person_gain: number;
  /** Shorter recency decay scale (in interaction ticks) for relation / other-person items (docs/10 §10.5). */
  person_idle_ticks: number;
  /** Distinct sessions required before a person card enters the resident profile index (docs/10 §10.7). */
  person_index_min_sessions: number;
  /** Minimum day span between first and last mention before a person card enters the resident profile index (docs/10 §10.7). */
  person_index_min_span_days: number;
}

export type PrivacyMode = 'local' | 'balanced' | 'strict';
export type ModelLocation = 'local' | 'cloud';
export const PRIVACY_CATEGORIES = ['health', 'money', 'intimacy', 'trauma', 'others'] as const;
export type PrivacyCategory = (typeof PRIVACY_CATEGORIES)[number];
/** open / private / sealed: the item's visibility; ask: a candidate until the user approves it (strict). */
export type PrivacyLevel = 'open' | 'private' | 'sealed' | 'ask';

const PRESETS: Record<PrivacyMode, Record<PrivacyCategory, PrivacyLevel>> = {
  local: { health: 'open', money: 'open', intimacy: 'open', trauma: 'open', others: 'open' },
  balanced: { health: 'private', money: 'private', intimacy: 'private', trauma: 'private', others: 'open' },
  strict: { health: 'ask', money: 'ask', intimacy: 'ask', trauma: 'ask', others: 'ask' },
};

/** What a memory of this category becomes under the config; no category is ordinary memory (open). */
export function privacyLevel(cfg: Pick<RetrieveConfig, 'privacy_mode' | 'privacy'>, category: PrivacyCategory | null): PrivacyLevel {
  if (category === null) return 'open';
  return cfg.privacy[category] ?? PRESETS[cfg.privacy_mode][category];
}

export class ConfigError extends Error {
  override name = 'ConfigError';
}

export const DEFAULT_CONFIG: RetrieveConfig = {
  w_imp: 0.25,
  w_ev: 0.15,
  w_use: 0.1,
  w_rec: 0.05,
  w_rel: 0.45,
  tau_ticks: 1000,
  ev_cap: 10,
  use_cap: 50,
  use_relevance_threshold: 0.5,
  retrieval_budget_tokens: 1500,
  gist_max_chars: 120,
  day_boundary_hour: 4,
  timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
  candidate_limit: 50,
  standing_injections: 5,
  standing_max: 8,
  standing_budget_tokens: 400,
  sibling_max_per_item: 3,
  sibling_max_total: 5,
  sibling_open_roots: false,
  forget_sweep_df_max: 0.3,
  privacy_mode: 'balanced',
  model_location: 'cloud',
  privacy: {},
  person_gain: 0.7,
  person_idle_ticks: 300,
  person_index_min_sessions: 3,
  person_index_min_span_days: 7,
};

/** Throws ConfigError for a name Intl does not know, instead of a RangeError on every turn (M-final F11). */
export function validateTimezone(tz: unknown): asserts tz is string {
  let ok = typeof tz === 'string' && tz.length > 0;
  if (ok) {
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: tz as string });
    } catch {
      ok = false;
    }
  }
  if (!ok) throw new ConfigError(`timezone: ${JSON.stringify(tz)} is not an IANA time zone (e.g. "Europe/Madrid")`);
}

export function validateBoundaryHour(h: unknown, key = 'day_boundary_hour'): void {
  if (!Number.isInteger(h) || (h as number) < 0 || (h as number) > 23) {
    throw new ConfigError(`${key}: ${JSON.stringify(h)} must be an integer hour from 0 to 23`);
  }
}

export function resolveConfig(partial?: Partial<RetrieveConfig>): RetrieveConfig {
  const cfg = { ...DEFAULT_CONFIG, ...partial };
  validateTimezone(cfg.timezone);
  validateBoundaryHour(cfg.day_boundary_hour);
  for (const k of ['sibling_max_per_item', 'sibling_max_total'] as const) {
    const v = cfg[k];
    if (!Number.isInteger(v) || v < 0) throw new ConfigError(`${k}: ${JSON.stringify(v)} must be a whole number >= 0`);
  }
  if (typeof cfg.sibling_open_roots !== 'boolean') throw new ConfigError(`sibling_open_roots: ${JSON.stringify(cfg.sibling_open_roots)} must be true or false`);
  const df = cfg.forget_sweep_df_max;
  if (typeof df !== 'number' || !(df > 0 && df <= 1)) throw new ConfigError(`forget_sweep_df_max: ${JSON.stringify(df)} must be a number in (0, 1]`);
  if (!['local', 'balanced', 'strict'].includes(cfg.privacy_mode)) throw new ConfigError(`privacy_mode: ${JSON.stringify(cfg.privacy_mode)} must be local, balanced or strict`);
  if (!['local', 'cloud'].includes(cfg.model_location)) throw new ConfigError(`model_location: ${JSON.stringify(cfg.model_location)} must be local or cloud`);
  for (const [k, v] of Object.entries(cfg.privacy ?? {})) {
    if (!(PRIVACY_CATEGORIES as readonly string[]).includes(k)) throw new ConfigError(`privacy.${k}: unknown category (${PRIVACY_CATEGORIES.join(', ')})`);
    if (!['open', 'private', 'sealed', 'ask'].includes(v as string)) throw new ConfigError(`privacy.${k}: ${JSON.stringify(v)} must be open, private, sealed or ask`);
  }
  if (typeof cfg.person_gain !== 'number' || !Number.isFinite(cfg.person_gain) || !(cfg.person_gain > 0 && cfg.person_gain <= 1)) {
    throw new ConfigError(`person_gain: ${JSON.stringify(cfg.person_gain)} must be a finite number in (0, 1]`);
  }
  if (typeof cfg.person_idle_ticks !== 'number' || !Number.isFinite(cfg.person_idle_ticks) || cfg.person_idle_ticks <= 0) {
    throw new ConfigError(`person_idle_ticks: ${JSON.stringify(cfg.person_idle_ticks)} must be a finite number > 0`);
  }
  if (!Number.isInteger(cfg.person_index_min_sessions) || cfg.person_index_min_sessions < 1) {
    throw new ConfigError(`person_index_min_sessions: ${JSON.stringify(cfg.person_index_min_sessions)} must be an integer >= 1`);
  }
  if (typeof cfg.person_index_min_span_days !== 'number' || !Number.isFinite(cfg.person_index_min_span_days) || cfg.person_index_min_span_days < 0) {
    throw new ConfigError(`person_index_min_span_days: ${JSON.stringify(cfg.person_index_min_span_days)} must be a finite number >= 0`);
  }
  return cfg;
}

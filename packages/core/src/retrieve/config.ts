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
  /** Forget-time sweep: a unit in more than this share of ≥ 5 documents is ignored as generic (04 §4.6). */
  forget_sweep_df_max: number;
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
  forget_sweep_df_max: 0.3,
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
  const df = cfg.forget_sweep_df_max;
  if (typeof df !== 'number' || !(df > 0 && df <= 1)) throw new ConfigError(`forget_sweep_df_max: ${JSON.stringify(df)} must be a number in (0, 1]`);
  return cfg;
}

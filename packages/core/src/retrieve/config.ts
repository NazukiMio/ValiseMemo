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
};

export function resolveConfig(partial?: Partial<RetrieveConfig>): RetrieveConfig {
  return { ...DEFAULT_CONFIG, ...partial };
}

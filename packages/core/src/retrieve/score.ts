import type { ItemRow } from '../store/items.ts';
import { isPersonItem } from '../store/people.ts';
import type { RetrieveConfig } from './config.ts';

export interface ScoreParts {
  importance: number;
  evidence: number;
  use: number;
  recency: number;
  relevance: number;
}

/**
 * The 05 §5.3 formula. World time never enters: no valid_from_ts / valid_to_ts here (that is a filter).
 * Recency is measured in interaction ticks since the item was last really used; never used means no recency bonus.
 * Relation / other-person items use shorter `person_idle_ticks` and overall `person_gain` dampening (docs/10 §10.5).
 */
export function scoreParts(item: ItemRow, relevance: number, tickNow: number, cfg: RetrieveConfig): ScoreParts {
  const tau = isPersonItem(item) ? cfg.person_idle_ticks : cfg.tau_ticks;
  const rec = item.last_used_tick == null ? 0 : Math.exp(-Math.max(0, tickNow - item.last_used_tick) / tau);
  return {
    importance: item.importance / 4,
    evidence: Math.log(1 + Math.min(item.evidence_count, cfg.ev_cap)) / Math.log(1 + cfg.ev_cap),
    use: Math.log(1 + Math.min(item.use_count, cfg.use_cap)) / Math.log(1 + cfg.use_cap),
    recency: rec,
    relevance,
  };
}

export function score(item: ItemRow, relevance: number, tickNow: number, cfg: RetrieveConfig): number {
  const p = scoreParts(item, relevance, tickNow, cfg);
  const raw = cfg.w_imp * p.importance + cfg.w_ev * p.evidence + cfg.w_use * p.use + cfg.w_rec * p.recency + cfg.w_rel * p.relevance;
  return isPersonItem(item) ? raw * cfg.person_gain : raw;
}

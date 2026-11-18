import type { ItemRow } from '../store/items.ts';

/** What caused a recall. Only `user_message` recalls can count items as used (05 §5.3 step 5). */
export type RecallTrigger = 'user_message' | 'other';

export interface RecallEntry {
  item: ItemRow;
  score: number;
  /** 0..1; 0 for an exception child pulled in only because its parent matched. */
  relevance: number;
  /** Exception children shown under this item (empty for children themselves). */
  children: RecallEntry[];
  /** For `rule` items: the program-computed value after `=> today:`. */
  ruleToday: string | null;
  /** For `contested` items: the other side's text (from contradicting evidence). */
  counterclaim: string | null;
  /**
   * Set on a sibling (M-fix-15): the id of the directly recalled item it came with, because both cite the same
   * user record (origin/supports). Undefined for direct matches.
   */
  via?: string;
}

export interface RecallResult {
  trigger: RecallTrigger;
  /** Unix seconds the recall was computed for. */
  now: number;
  /** Top-level entries in render order (score descending, item_id as tie-break). */
  entries: RecallEntry[];
  /** Estimated tokens of the rendered recalled lines. */
  tokens: number;
  /** Item ids of groups that passed the filters but did not fit the budget. */
  droppedForBudget: string[];
}

/** Flattens entries and their exception children, in render order. */
export function allEntries(result: Pick<RecallResult, 'entries'>): RecallEntry[] {
  return result.entries.flatMap((e) => [e, ...e.children]);
}

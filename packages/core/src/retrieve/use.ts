import type { Db } from '../store/db.ts';
import { getItem, markUsed } from '../store/items.ts';
import { resolveConfig, type RetrieveConfig } from './config.ts';
import { allEntries, type RecallResult } from './types.ts';

// The use-count rule (05 §5.3 step 5). Only "really used" counts; being injected never does.
// Nothing in recall.ts or render.ts calls these; the host calls exactly the one that matches what happened.

/**
 * Case 1: a recall triggered by the user's message counts items whose relevance exceeds the threshold
 * (the user actually raised the topic). Only items that were injected are counted. Recalls with any
 * other trigger count nothing. Returns the item ids counted.
 */
export function countUserTopicUse(db: Db, result: RecallResult, config?: Partial<RetrieveConfig>): string[] {
  if (result.trigger !== 'user_message') return [];
  const cfg = resolveConfig(config);
  const ids = allEntries(result)
    .filter((e) => e.item.status !== 'superseded' && e.relevance > cfg.use_relevance_threshold)
    .map((e) => e.item.item_id);
  return bump(db, ids);
}

/** Case 2: the assistant explicitly searched for, cited by handle, or edited these items. */
export function countAssistantUse(db: Db, itemIds: Iterable<string>, _how: 'search' | 'cite' | 'edit'): string[] {
  return bump(db, itemIds);
}

/** Case 3: incremental compile judged, after the fact, that the assistant used these items in its reply. */
export function countCompileUse(db: Db, itemIds: Iterable<string>): string[] {
  return bump(db, itemIds);
}

/** +1 once per distinct existing item; unknown ids (forgotten since) are skipped. */
function bump(db: Db, itemIds: Iterable<string>): string[] {
  const done: string[] = [];
  for (const id of new Set(itemIds)) {
    if (!getItem(db, id)) continue;
    markUsed(db, id);
    done.push(id);
  }
  return done;
}

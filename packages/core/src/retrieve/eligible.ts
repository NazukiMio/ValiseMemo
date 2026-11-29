import type { Db } from '../store/db.ts';
import type { ItemRow } from '../store/items.ts';

export const REWRITE_FILTER = 'item_id NOT IN (SELECT item_id FROM rewrite_queue)';

export function scopeFilterFor(scopes: readonly string[]): string {
  return `(scope = 'global'${scopes.length ? ` OR scope IN (${scopes.map(() => '?').join(',')})` : ''})`;
}

/** Current memory-tier rows eligible for recall (bounded by both valid_from_ts and valid_to_ts). AG-1: never agenda rows. */
export function currentRecallRows(db: Db, now: number, scopes: readonly string[], _hybrid?: boolean): ItemRow[] {
  return db.prepare(
    `SELECT * FROM items
     WHERE tier = 'memory' AND status IN ('tentative', 'confirmed', 'contested')
       AND ${REWRITE_FILTER}
       AND (valid_to_ts IS NULL OR valid_to_ts >= ?)
       AND (valid_from_ts IS NULL OR valid_from_ts <= ?)
       AND ${scopeFilterFor(scopes)}`,
  ).all(now, now, ...scopes) as unknown as ItemRow[];
}

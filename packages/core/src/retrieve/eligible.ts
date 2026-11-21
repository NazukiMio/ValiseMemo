import type { Db } from '../store/db.ts';
import type { ItemRow } from '../store/items.ts';

export const REWRITE_FILTER = 'item_id NOT IN (SELECT item_id FROM rewrite_queue)';

export function scopeFilterFor(scopes: readonly string[]): string {
  return `(scope = 'global'${scopes.length ? ` OR scope IN (${scopes.map(() => '?').join(',')})` : ''})`;
}

/** Current rows for recall. Opt-in hybrid recall also excludes rows whose validity has not started. */
export function currentRecallRows(db: Db, now: number, scopes: readonly string[], hybrid: boolean): ItemRow[] {
  return db.prepare(
    `SELECT * FROM items
     WHERE status IN ('tentative', 'confirmed', 'contested')
       AND ${REWRITE_FILTER}
       AND (valid_to_ts IS NULL OR valid_to_ts >= ?)
       ${hybrid ? 'AND (valid_from_ts IS NULL OR valid_from_ts <= ?)' : ''}
       AND ${scopeFilterFor(scopes)}`,
  ).all(...(hybrid ? [now, now] : [now]), ...scopes) as unknown as ItemRow[];
}

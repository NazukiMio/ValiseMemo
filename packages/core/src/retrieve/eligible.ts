import type { Db } from '../store/db.ts';
import type { ItemRow } from '../store/items.ts';

export const REWRITE_FILTER = 'item_id NOT IN (SELECT item_id FROM rewrite_queue)';

/**
 * AG-3 round 4: the row (`alias`) cites no record that a sealed item also cites. Forgotten and notebook items count:
 * sealing is read at read time from every row that still links the record, never copied at write time only.
 */
export function sealedSourceFree(alias: string): string {
  return `NOT EXISTS (SELECT 1 FROM item_evidence se JOIN item_evidence sm ON sm.record_id = se.record_id
    JOIN items s ON s.item_id = sm.item_id WHERE se.item_id = ${alias}.item_id AND s.item_id <> ${alias}.item_id AND s.visibility = 'sealed')`;
}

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

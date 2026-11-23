// Write-time "applies when" cues (P4-cue-1): derived keys per item, bound to the item's row key. Never rendered,
// never audited, never exported. Read by recall (lexical keys) and by the vector channel (cue vectors).

import { createHash } from 'node:crypto';
import { nowTs, type Db } from './db.ts';
import type { ItemRow } from './items.ts';

export interface CueRow {
  item_id: string;
  row_key: string;
  status: 'ok' | 'failed';
  attempts: number;
  cues: string;
  prompt_hash: string;
  updated_ts: number;
}

export function cueRows(db: Db): Map<string, CueRow> {
  const rows = db.prepare('SELECT * FROM item_cues').all() as unknown as CueRow[];
  return new Map(rows.map((r) => [r.item_id, r]));
}

/**
 * Cues usable for each item right now: status ok and the stored row key equal to the item's live row key.
 * `rowKeyOf` is retrieve/hybrid.ts `rowKey` (passed in to keep the store free of retrieve imports).
 */
export function liveCues(db: Db, items: readonly ItemRow[], rowKeyOf: (item: ItemRow) => string): Map<string, string[]> {
  const out = new Map<string, string[]>();
  const has = db.prepare("SELECT 1 FROM item_cues WHERE status = 'ok' LIMIT 1").get();
  if (!has) return out;
  const rows = cueRows(db);
  for (const item of items) {
    const r = rows.get(item.item_id);
    if (!r || r.status !== 'ok' || r.row_key !== rowKeyOf(item)) continue;
    try {
      const cues = (JSON.parse(r.cues) as unknown[]).filter((c): c is string => typeof c === 'string' && !!c.trim());
      if (cues.length) out.set(item.item_id, cues);
    } catch {
      // A malformed row is ignored and regenerated when the item is next due.
    }
  }
  return out;
}

export function writeCues(db: Db, itemId: string, rowKey: string, cues: readonly string[], promptHash: string): void {
  db.prepare(`INSERT INTO item_cues (item_id, row_key, status, attempts, cues, prompt_hash, updated_ts) VALUES (?, ?, 'ok', 0, ?, ?, ?)
    ON CONFLICT(item_id) DO UPDATE SET row_key = excluded.row_key, status = 'ok', attempts = 0, cues = excluded.cues,
      prompt_hash = excluded.prompt_hash, updated_ts = excluded.updated_ts`).run(itemId, rowKey, JSON.stringify(cues), promptHash, nowTs());
}

/** One more failed attempt for this row key (a new row key starts again at 1). */
export function markCueFailure(db: Db, itemId: string, rowKey: string, promptHash: string): void {
  db.prepare(`INSERT INTO item_cues (item_id, row_key, status, attempts, cues, prompt_hash, updated_ts) VALUES (?, ?, 'failed', 1, '[]', ?, ?)
    ON CONFLICT(item_id) DO UPDATE SET
      attempts = CASE WHEN item_cues.row_key = excluded.row_key AND item_cues.status = 'failed' THEN item_cues.attempts + 1 ELSE 1 END,
      status = 'failed', row_key = excluded.row_key, cues = '[]', prompt_hash = excluded.prompt_hash, updated_ts = excluded.updated_ts`)
    .run(itemId, rowKey, promptHash, nowTs());
}

/** Removes cue rows of items that are no longer current or whose row changed (`keep`: item_id → live row key). */
export function pruneCues(db: Db, keep: ReadonlyMap<string, string>): number {
  let n = 0;
  for (const r of cueRows(db).values()) {
    if (keep.get(r.item_id) === r.row_key) continue;
    n += Number(db.prepare('DELETE FROM item_cues WHERE item_id = ?').run(r.item_id).changes);
  }
  return n;
}

export function cueId(itemId: string, rowKey: string, cue: string): string {
  return createHash('sha256').update(`${itemId}|${rowKey}|${cue}`).digest('hex').slice(0, 24);
}

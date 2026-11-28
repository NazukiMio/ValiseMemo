// Which items belong in the resident profile, and the profile a new session freezes (05 §5.4 step 5, M-fix-12).
// The eligibility test lives here only: the compile rewrite, the dirty check and the deterministic render all
// use it. Which visibility may enter is the IAM decision for `main` on the `profile` surface (iam/builtin.ts:
// open only, 06 §6.2); the SQL keeps the non-IAM filters.

import { type Db, getFlag, nowTs } from '../store/db.ts';
import { latestSnapshot } from '../store/injections.ts';
import { formatPersonIndexLine, indexEligiblePeople, isPersonItem } from '../store/people.ts';
import type { RetrieveConfig } from '../retrieve/config.ts';
import { estimateTokens } from '../retrieve/tokens.ts';
import { getItem, type ItemRow } from '../store/items.ts';
import { canRead } from '../iam/policy.ts';
import { MAIN } from '../iam/builtin.ts';

export const PROFILE_DIRTY = 'profile_dirty';
export const DEFAULT_PROFILE_BUDGET = 2000;

/** SQL condition on `items` for profile eligibility; two `?` parameters: now (unix seconds). */
const ELIGIBLE = `status = 'confirmed' AND suppressed = 0 AND parent_id IS NULL
  AND partition <> 'relation' AND subject = 'user'
  AND (valid_from_ts IS NULL OR valid_from_ts <= ?)
  AND (valid_to_ts IS NULL OR valid_to_ts > ?) AND item_id NOT IN (SELECT item_id FROM rewrite_queue)`;

/** May `main` read this item in its resident profile? */
export const profileReadable = (item: ItemRow): boolean => !isPersonItem(item) && canRead(MAIN, item, { surface: 'profile' });

export function profileEligible(db: Db, itemId: string, now = nowTs()): boolean {
  const item = db.prepare(`SELECT * FROM items WHERE item_id = ? AND ${ELIGIBLE}`).get(itemId, now, now) as unknown as ItemRow | undefined;
  return !!item && profileReadable(item);
}

/** Items the profile is built from, in priority order: locked self items and importance ≥ 3, then up to 8 others. */
export function profilePicks(db: Db, now = nowTs(), includes?: (item: ItemRow) => boolean): ItemRow[] {
  const items = db
    .prepare(
      `SELECT * FROM items WHERE ${ELIGIBLE}
       ORDER BY (partition = 'self' AND locked = 1) DESC, importance DESC, evidence_count DESC, created_tick ASC`,
    )
    .all(now, now) as unknown as ItemRow[];
  const readable = items.filter(profileReadable);
  const eligible = includes ? readable.filter(includes) : readable;
  const core = (i: ItemRow) => i.importance >= 3 || (i.partition === 'self' && i.locked === 1);
  return [...eligible.filter(core), ...eligible.filter((i) => !core(i)).slice(0, 8)];
}

export interface FrozenProfile {
  profile: string;
  /** null when the profile is a deterministic render (no valid model-written snapshot). */
  snapshot_id: string | null;
  profileItemIds: string[];
}

/**
 * The profile a new logical session freezes. The latest snapshot if it is still valid: the profile is not dirty
 * and every item in it is still eligible. Otherwise a deterministic render of the current eligible items, one
 * plain line each, within the budget, with no model call; it is not stored, so the snapshot table only ever
 * holds model-written profiles, and the next compile rebuilds the real one.
 */
export function frozenProfile(
  db: Db,
  budget = DEFAULT_PROFILE_BUDGET,
  includes?: (item: ItemRow) => boolean,
  opts?: { config?: Partial<RetrieveConfig>; excludedItemIds?: ReadonlySet<string> },
): FrozenProfile {
  const snap = latestSnapshot(db);
  const now = nowTs();
  const indexLine = formatPersonIndexLine(indexEligiblePeople(db, opts));
  const withIndex = (base: string) => {
    if (!indexLine) return base;
    const combined = base ? `${base}\n${indexLine}` : indexLine;
    return estimateTokens(combined) <= budget ? combined : base;
  };
  if (snap && getFlag(db, PROFILE_DIRTY) !== '1' && snap.item_ids.every((id) => {
    const item = includes ? getItem(db, id) : undefined;
    return (!includes || (!!item && includes(item))) && profileEligible(db, id, now);
  })) {
    return { profile: withIndex(snap.content), snapshot_id: snap.snapshot_id, profileItemIds: snap.item_ids };
  }
  const lines: string[] = [];
  const ids: string[] = [];
  for (const i of profilePicks(db, now, includes)) {
    const line = `- ${i.gist}${i.condition ? ` | if: ${i.condition}` : ''}`;
    if (estimateTokens([...lines, line].join('\n')) > budget) break;
    lines.push(line);
    ids.push(i.item_id);
  }
  return { profile: withIndex(lines.join('\n')), snapshot_id: null, profileItemIds: ids };
}

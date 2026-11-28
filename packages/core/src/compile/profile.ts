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

/** High-impact resident hard constraints that stay anchored in the profile's top slot. */
export function isHardConstraint(item: Pick<ItemRow, 'kind' | 'importance'>): boolean {
  return item.kind === 'boundary' || item.kind === 'directive' || (item.kind === 'style' && item.importance >= 2);
}

const constraintRank = (item: Pick<ItemRow, 'kind' | 'importance'>): number => {
  if (item.kind === 'boundary' || item.kind === 'directive') return 2;
  if (isHardConstraint(item)) return 1;
  return 0;
};

/** Items the profile is built from, in priority order: locked self, hard constraints, importance ≥ 3, then up to 8 others. */
export function profilePicks(db: Db, now = nowTs(), includes?: (item: ItemRow) => boolean): ItemRow[] {
  const items = db
    .prepare(
      `SELECT * FROM items WHERE ${ELIGIBLE}
       ORDER BY (partition = 'self' AND locked = 1) DESC, importance DESC, evidence_count DESC, created_tick ASC`,
    )
    .all(now, now) as unknown as ItemRow[];
  const readable = items.filter(profileReadable);
  const eligible = includes ? readable.filter(includes) : readable;
  const core = (i: ItemRow) => (i.partition === 'self' && i.locked === 1) || isHardConstraint(i) || i.importance >= 3;
  const coreItems = eligible.filter(core).sort((a, b) =>
    Number(b.partition === 'self' && b.locked === 1) - Number(a.partition === 'self' && a.locked === 1)
    || constraintRank(b) - constraintRank(a)
    || b.importance - a.importance
    || b.evidence_count - a.evidence_count
    || a.created_tick - b.created_tick,
  );
  return [...coreItems, ...eligible.filter((i) => !core(i)).slice(0, 8)];
}

/** Deterministic compact profile render with a `Constraints:` slot when hard constraints are present. */
export function renderDeterministicProfile(items: readonly ItemRow[], budget: number): { lines: string[]; ids: string[] } {
  const formatLine = (i: ItemRow) => `- ${i.gist}${i.condition ? ` | if: ${i.condition}` : ''}`;
  const constraints = items.filter(isHardConstraint);
  const general = items.filter((i) => !isHardConstraint(i));
  if (constraints.length === 0) {
    const lines: string[] = [];
    const ids: string[] = [];
    for (const i of items) {
      const line = formatLine(i);
      if (estimateTokens([...lines, line].join('\n')) > budget) break;
      lines.push(line);
      ids.push(i.item_id);
    }
    return { lines, ids };
  }
  const lines: string[] = [];
  const ids: string[] = [];
  const pushSection = (header: string, list: readonly ItemRow[]) => {
    if (!list.length) return;
    let addedHeader = false;
    for (const i of list) {
      const line = formatLine(i);
      const next = addedHeader ? [...lines, line] : [...lines, header, line];
      if (estimateTokens(next.join('\n')) > budget) break;
      if (!addedHeader) {
        lines.push(header);
        addedHeader = true;
      }
      lines.push(line);
      ids.push(i.item_id);
    }
  };
  pushSection('Constraints:', constraints);
  pushSection('Profile:', general);
  // Tight budget fallback: drop section headers so at least high-priority bullet(s) fit.
  if (ids.length === 0 && items.length > 0) {
    for (const i of items) {
      const line = formatLine(i);
      if (estimateTokens([...lines, line].join('\n')) > budget) break;
      lines.push(line);
      ids.push(i.item_id);
    }
  }
  return { lines, ids };
}

export interface FrozenProfile {
  profile: string;
  /** null when the profile is a deterministic render (no valid model-written snapshot). */
  snapshot_id: string | null;
  profileItemIds: string[];
}

/**
 * The profile a new logical session freezes. The latest snapshot if it is still valid: the profile is not dirty
 * and every item in it is still eligible. Otherwise a deterministic render of the current eligible items, within
 * the budget, with no model call; it is not stored, so the snapshot table only ever holds model-written profiles,
 * and the next compile rebuilds the real one.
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
  const { lines, ids } = renderDeterministicProfile(profilePicks(db, now, includes), budget);
  return { profile: withIndex(lines.join('\n')), snapshot_id: null, profileItemIds: ids };
}

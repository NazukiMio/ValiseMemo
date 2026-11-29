// Which items belong in the resident profile, and the profile a new session freezes (05 §5.4 step 5, M-fix-12).
// The eligibility test lives here only: the compile rewrite, the dirty check and the deterministic render all
// use it. Which visibility may enter is the IAM decision for `main` on the `profile` surface (iam/builtin.ts:
// open only, 06 §6.2); the SQL keeps the non-IAM filters.

import { type Db, getFlag, nowTs } from '../store/db.ts';
import { latestSnapshot } from '../store/injections.ts';
import { formatPersonIndexLine, indexEligiblePeople, isPersonItem } from '../store/people.ts';
import { resolveConfig, type RetrieveConfig } from '../retrieve/config.ts';
import { oneLine } from '../retrieve/render.ts';
import { formatIsoDate } from '../retrieve/time.ts';
import { estimateTokens } from '../retrieve/tokens.ts';
import { type ItemRow } from '../store/items.ts';
import { canRead, type Principal } from '../iam/policy.ts';
import { MAIN } from '../iam/builtin.ts';

export const PROFILE_DIRTY = 'profile_dirty';
export const DEFAULT_PROFILE_BUDGET = 2000;

/** SQL condition on `items` for profile eligibility; two `?` parameters: now (unix seconds). */
const ELIGIBLE = `tier = 'memory' AND status = 'confirmed' AND suppressed = 0 AND parent_id IS NULL
  AND partition <> 'relation' AND subject = 'user'
  AND (valid_from_ts IS NULL OR valid_from_ts <= ?)
  AND (valid_to_ts IS NULL OR valid_to_ts > ?) AND item_id NOT IN (SELECT item_id FROM rewrite_queue)`;

/** May `principal` read this item in its resident profile? */
export const profileReadable = (item: ItemRow, principal: Principal = MAIN): boolean =>
  !isPersonItem(item) && canRead(principal, item, { surface: 'profile' });

/** Routine events stay out of the resident profile and surface on-demand via `<recalled>`; milestone events (importance >= 4) stay resident. */
export function isProfileResidentKind(item: Pick<ItemRow, 'kind' | 'importance'>): boolean {
  return item.kind !== 'event' || item.importance >= 4;
}

function eligibleProfileItem(db: Db, itemId: string, now = nowTs(), principal: Principal = MAIN): ItemRow | undefined {
  const item = db.prepare(`SELECT * FROM items WHERE item_id = ? AND ${ELIGIBLE}`).get(itemId, now, now) as unknown as ItemRow | undefined;
  return item && profileReadable(item, principal) ? item : undefined;
}

export function profileEligible(db: Db, itemId: string, now = nowTs(), principal: Principal = MAIN): boolean {
  return !!eligibleProfileItem(db, itemId, now, principal);
}

/** High-impact resident hard constraints that stay anchored in the profile's top slot. */
export function isHardConstraint(item: Pick<ItemRow, 'kind' | 'importance'>): boolean {
  return item.kind === 'boundary' || item.kind === 'directive' || (item.kind === 'style' && item.importance >= 2);
}

const UNDATED_PROFILE_KINDS = new Set(['boundary', 'directive', 'style', 'persona', 'rule']);

/** True for time-anchored profile entries that should carry a compact `[YYYY-MM-DD]` date anchor. */
export function isDatedProfileKind(item: Pick<ItemRow, 'kind' | 'importance'>): boolean {
  return !isHardConstraint(item) && !UNDATED_PROFILE_KINDS.has(item.kind);
}

function formatLegacyProfileLine(item: Pick<ItemRow, 'gist' | 'condition'>): string {
  return `- ${oneLine(item.gist)}${item.condition ? ` | if: ${oneLine(item.condition)}` : ''}`;
}

/** Format one profile line, appending `[YYYY-MM-DD]` for dated items unless already present. */
export function formatProfileLine(
  item: Pick<ItemRow, 'kind' | 'importance' | 'gist' | 'condition' | 'valid_from_ts'>,
  tz?: string,
): string {
  const base = formatLegacyProfileLine(item);
  if (item.valid_from_ts == null || !isDatedProfileKind(item)) return base;
  const date = formatIsoDate(item.valid_from_ts, tz ?? resolveConfig().timezone);
  return base.includes(date) ? base : `${base} [${date}]`;
}

const constraintRank = (item: Pick<ItemRow, 'kind' | 'importance'>): number => {
  if (item.kind === 'boundary' || item.kind === 'directive') return 2;
  if (isHardConstraint(item)) return 1;
  return 0;
};

/** Items the profile is built from, in priority order: locked self, hard constraints, importance ≥ 3, then up to 8 others. */
export function profilePicks(db: Db, now = nowTs(), includes?: (item: ItemRow) => boolean, principal: Principal = MAIN): ItemRow[] {
  const items = db
    .prepare(
      `SELECT * FROM items WHERE ${ELIGIBLE}
       ORDER BY (partition = 'self' AND locked = 1) DESC, importance DESC, evidence_count DESC, created_tick ASC`,
    )
    .all(now, now) as unknown as ItemRow[];
  const readable = items.filter((i) => profileReadable(i, principal) && isProfileResidentKind(i));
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
export function renderDeterministicProfile(items: readonly ItemRow[], budget: number, tz?: string): { lines: string[]; ids: string[] } {
  const resolvedTz = tz ?? resolveConfig().timezone;
  const formatLine = (i: ItemRow) => formatProfileLine(i, resolvedTz);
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
  opts?: { config?: Partial<RetrieveConfig>; excludedItemIds?: ReadonlySet<string>; principal?: Principal },
): FrozenProfile {
  const snap = latestSnapshot(db);
  const now = nowTs();
  const tz = resolveConfig(opts?.config).timezone;
  const principal = opts?.principal ?? MAIN;
  const indexLine = principal.id === 'external' ? '' : formatPersonIndexLine(indexEligiblePeople(db, opts));
  const withIndex = (base: string) => {
    if (!indexLine) return base;
    const combined = base ? `${base}\n${indexLine}` : indexLine;
    return estimateTokens(combined) <= budget ? combined : base;
  };
  if (snap && getFlag(db, PROFILE_DIRTY) !== '1') {
    const snapItems: ItemRow[] = [];
    let valid = true;
    for (const id of snap.item_ids) {
      const item = eligibleProfileItem(db, id, now, principal);
      if (!item || (includes && !includes(item))) {
        valid = false;
        break;
      }
      snapItems.push(item);
    }
    if (valid) {
      let content = snap.content;
      // Upgrade legacy dateless deterministic snapshots in-memory while leaving custom snapshot text untouched.
      if (snapItems.length > 0 && content === snapItems.map(formatLegacyProfileLine).join('\n')) {
        const upgraded = snapItems.map((it) => formatProfileLine(it, tz)).join('\n');
        if (estimateTokens(upgraded) <= budget) content = upgraded;
      }
      return { profile: withIndex(content), snapshot_id: snap.snapshot_id, profileItemIds: snap.item_ids };
    }
  }
  const { lines, ids } = renderDeterministicProfile(profilePicks(db, now, includes, principal), budget, tz);
  return { profile: withIndex(lines.join('\n')), snapshot_id: null, profileItemIds: ids };
}

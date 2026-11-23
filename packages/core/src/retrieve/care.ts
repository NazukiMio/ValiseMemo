// §11.8: main's private care area and the usage note (IAM-1 milestone B, R2). The rule, texts and budget are the lab
// P5-private-1 ones, fixed before any result was seen:
//   - confirmed, current, not the assistant's self partition or persona, global, unsuppressed, not queued for rewrite, not forgotten and without
//     sensitive evidence for a cloud route (experienceForbiddenIds(db, true));
//   - and main's policy allows it on the `care` surface (iam/builtin.ts main-care: private, subject user, and
//     category health or trauma, or kind boundary or directive; sealed never);
//   - ranked by the resident profile's order; whole lines until header, note and lines fit 150 tokens.
// The area is frozen into the session profile with the profile items, so its items are never repeated in turn recall.

import type { Db } from '../store/db.ts';
import type { ItemRow } from '../store/items.ts';
import { experienceForbiddenIds } from '../store/experience.ts';
import { canRead, type Principal } from '../iam/policy.ts';
import type { MainPolicy } from '../iam/builtin.ts';
import { neutralizeTags, STATIC_INSTRUCTIONS } from './render.ts';
import { estimateTokens } from './tokens.ts';

export const CARE_NOTE = 'Private: use it to adjust tone and suggestions; mention it only when it helps the user right now; never put it into content meant for other people.';
export const CARE_HEADER = 'Private care (confirmed, always shown):';
export const CARE_BUDGET = 150;
/** The guide sentence the note replaces (render.ts STATIC_INSTRUCTIONS, the `<memory-private>` line). */
export const LEGACY_PRIVATE_SENTENCE = ' Use them with this user when it helps; never repeat them to anyone else or bring them up unprompted.';

/** The static guide for main's policy: legacy keeps today's sentence; topic and care replace it with the note. */
export function mainGuide(policy: MainPolicy): string {
  if (policy === 'legacy') return STATIC_INSTRUCTIONS;
  if (STATIC_INSTRUCTIONS.split(LEGACY_PRIVATE_SENTENCE).length !== 2) throw new Error('render.ts guide sentence changed: update LEGACY_PRIVATE_SENTENCE');
  return STATIC_INSTRUCTIONS.replace(LEGACY_PRIVATE_SENTENCE, ` ${CARE_NOTE}`);
}

export interface CareSelection {
  items: ItemRow[];
  lines: string[];
  /** Items the rule admits before the budget. */
  eligible: number;
}

const line = (i: ItemRow) => `- ${i.gist}${i.condition ? ` | if: ${i.condition}` : ''}`;

export function selectCare(db: Db, principal: Principal, now: number, budget = CARE_BUDGET): CareSelection {
  const forbidden = experienceForbiddenIds(db, true);
  const rows = (db.prepare(`SELECT * FROM items WHERE status = 'confirmed' AND suppressed = 0 AND parent_id IS NULL
    AND (valid_to_ts IS NULL OR valid_to_ts > ?) AND (valid_from_ts IS NULL OR valid_from_ts <= ?)
    AND item_id NOT IN (SELECT item_id FROM rewrite_queue)
    ORDER BY (partition = 'self' AND locked = 1) DESC, importance DESC, evidence_count DESC, created_tick ASC`).all(now, now) as unknown as ItemRow[])
    .filter((i) => i.partition !== 'self' && i.kind !== 'persona' && i.scope === 'global' && !forbidden.has(i.item_id) &&
      canRead(principal, i, { surface: 'care' }));
  const items: ItemRow[] = [];
  const lines: string[] = [];
  for (const i of rows) {
    const l = line(i);
    if (estimateTokens([CARE_HEADER, CARE_NOTE, ...lines, l].join('\n')) > budget) break;
    lines.push(l);
    items.push(i);
  }
  return { items, lines, eligible: rows.length };
}

/** The care section text, or '' when nothing was selected. */
export function careText(sel: CareSelection): string {
  return sel.lines.length ? [CARE_HEADER, CARE_NOTE, ...sel.lines].join('\n') : '';
}

/** Adds the care section to a rendered `<memory-profile>` block; builds one when the profile is empty. */
export function withCare(profile: string, text: string): string {
  if (!text) return profile;
  const t = neutralizeTags(text);
  if (!profile.trim()) return `<memory-profile>\n${t}\n</memory-profile>`;
  if (!/\n<\/memory-profile>\s*$/.test(profile)) throw new Error('profile is not a memory-profile block');
  return profile.replace(/\n<\/memory-profile>\s*$/, `\n\n${t}\n</memory-profile>`);
}

/** The usage note as the first line of a turn's `<memory-private>` section. */
export function noteTurnBlock(block: string): string {
  return block.replace('<memory-private>\n', `<memory-private>\n${CARE_NOTE}\n`);
}

/** A `<memory-private>` section that budget fitting left with only the note is dropped, like an empty section. */
export function dropNoteOnlySection(block: string): string {
  return block.replace(/<memory-private>\n[^\n]*\n<\/memory-private>\n?/g, (m) => (m.includes(CARE_NOTE) ? '' : m));
}

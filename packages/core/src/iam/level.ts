// Sensitivity levels c1–c4 (docs/11 §11.15). Never labelled by a model: computed here, in one place, from the item's
// visibility and category and the user's privacy config.
//
//   c4  sealed                                   never injected; only the owner looks at it
//   c3  private                                  main's one-to-one session, on topic or the owner's own question
//   c2  open, with a sensitive category          the user's own occasions (main); no other role, no sync
//   c1  open, no category, or a category the     every role
//       user explicitly configured as open
//
// "Configured as open" means an explicit `privacy.<category>: open` in the user's config. A preset alone (balanced
// maps `others` to open; local maps every category to open) never lowers a level: the built-in roles denied every
// category before AG-3, so this keeps the refactor byte-equal under every preset.

import type { PrivacyCategory, PrivacyLevel } from '../retrieve/config.ts';
import type { ItemRow } from '../store/items.ts';

export const LEVELS = ['c1', 'c2', 'c3', 'c4'] as const;
export type Level = (typeof LEVELS)[number];

/** The user's explicit per-category settings (`privacy.<category>` in the config); presets are not included. */
export type PrivacyOverrides = Partial<Record<PrivacyCategory, PrivacyLevel>>;

export function privacyClass(item: Pick<ItemRow, 'visibility'> & { category?: string | null }, overrides?: PrivacyOverrides): Level {
  if (item.visibility === 'sealed') return 'c4';
  if (item.visibility !== 'open') return 'c3';
  const category = item.category ?? null;
  if (category === null) return 'c1';
  return overrides?.[category as PrivacyCategory] === 'open' ? 'c1' : 'c2';
}

/** c3 and c4: the rows the `<memory-private>` and `private` markers are for. */
export const isPrivateLevel = (level: Level): boolean => level === 'c3' || level === 'c4';

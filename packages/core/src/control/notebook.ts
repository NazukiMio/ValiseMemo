import { PROFILE_DIRTY } from '../compile/profile.ts';
import { audit } from '../store/audit.ts';
import { type Db, setFlag, tx } from '../store/db.ts';
import { ECHOES_SQL } from '../store/forget.ts';
import { invalidateExperienceProfiles, isExperienceForgotten } from '../store/experience.ts';
import { getItem, type ItemRow } from '../store/items.ts';
import { applyLogicalForget, experienceLineage, lineageSources, maskSources } from './experience-forget.ts';

// The notebook (C5, keepsake mode): forgetting without deleting. A forgotten memory and its version chain stay in the
// store but are hidden everywhere the assistant or the compiler looks (the logical-forget mask: recall, care area,
// vector recall, archive lookup, compile and profile all skip experience_forgotten_items and mask the source spans,
// including the same-turn assistant echoes). Only the user sees it, through `valise notebook`. Restoring removes
// the mask, so the memory comes back exactly as it was. Deleting from the notebook is the physical forget.

export interface NotebookEntry {
  item_id: string;
  kind: string;
  gist: string;
  visibility: string;
  status: string;
}

export function notebookEntries(db: Db): NotebookEntry[] {
  return db.prepare(`SELECT i.item_id, i.kind, i.gist, i.visibility, i.status FROM experience_forgotten_items f
    JOIN items i USING (item_id) ORDER BY i.item_id`).all() as unknown as NotebookEntry[];
}

/** The item and its version chain, as forgetting would hide them. */
export function notebookLineage(db: Db, itemId: string): ItemRow[] {
  return getItem(db, itemId) ? experienceLineage(db, itemId) : [];
}

/** Forget into the notebook (user action from the CLI). Null when the item does not exist. */
export function forgetToNotebook(db: Db, itemId: string): { items: number; records: number } | null {
  return tx(db, () => {
    const lineage = notebookLineage(db, itemId);
    if (!lineage.length) return null;
    const r = applyLogicalForget(db, lineage, lineageSources(db, lineage.map((i) => i.item_id)));
    return { items: r.suppressedItems, records: r.maskedRecords };
  });
}

/** Take a memory (and the rest of its forgotten version chain) out of the notebook. Null when it is not in it. */
export function restoreFromNotebook(db: Db, itemId: string): { items: number } | null {
  return tx(db, () => {
    if (!isExperienceForgotten(db, itemId)) return null;
    const ids = experienceLineage(db, itemId).map((i) => i.item_id).filter((id) => isExperienceForgotten(db, id));
    const sources = lineageSources(db, ids).map((s) => s.record_id);
    const echoes = db.prepare(`${ECHOES_SQL("e.source = 'assistant' OR e.source LIKE 'tool:%'")} (?)`);
    const touched = new Set([...sources, ...sources.flatMap((id) => (echoes.all(id) as { record_id: string }[]).map((e) => e.record_id))]);
    db.prepare('DELETE FROM experience_forgotten_items WHERE item_id IN (SELECT value FROM json_each(?))').run(JSON.stringify(ids));
    // Spans are per record, not per item: clear the masks in the touched records, then mask again what is still
    // forgotten (masking is idempotent, so the rest of the notebook is simply masked again in full).
    db.prepare('DELETE FROM experience_forgotten_spans WHERE record_id IN (SELECT value FROM json_each(?))').run(JSON.stringify([...touched]));
    const rest = db.prepare('SELECT i.* FROM experience_forgotten_items f JOIN items i USING (item_id)').all() as unknown as ItemRow[];
    if (rest.length) maskSources(db, rest, lineageSources(db, rest.map((i) => i.item_id)));
    invalidateExperienceProfiles(db);
    setFlag(db, PROFILE_DIRTY, '1');
    audit(db, 'user', 'notebook_restore', 'items', undefined, { items: ids.length });
    return { items: ids.length };
  });
}

/** Item ids a notebook delete removes for good: one entry's forgotten chain, or the whole notebook. */
export function notebookDeleteTargets(db: Db, itemId: string | 'all'): string[] {
  if (itemId === 'all') return notebookEntries(db).map((e) => e.item_id);
  if (!isExperienceForgotten(db, itemId)) return [];
  return experienceLineage(db, itemId).map((i) => i.item_id).filter((id) => isExperienceForgotten(db, id));
}

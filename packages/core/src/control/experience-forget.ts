import { affectedExperienceClauses, type ExperienceSpan } from '../capture/experience.ts';
import { PROFILE_DIRTY } from '../compile/profile.ts';
import { contentKeys } from '../compile/content-keys.ts';
import { audit } from '../store/audit.ts';
import { type Db, setFlag } from '../store/db.ts';
import { invalidateExperienceInjections, invalidateExperienceProfiles } from '../store/experience.ts';
import { aliasesOf, type ItemRow } from '../store/items.ts';

/** Bidirectional version chain. A request to forget the subject also hides its old values. */
export function experienceLineage(db: Db, itemId: string): ItemRow[] {
  return db.prepare(`WITH RECURSIVE lineage(id) AS (
    SELECT ? UNION SELECT i.supersedes_id FROM items i JOIN lineage l ON i.item_id = l.id WHERE i.supersedes_id IS NOT NULL
    UNION SELECT i.item_id FROM items i JOIN lineage l ON i.supersedes_id = l.id
  ) SELECT i.* FROM lineage l JOIN items i ON i.item_id = l.id ORDER BY i.item_id`).all(itemId) as unknown as ItemRow[];
}

export interface ExperienceLineageSource {
  item_id: string;
  record_id: string;
  session_id: string;
  content: string;
  quote: string | null;
  tick: number;
}

export function lineageSources(db: Db, itemIds: readonly string[]): ExperienceLineageSource[] {
  return db.prepare(`SELECT e.item_id, r.record_id, r.session_id, r.content, e.quote, r.tick
    FROM item_evidence e JOIN records r USING (record_id)
    WHERE e.item_id IN (SELECT value FROM json_each(?)) ORDER BY r.record_id, e.item_id`).all(JSON.stringify(itemIds)) as unknown as ExperienceLineageSource[];
}

function sourceSpans(source: Pick<ExperienceLineageSource, 'content' | 'quote'>, item: ItemRow, withholdUnclear = true): ExperienceSpan[] {
  const gist = item.gist.toLowerCase();
  const aliases = aliasesOf(item).filter((alias) => [...alias].length >= 2).map((alias) => alias.toLowerCase());
  const keys = contentKeys(gist);
  const quotes = source.quote && source.content.includes(source.quote) ? affectedExperienceClauses(source.content, source.quote) : [];
  const candidates: { span: ExperienceSpan; score: number }[] = [];
  const delimiters = /[，,。！？!?；;\n]|\.(?!\d)/gu;
  let start = 0;
  for (const boundary of [...source.content.matchAll(delimiters), { index: source.content.length }]) {
    const end = boundary.index;
    const text = source.content.slice(start, end).toLowerCase();
    if (!quotes.length || quotes.some((quote) => start < quote.end && end > quote.start)) {
      const overlap = [...contentKeys(text)].filter((key) => keys.has(key)).length;
      if (text.includes(gist) || aliases.some((alias) => text.includes(alias))) candidates.push({ span: { start, end }, score: keys.size + 1 });
      else if (overlap >= 2) candidates.push({ span: { start, end }, score: overlap });
    }
    start = end + 1;
  }
  const highest = Math.max(0, ...candidates.map((value) => value.score));
  if (highest) return candidates.filter((value) => value.score === highest).map((value) => value.span);
  // Old data can lack a scoped quote. In that case keep other compiled items and withhold the uncertain raw range.
  return quotes.length ? quotes : withholdUnclear ? [{ start: 0, end: source.content.length }] : [];
}

export function applyLogicalForget(db: Db, lineage: ItemRow[], sources: ExperienceLineageSource[]): { suppressedItems: number; maskedRecords: number } {
  const byItem = new Map(lineage.map((row) => [row.item_id, row]));
  const insertItem = db.prepare('INSERT OR IGNORE INTO experience_forgotten_items (item_id) VALUES (?)');
  let suppressedItems = 0;
  for (const item of lineage) suppressedItems += Number(insertItem.run(item.item_id).changes);
  const masked = maskSources(db, lineage, sources);
  if (suppressedItems || masked.size) {
    invalidateExperienceInjections(db, [...byItem.keys()]);
    invalidateExperienceProfiles(db);
    setFlag(db, PROFILE_DIRTY, '1');
    audit(db, 'user', 'experience_logical_forget', 'items', undefined, { items: suppressedItems, records: masked.size });
  }
  return { suppressedItems, maskedRecords: masked.size };
}

/** Masks the items' spans in their source records and in the same-turn assistant and tool echoes; returns the masked records. */
export function maskSources(db: Db, lineage: ItemRow[], sources: ExperienceLineageSource[]): Set<string> {
  const byItem = new Map(lineage.map((row) => [row.item_id, row]));
  const insertSpan = db.prepare('INSERT OR IGNORE INTO experience_forgotten_spans (record_id, start, end) VALUES (?, ?, ?)');
  const masked = new Set<string>();
  const echoes = db.prepare(`SELECT record_id, content FROM records WHERE session_id = ? AND tick = ?
    AND (source = 'assistant' OR source LIKE 'tool:%')`);
  const mask = (recordId: string, spans: ExperienceSpan[]) => {
    for (const span of spans) {
      if (span.start < span.end && insertSpan.run(recordId, span.start, span.end).changes) masked.add(recordId);
    }
  };
  for (const source of sources) {
    const item = byItem.get(source.item_id);
    if (!item) continue;
    mask(source.record_id, sourceSpans(source, item));
    for (const echo of echoes.all(source.session_id, source.tick) as { record_id: string; content: string }[]) {
      mask(echo.record_id, sourceSpans({ ...echo, quote: null }, item, false));
    }
  }
  return masked;
}

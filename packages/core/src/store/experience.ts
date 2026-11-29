import { type Db, setFlag } from './db.ts';
import { forgetGeneration, FORGET_GENERATION } from './forget.ts';
import type { RecordRow } from './records.ts';
import { aliasesOf, privacyFeeds, type ItemRow } from './items.ts';
import { copiedFrom } from '../compile/content-keys.ts';
import type { ExperienceSpan } from '../capture/experience.ts';

export function isExperienceForgotten(db: Db, itemId: string): boolean {
  return !!db.prepare('SELECT 1 FROM experience_forgotten_items WHERE item_id = ?').get(itemId);
}

export function experienceHasMarkedSource(db: Db, itemId: string): boolean {
  return !!db.prepare(`SELECT 1 FROM item_evidence e JOIN records r USING (record_id)
    WHERE e.item_id = ? AND r.sensitivity = 'sensitive' LIMIT 1`).get(itemId);
}

export function experienceForbiddenIds(db: Db, cloud: boolean): Set<string> {
  const rows = db.prepare(`SELECT item_id FROM experience_forgotten_items UNION
    SELECT DISTINCT e.item_id FROM item_evidence e JOIN records r USING (record_id)
      WHERE ? = 1 AND r.sensitivity = 'sensitive'`).all(Number(cloud)) as { item_id: string }[];
  return new Set(rows.map((row) => row.item_id));
}

export function experienceForgottenSpans(db: Db, recordId: string): ExperienceSpan[] {
  return db.prepare('SELECT start, end FROM experience_forgotten_spans WHERE record_id = ? ORDER BY start, end').all(recordId) as unknown as ExperienceSpan[];
}

export function maskExperienceSpans(text: string, spans: readonly ExperienceSpan[]): string {
  if (!spans.length) return text;
  const characters = text.split('');
  for (const { start, end } of spans) characters.fill(' ', start, end);
  return characters.join('');
}

/** Render from the durable ledger without exposing logically forgotten source spans. */
export function experienceVisibleRecordText(db: Db, record: Pick<RecordRow, 'record_id' | 'content'>): string {
  return maskExperienceSpans(record.content, experienceForgottenSpans(db, record.record_id));
}

/** Explicit changes are allowed to invalidate old frozen profiles while ordinary compilation keeps them fixed. */
export function invalidateExperienceProfiles(db: Db): void {
  setFlag(db, FORGET_GENERATION, String(forgetGeneration(db) + 1));
}

/** Clear cached request copies that would otherwise carry stale versions or hidden source text. */
export function invalidateExperienceInjections(db: Db, itemIds: readonly string[]): void {
  db.prepare(`UPDATE injections SET rendered = '', item_ids = '[]', snapshot_id = NULL
    WHERE record_id IN (SELECT record_id FROM experience_forgotten_spans)
        OR EXISTS (SELECT 1 FROM json_each(injections.item_ids) ids
                   WHERE json_extract(ids.value, '$.item_id') IN (SELECT value FROM json_each(?)))
        OR snapshot_id IN (SELECT p.snapshot_id FROM profile_snapshots p, json_each(p.item_ids) ids
                          WHERE ids.value IN (SELECT value FROM json_each(?)))`).run(JSON.stringify(itemIds), JSON.stringify(itemIds));
}

type ExperienceSource = Pick<RecordRow, 'record_id' | 'session_id' | 'tick' | 'source' | 'sensitivity'> & { content?: string };

/** Request-turn echoes inherit the user's protected source and any private memory shown on that turn. */
export function experienceRecordPrivacy(db: Db, record: ExperienceSource): 'open' | 'private' | 'sealed' {
  const inherited = record.source === 'assistant' || record.source.startsWith('tool:');
  const protection = db.prepare(`WITH turn_sources AS (
      SELECT record_id, sensitivity, meta FROM records WHERE record_id = ?
      UNION ALL SELECT record_id, sensitivity, meta FROM records WHERE ? = 1 AND session_id = ? AND tick = ? AND source = 'user'
    ) SELECT
      EXISTS (SELECT 1 FROM turn_sources s JOIN item_evidence e USING (record_id) JOIN items i USING (item_id)
        WHERE i.visibility = 'sealed' AND ${privacyFeeds('i')} AND (? = 1 OR i.item_id NOT IN (SELECT item_id FROM experience_forgotten_items))) AS sealed,
      EXISTS (SELECT 1 FROM turn_sources s WHERE s.sensitivity = 'sensitive' OR (? = 1 AND json_extract(s.meta, '$.experience_private_injected') = 1)
        OR EXISTS (SELECT 1 FROM item_evidence e JOIN items i USING (item_id) WHERE e.record_id = s.record_id AND i.visibility = 'private' AND ${privacyFeeds('i')}
          AND (? = 1 OR i.item_id NOT IN (SELECT item_id FROM experience_forgotten_items)))
        OR (? = 1 AND EXISTS (SELECT 1 FROM injections i, json_each(i.item_ids) entry WHERE i.record_id = s.record_id
          AND json_extract(entry.value, '$.visibility') = 'private'))) AS protected`).get(
    record.record_id, Number(inherited), record.session_id, record.tick, Number(inherited), Number(inherited), Number(inherited), Number(inherited),
  ) as { sealed: number; protected: number };
  if (protection.sealed) return 'sealed';
  if (protection.protected || record.sensitivity === 'sensitive') return 'private';
  if (inherited) {
    const row = db.prepare(`SELECT t.frozen_ids, s.care_items
      FROM records r
      LEFT JOIN v2_turns t ON t.record_id = r.record_id
      LEFT JOIN v2_sessions s ON s.session_id = r.session_id
      WHERE r.session_id = ? AND r.tick = ? AND r.source = 'user'
      ORDER BY r.rowid DESC LIMIT 1`).get(record.session_id, record.tick) as { frozen_ids: string | null; care_items: string | null } | undefined;
    let careIds: string[] = [];
    if (row?.frozen_ids != null) {
      try {
        const parsed = JSON.parse(row.frozen_ids) as { care?: unknown };
        if (Array.isArray(parsed.care)) careIds = parsed.care.filter((id): id is string => typeof id === 'string');
      } catch {
        careIds = [];
      }
    } else if (row?.care_items) {
      try {
        const parsed = JSON.parse(row.care_items) as unknown;
        if (Array.isArray(parsed)) careIds = parsed.filter((id): id is string => typeof id === 'string');
      } catch {
        careIds = [];
      }
    }
    if (careIds.length) {
      const content = record.content ?? (db.prepare('SELECT content FROM records WHERE record_id = ?').get(record.record_id) as { content: string } | undefined)?.content ?? '';
      if (content.trim()) {
        const lower = content.toLowerCase();
        const items = db.prepare(`SELECT gist, detail, condition, aliases FROM items
          WHERE item_id IN (SELECT value FROM json_each(?))
            AND item_id NOT IN (SELECT item_id FROM experience_forgotten_items)`).all(JSON.stringify(careIds)) as Pick<ItemRow, 'gist' | 'detail' | 'condition' | 'aliases'>[];
        for (const item of items) {
          if (copiedFrom(content, item)) return 'private';
          if (aliasesOf(item).some((a) => [...a].length >= 2 && lower.includes(a.toLowerCase()))) return 'private';
        }
      }
    }
  }
  return 'open';
}

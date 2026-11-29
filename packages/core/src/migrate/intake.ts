// MIGRATE-1: reviewing intake (06 §6.4). Migration writes memory-file paragraphs and the old agent's failures as
// `proposed` intake entries on low-trust carrier records; nothing in intake is compiled, recalled or searchable until
// the user accepts it. Accept makes a `user_confirmed` item through the existing accepted-intake rule
// (store/items.ts `acceptedIntake`); reject only changes the status. Every action writes an ids-only audit row.
//
// `--conflicts-only` matching (content keys: CJK bigrams and Latin words, subject marker and function words removed,
// compile/content-keys.ts). For an entry's keys E and each current item's keys I (confirmed or tentative, any
// visibility, not forgotten):
// - covered:  |E ∩ I| >= SHARED_MIN and |E ∩ I| / |E| >= COVERED_SHARE for some item, and none of the entry's keys
//             unshared between the two (either side) carries a value (a digit, or a CJK number, weekday or date
//             character: 周三 vs 周四 shares most keys but disagrees; 5 km vs 10 km too)  → hidden;
// - conflict: not covered, but some item shares >= SHARED_MIN keys (same topic, other content) → shown, with the item;
// - absent:   no item shares SHARED_MIN keys → shown.
// A leading memory ref (M01, U15) is an id, not content, and is left out. Failures are corrections and are always shown. The class is computed when listing, so it follows compile progress.

import { clipAtClause } from '../capture/directives.ts';
import { contentKeys, isContentKey, SHARED_MIN } from '../compile/content-keys.ts';
import { privacyLevel, resolveConfig, PRIVACY_CATEGORIES, type PrivacyCategory } from '../retrieve/config.ts';
import { privacyRetrieveConfig, privacyState } from '../service/privacy.ts';
import { audit } from '../store/audit.ts';
import { nowTs, tx, type Db } from '../store/db.ts';
import { createItem, GIST_MAX_CHARS, KINDS, type ItemRow, type Kind, type Visibility } from '../store/items.ts';

/** Share of an entry's content keys an item must hold to count as covering it (MIGRATE-1, pinned by paired tests). */
export const COVERED_SHARE = 0.5;

export type MatchClass = 'covered' | 'conflict' | 'absent' | 'failure';

export interface IntakeRow {
  intake_id: string;
  record_id: string;
  feed: string;
  url: string | null;
  title: string;
  summary: string;
  assessment: string | null;
  status: string;
  promoted_item_id: string | null;
  created_ts: number;
}

export interface IntakeView extends IntakeRow {
  kind: 'memory_file' | 'failure' | 'other';
  match: MatchClass;
  /** The item a `conflict` entry overlaps most (or the covering item), if any. */
  item?: { item_id: string; gist: string };
}

const keys = (t: string) => new Set([...contentKeys(t)].filter(isContentKey));
/** A key that carries a value: a digit, or a CJK number, weekday or date character. */
const VALUE_KEY = /[0-9一二三四五六七八九十两半周日天年月号点]/;

function currentItems(db: Db): Pick<ItemRow, 'item_id' | 'gist' | 'detail' | 'condition'>[] {
  return db.prepare(`SELECT item_id, gist, detail, condition FROM items WHERE tier = 'memory' AND status IN ('confirmed', 'tentative') AND suppressed = 0
    AND item_id NOT IN (SELECT item_id FROM experience_forgotten_items)`).all() as unknown as Pick<ItemRow, 'item_id' | 'gist' | 'detail' | 'condition'>[];
}

/** The match class of one text against the current items. */
export function matchEntry(text: string, items: Pick<ItemRow, 'item_id' | 'gist' | 'detail' | 'condition'>[]): { match: Exclude<MatchClass, 'failure'>; item?: { item_id: string; gist: string } } {
  const e = keys(text.replace(/^\s*(?:[-*]\s+)?[A-Z]{1,3}\d{1,4}\b[:.]?\s*/, ''));
  if (!e.size) return { match: 'absent' };
  let best: { shared: number; item: (typeof items)[number] } | undefined;
  for (const i of items) {
    const k = keys([i.gist, i.detail, i.condition].filter(Boolean).join(' '));
    let shared = 0;
    for (const x of e) if (k.has(x)) shared++;
    const valueDiffers = [...e].some((x) => !k.has(x) && VALUE_KEY.test(x)) || [...k].some((x) => !e.has(x) && VALUE_KEY.test(x));
    if (shared >= SHARED_MIN && shared / e.size >= COVERED_SHARE && !valueDiffers) return { match: 'covered', item: { item_id: i.item_id, gist: i.gist } };
    if (!best || shared > best.shared) best = { shared, item: i };
  }
  return best && best.shared >= SHARED_MIN ? { match: 'conflict', item: { item_id: best.item.item_id, gist: best.item.gist } } : { match: 'absent' };
}

export function listIntake(db: Db, opts: { status?: string; feed?: string; conflictsOnly?: boolean } = {}): IntakeView[] {
  const status = opts.status ?? 'proposed';
  const rows = db.prepare(`SELECT * FROM intake WHERE (? = 'all' OR status = ?) AND (? IS NULL OR feed = ?) ORDER BY rowid`)
    .all(status, status, opts.feed ?? null, opts.feed ?? null) as unknown as IntakeRow[];
  const items = currentItems(db);
  const out: IntakeView[] = [];
  for (const r of rows) {
    const a = r.assessment ? JSON.parse(r.assessment) as { kind?: string } : {};
    const kind = a.kind === 'memory_file' || a.kind === 'failure' ? a.kind : 'other';
    const view: IntakeView = kind === 'failure' ? { ...r, kind, match: 'failure' } : { ...r, kind, ...matchEntry(r.summary, items) };
    if (opts.conflictsOnly && view.match === 'covered') continue;
    out.push(view);
  }
  return out;
}

export class IntakeError extends Error {
  override name = 'IntakeError';
}

function getIntake(db: Db, id: string): IntakeRow {
  const row = db.prepare('SELECT * FROM intake WHERE intake_id = ?').get(id) as IntakeRow | undefined;
  if (!row) throw new IntakeError(`no intake entry ${id}`);
  if (row.status !== 'proposed' && row.status !== 'assessed' && row.status !== 'new') throw new IntakeError(`intake entry ${id} is already ${row.status}`);
  return row;
}

export interface AcceptOptions { kind?: string; gist?: string; category?: string; private?: boolean }

/**
 * The user accepts an entry: it becomes a confirmed `user_confirmed` item whose evidence is the entry's carrier
 * record. A failure describes an error, not the fact, so the user must give the corrected fact as `gist`.
 */
export function acceptIntake(db: Db, id: string, opts: AcceptOptions = {}): ItemRow {
  return tx(db, () => {
    const row = getIntake(db, id);
    const a = row.assessment ? JSON.parse(row.assessment) as { kind?: string } : {};
    if (a.kind === 'failure' && !opts.gist?.trim()) throw new IntakeError('a failure entry describes an error: give the corrected fact with --gist');
    const kind = (opts.kind ?? 'fact') as Kind;
    if (!(KINDS as readonly string[]).includes(kind) || kind === 'persona' || kind === 'rule') throw new IntakeError(`--kind must be one of ${KINDS.filter((k) => k !== 'persona' && k !== 'rule').join(', ')}`);
    let category: PrivacyCategory | undefined;
    if (opts.category !== undefined) {
      if (!(PRIVACY_CATEGORIES as readonly string[]).includes(opts.category)) throw new IntakeError(`--category must be one of ${PRIVACY_CATEGORIES.join(', ')}`);
      category = opts.category as PrivacyCategory;
    }
    let mode: ReturnType<typeof privacyRetrieveConfig>;
    try {
      mode = privacyRetrieveConfig(privacyState(db).level);
    } catch {
      mode = { privacy_mode: 'balanced' };
    }
    const level = privacyLevel(resolveConfig(mode), category ?? null);
    // The user accepts it, so `ask` needs no further consent; it stays out of open surfaces.
    const visibility: Visibility = opts.private ? 'private' : level === 'sealed' ? 'sealed' : level === 'open' ? 'open' : 'private';
    const text = (opts.gist ?? row.summary).trim();
    const gist = clipAtClause(text, GIST_MAX_CHARS);
    db.prepare("UPDATE intake SET status = 'accepted' WHERE intake_id = ?").run(id);
    const item = createItem(db, {
      partition: 'user', kind, gist, ...(gist !== text && { detail: text }), importance: 2, source_type: 'user_confirmed', status: 'confirmed',
      visibility, evidence: [row.record_id], ...(category && { category }),
    }, 'user');
    db.prepare('UPDATE intake SET promoted_item_id = ? WHERE intake_id = ?').run(item.item_id, id);
    audit(db, 'user', 'intake_accept', id, undefined, { item_id: item.item_id, at: nowTs() });
    return item;
  });
}

export function rejectIntake(db: Db, id: string): void {
  tx(db, () => {
    getIntake(db, id);
    db.prepare("UPDATE intake SET status = 'rejected' WHERE intake_id = ?").run(id);
    audit(db, 'user', 'intake_reject', id);
  });
}

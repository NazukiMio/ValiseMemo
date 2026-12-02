import { type Db, tx, newId, nowTs } from './db.ts';
import { audit, type Actor } from './audit.ts';
import { currentTick, getRecord } from './records.ts';
import { redact } from '../capture/redact.ts';
import { isCjk } from '../retrieve/tokenize.ts';
import { deleteItemVectors } from './vectors.ts';
import type { PrivacyCategory } from '../retrieve/config.ts';

export type Partition = 'user' | 'relation' | 'self' | 'procedural';
export type Kind =
  | 'preference' | 'fact' | 'directive' | 'boundary' | 'plan' | 'event' | 'persona'
  | 'style' | 'procedure' | 'commitment' | 'rule' | 'environment' | 'pointer';
export type Status = 'candidate' | 'tentative' | 'confirmed' | 'contested' | 'superseded' | 'archived';
export type SourceType = 'user_stated' | 'user_confirmed' | 'assistant_inferred' | 'subagent';
/**
 * `context`: a record the model saw and copied words from without citing it (04 §4.6). It exists only so
 * forgetting reaches the item; it never counts as evidence (evidence_count, status rules, origin checks).
 */
export type EvidenceRelation = 'origin' | 'supports' | 'contradicts' | 'context';

/** Placeholder text of an item whose forgotten words were removed and that waits for a rewrite (04 §4.6). */
export const PENDING_REWRITE = '[pending rewrite]';

export const KINDS: readonly Kind[] = [
  'preference', 'fact', 'directive', 'boundary', 'plan', 'event', 'persona',
  'style', 'procedure', 'commitment', 'rule', 'environment', 'pointer',
];
export const GIST_MAX_CHARS = 120;
/** AG-1: agenda gists are shorter than memory gists (docs/13 §13.4), same script-aware units. */
export const AGENDA_GIST_MAX_CHARS = 60;

/** AG-1 (docs/13 §13.3): memory is the default tier; agenda rows are dated events and plans kept apart from memory. */
export type Tier = 'memory' | 'agenda';
export const OCCURS_PRECISIONS = ['day', 'weekend', 'week', 'month', 'season', 'year', 'approx'] as const;
export type OccursPrecision = (typeof OCCURS_PRECISIONS)[number];
/**
 * SQL filter for read paths that feed the model (profile, recall, care, people, compile supply). Agenda rows never
 * reach the model in AG-1; every `FROM items` site is classified in test/repo/item-read-paths.test.ts.
 */
export const MEMORY_TIER = "tier = 'memory'";
/** The same filter for a query that aliases items as `alias`. */
export const memoryTier = (alias: string): string => `${alias}.tier = 'memory'`;
/**
 * AG-1c: which items feed record-level privacy (a protected source record, withheld compile input, handoff carry,
 * archive access). Every memory row does. An agenda row does when it is sealed, when its category is health, money,
 * intimacy or trauma, or when it carries any category and is not open: the user's privacy config is applied to the
 * row's visibility when it is written, so a category the config makes private or sealed (e.g. `others: sealed`) shows
 * up there. A plain private timeline entry (no category) does not spread privacy onto memory from the same turns.
 */
const FEED_CATEGORIES = "('health', 'money', 'intimacy', 'trauma')";
export const privacyFeeds = (alias: string): string =>
  `(${alias}.tier = 'memory' OR ${alias}.visibility = 'sealed' OR ${alias}.category IN ${FEED_CATEGORIES}` +
  ` OR (${alias}.category IS NOT NULL AND ${alias}.visibility <> 'open'))`;
/** The same rule for a row in hand. */
export const feedsPrivacy = (item: Pick<ItemRow, 'tier' | 'category' | 'visibility'>): boolean =>
  item.tier !== 'agenda' || item.visibility === 'sealed' || ['health', 'money', 'intimacy', 'trauma'].includes(item.category ?? '') ||
  (item.category != null && item.visibility !== 'open');
/** True for an agenda row (rows read before the AG-1 migration have no tier and are memory). */
export const isAgenda = (item: Pick<ItemRow, 'tier'>): boolean => item.tier === 'agenda';
export const GIST_MAX_RAW_CHARS = GIST_MAX_CHARS * 2;

function gistHalfUnits(text: string): number {
  let total = 0;
  for (const ch of text) total += isCjk(ch) ? 2 : 1;
  return total;
}

/** Script-aware gist length in CJK-equivalent units (`1.0` per CJK char, `0.5` per non-CJK char). */
export function gistUnits(text: string): number {
  return gistHalfUnits(text) / 2;
}

/** True when `text` fits inside `maxUnits` CJK-equivalent units (`120` CJK / `240` Latin chars by default). */
export function gistFits(text: string, maxUnits = GIST_MAX_CHARS): boolean {
  return gistHalfUnits(text) <= maxUnits * 2;
}

/** Clip `text` by code point so it fits within `maxUnits` CJK-equivalent units. */
export function clipGist(text: string, maxUnits = GIST_MAX_CHARS): string {
  const limit = maxUnits * 2;
  let used = 0;
  let out = '';
  for (const ch of text) {
    const cost = isCjk(ch) ? 2 : 1;
    if (used + cost > limit) break;
    used += cost;
    out += ch;
  }
  return out;
}

export interface ItemRow {
  item_id: string;
  partition: Partition;
  kind: Kind;
  gist: string;
  detail: string | null;
  status: Status;
  importance: number;
  source_type: SourceType;
  visibility: Visibility;
  /** Retrieval aliases as a JSON array (M-fix-14): indexed for recall, never rendered, never audited. */
  aliases: string;
  scope: string;
  parent_id: string | null;
  condition: string | null;
  supersedes_id: string | null;
  valid_from_ts: number | null;
  valid_to_ts: number | null;
  suppressed: number;
  locked: number;
  evidence_count: number;
  use_count: number;
  last_used_tick: number | null;
  last_evidence_tick: number;
  created_tick: number;
  updated_ts: number;
  version: number;
  /** Structured subject of the memory ('user' or 'person:<person_id>', docs/10). */
  subject?: string;
  /** Privacy category from the compile reply (IAM-1); null for items written before it or without one. */
  category?: PrivacyCategory | null;
  /** AG-1 tier: 'memory' (default) or 'agenda'. */
  tier?: Tier;
  /** AG-1: when the event or plan happens (inclusive local days, stored as local noon), not when the information holds. */
  occurs_from_ts?: number | null;
  occurs_to_ts?: number | null;
  occurs_precision?: OccursPrecision | null;
}

// ---- state machine (04 §4.5) ----
// Physical deletion (discard of a candidate, user forget) is not a status and lives outside this table.

const TRANSITIONS: Record<Status, readonly Status[]> = {
  candidate: ['tentative', 'confirmed', 'archived'],
  tentative: ['confirmed', 'superseded', 'archived'],
  confirmed: ['contested', 'superseded', 'archived'],
  contested: ['confirmed', 'superseded', 'archived'],
  superseded: ['archived'],
  // Revival when new evidence arrives for an archived item.
  archived: ['tentative', 'confirmed'],
};

export function canTransition(from: Status, to: Status): boolean {
  return TRANSITIONS[from].includes(to);
}

/** Which statuses go into the memory block on their own (search-only ones excluded). */
export function isInjectable(status: Status): boolean {
  return status === 'tentative' || status === 'confirmed' || status === 'contested';
}

/** Initial status for a new item from where it came from (04 §4.5, 06 §6.3). */
export function initialStatus(sourceType: SourceType): Status {
  return sourceType === 'user_stated' || sourceType === 'user_confirmed' ? 'confirmed' : 'tentative';
}

/** Where a memory may show up (06 §6.2): open (profile, recall), private (topic-matched recall only), sealed (never injected). */
export type Visibility = 'open' | 'private' | 'sealed';
export const VISIBILITY_RANK: Readonly<Record<Visibility, number>> = { open: 0, private: 1, sealed: 2 };

/** Most aliases an item keeps (extract gives at most 5; a supplement unions up to this). */
export const ALIASES_MAX = 8;

/** Redacted, trimmed, de-duplicated aliases as stored JSON; an alias that redaction touched is dropped. */
export function cleanAliases(list: readonly string[] | undefined): string {
  const out: string[] = [];
  for (const a of list ?? []) {
    const t = a.trim();
    if (!t || redact(t).text !== t || out.includes(t)) continue;
    out.push(t);
    if (out.length >= ALIASES_MAX) break;
  }
  return JSON.stringify(out);
}

export function aliasesOf(item: Pick<ItemRow, 'aliases'>): string[] {
  try {
    const v = JSON.parse(item.aliases ?? '[]') as unknown;
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

export class VersionConflict extends Error {}
export class LockedItem extends Error {}
export class IllegalTransition extends Error {}

// ---- create / read ----

export interface CreateItemInput {
  partition: Partition;
  kind: Kind;
  gist: string;
  source_type: SourceType;
  status?: Status;
  detail?: string;
  importance?: 1 | 2 | 3 | 4;
  visibility?: Visibility;
  /** Retrieval aliases (words the user might use for this topic). Redacted, capped, never rendered. */
  aliases?: string[];
  scope?: string;
  parent_id?: string;
  condition?: string;
  supersedes_id?: string;
  valid_from_ts?: number;
  valid_to_ts?: number;
  locked?: boolean;
  /** Records this item is derived from; first one is the origin. */
  evidence?: string[];
  /** Structured subject ('user' or 'person:<person_id>'). */
  subject?: string;
  /** Privacy category the compile parsed (IAM-1). Stored only when given. */
  category?: PrivacyCategory;
  /** AG-1: 'agenda' needs occurs_from_ts, occurs_to_ts and occurs_precision (written by the agenda pass). */
  tier?: Tier;
  occurs_from_ts?: number;
  occurs_to_ts?: number;
  occurs_precision?: OccursPrecision;
}

export function createItem(db: Db, input: CreateItemInput, actor: Actor = 'compiler'): ItemRow {
  if (!KINDS.includes(input.kind)) throw new Error(`unknown kind: ${input.kind}`);
  if (input.subject !== undefined && input.subject !== 'user' && !/^person:[a-z0-9_-]+$/i.test(input.subject)) {
    throw new Error(`invalid item subject: ${JSON.stringify(input.subject)}`);
  }
  const gist = redact(input.gist).text;
  if (!gistFits(gist)) throw new Error(`gist longer than ${GIST_MAX_CHARS} CJK / ${GIST_MAX_RAW_CHARS} Latin chars`);
  const agenda = input.tier === 'agenda';
  if (input.tier !== undefined && input.tier !== 'memory' && !agenda) throw new Error(`unknown tier: ${JSON.stringify(input.tier)}`);
  const occurs = [input.occurs_from_ts, input.occurs_to_ts, input.occurs_precision];
  if (agenda && occurs.some((v) => v == null)) throw new Error('an agenda item needs occurs_from_ts, occurs_to_ts and occurs_precision');
  if (agenda && input.kind !== 'event' && input.kind !== 'plan') throw new Error(`an agenda item is an event or a plan, not ${input.kind}`);
  if (agenda && !gistFits(gist, AGENDA_GIST_MAX_CHARS)) throw new Error(`agenda gist longer than ${AGENDA_GIST_MAX_CHARS} CJK / ${AGENDA_GIST_MAX_CHARS * 2} Latin chars`);
  if (input.occurs_precision != null && !OCCURS_PRECISIONS.includes(input.occurs_precision)) throw new Error(`unknown occurs_precision: ${JSON.stringify(input.occurs_precision)}`);
  if (input.locked && actor !== 'user') throw new LockedItem('only the user can create locked (canon) items');
  if (input.source_type === 'subagent' && input.status && input.status !== 'tentative' && input.status !== 'candidate') {
    throw new Error('subagent-sourced items can only start as tentative or candidate');
  }
  if (input.source_type === 'assistant_inferred' && input.status === 'confirmed') {
    throw new Error('assistant_inferred items start as tentative or candidate, never confirmed (05 §5.4)');
  }
  return tx(db, () => {
    // Source constraints from the evidence itself (06 §6.3), not from what the caller claims.
    const evidence = (input.evidence ?? []).map((id) => {
      const r = getRecord(db, id);
      if (!r) throw new Error(`evidence record not found: ${id}`);
      return r;
    });
    if (input.source_type === 'user_stated' && actor !== 'user' && evidence[0]?.source !== 'user') {
      throw new Error('user_stated items need their origin evidence (the first record) to be a source=user record');
    }
    const status = input.status ?? initialStatus(input.source_type);
    if (status === 'confirmed' && actor !== 'user' && evidence.length > 0 && !evidence.some((r) => countsForConfirm(db, r))) {
      throw new Error('an item whose evidence is all trust=low (host records ignored) cannot be confirmed');
    }
    if (input.source_type === 'user_confirmed' && actor !== 'user' && !evidence.some((r) => r.source === 'user' || acceptedIntake(db, r.record_id))) {
      throw new Error('user_confirmed items need a source=user record or an accepted intake row as evidence (06 §6.4)');
    }
    const tick = currentTick(db);
    const row: ItemRow = {
      item_id: newId('it'),
      partition: input.partition,
      kind: input.kind,
      gist,
      detail: input.detail == null ? null : redact(input.detail).text,
      status,
      importance: input.importance ?? 2,
      source_type: input.source_type,
      visibility: input.visibility ?? 'open',
      aliases: cleanAliases(input.aliases),
      scope: input.scope ?? 'global',
      parent_id: input.parent_id ?? null,
      condition: input.condition == null ? null : redact(input.condition).text,
      supersedes_id: input.supersedes_id ?? null,
      valid_from_ts: input.valid_from_ts ?? null,
      valid_to_ts: input.valid_to_ts ?? null,
      suppressed: 0,
      locked: input.locked ? 1 : 0,
      evidence_count: Math.max(1, input.evidence?.length ?? 1),
      use_count: 0,
      last_used_tick: null,
      last_evidence_tick: tick,
      created_tick: tick,
      updated_ts: nowTs(),
      version: 1,
      subject: input.subject ?? 'user',
      ...(input.category && { category: input.category }),
      // Only set when given, so memory rows written without them stay byte-identical to pre-AG-1 rows (audit meta).
      ...(agenda && { tier: 'agenda' as const }),
      ...(input.occurs_from_ts != null && { occurs_from_ts: input.occurs_from_ts }),
      ...(input.occurs_to_ts != null && { occurs_to_ts: input.occurs_to_ts }),
      ...(input.occurs_precision != null && { occurs_precision: input.occurs_precision }),
    };
    const cols = Object.keys(row) as (keyof ItemRow)[];
    db.prepare(`INSERT INTO items (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).run(
      ...cols.map((c) => row[c] ?? null),
    );
    (input.evidence ?? []).forEach((recordId, i) => {
      db.prepare('INSERT INTO item_evidence (item_id, record_id, relation) VALUES (?, ?, ?)').run(
        row.item_id,
        recordId,
        i === 0 ? 'origin' : 'supports',
      );
    });
    // Metadata only: gist / detail / condition stay out of the audit log (M0-fix-3 H3).
    const { gist: _g, detail: _d, condition: _c, aliases: _a, ...meta } = row;
    audit(db, actor, 'create', row.item_id, undefined, meta);
    return row;
  });
}

export function getItem(db: Db, itemId: string): ItemRow | undefined {
  return db.prepare('SELECT * FROM items WHERE item_id = ?').get(itemId) as ItemRow | undefined;
}

function mustGet(db: Db, itemId: string): ItemRow {
  const it = getItem(db, itemId);
  if (!it) throw new Error(`item not found: ${itemId}`);
  return it;
}

// ---- update ----

export type ItemPatch = { aliases?: string[] } & Partial<
  Pick<ItemRow, 'gist' | 'detail' | 'importance' | 'visibility' | 'scope' | 'condition' | 'valid_from_ts' | 'valid_to_ts' | 'suppressed' | 'locked'>
>;

const PATCHABLE: ReadonlySet<string> = new Set<keyof ItemPatch>([
  'gist', 'detail', 'importance', 'visibility', 'aliases', 'scope', 'condition', 'valid_from_ts', 'valid_to_ts', 'suppressed', 'locked',
]);

/**
 * Optimistic-lock update. Locked items can only be changed by the user.
 * Only PATCHABLE columns; status goes through setStatus, source_type changes only in approveItem (user).
 */
export function updateItem(db: Db, itemId: string, expectedVersion: number, patch: ItemPatch, actor: Actor): ItemRow {
  for (const k of Object.keys(patch)) {
    if (!PATCHABLE.has(k)) throw new Error(`field not patchable via updateItem: ${JSON.stringify(k)}`);
  }
  return tx(db, () => {
    const before = mustGet(db, itemId);
    if (before.version !== expectedVersion) throw new VersionConflict(`${itemId}: expected v${expectedVersion}, have v${before.version}`);
    if (before.locked && actor !== 'user') throw new LockedItem(`${itemId} is locked`);
    if ('locked' in patch && actor !== 'user') throw new LockedItem('only the user can lock or unlock');
    // 06 §6.2 (N6 on visibility): anyone may make an item more private; only the user makes it less private.
    if (patch.visibility !== undefined && VISIBILITY_RANK[patch.visibility] < VISIBILITY_RANK[before.visibility] && actor !== 'user') {
      throw new Error(`only the user can lower visibility (${before.visibility} -> ${patch.visibility})`);
    }
    const clean: ItemPatch = { ...patch };
    for (const k of ['gist', 'detail', 'condition'] as const) {
      const v = clean[k];
      if (typeof v === 'string') clean[k] = redact(v).text;
    }
    if (clean.gist !== undefined && !gistFits(clean.gist)) throw new Error(`gist longer than ${GIST_MAX_CHARS} CJK / ${GIST_MAX_RAW_CHARS} Latin chars`);
    const keys = Object.keys(clean) as (keyof ItemPatch)[];
    const stored = (k: keyof ItemPatch) => (k === 'aliases' ? cleanAliases(clean.aliases) : (clean[k] ?? null));
    if (keys.length === 0) return before;
    db.prepare(
      `UPDATE items SET ${keys.map((k) => `${k} = ?`).join(', ')}, updated_ts = ?, version = version + 1 WHERE item_id = ?`,
    ).run(...keys.map(stored), nowTs(), itemId);
    const after = mustGet(db, itemId);
    // Aliases are user-derived text: the audit row records only that they changed (their count).
    const view = (r: ItemRow) => ({ ...pick(r, keys), ...(keys.includes('aliases') && { aliases: aliasesOf(r).length }) });
    audit(db, actor, 'update', itemId, view(before), view(after));
    return after;
  });
}

export function setStatus(db: Db, itemId: string, to: Status, actor: Actor, expectedVersion?: number): ItemRow {
  return tx(db, () => {
    const before = mustGet(db, itemId);
    if (expectedVersion !== undefined && before.version !== expectedVersion) throw new VersionConflict(itemId);
    if (before.locked && actor !== 'user') throw new LockedItem(`${itemId} is locked`);
    if (before.status === to) return before;
    // The user may set any status directly (06 §6.5); everyone else follows the state machine.
    if (actor !== 'user' && !canTransition(before.status, to)) {
      throw new IllegalTransition(`${before.status} -> ${to}`);
    }
    if (to === 'confirmed' && actor !== 'user' && onlyLowTrustEvidence(db, itemId)) {
      throw new IllegalTransition(`${itemId}: an item whose evidence is all trust=low cannot be confirmed`);
    }
    // A superseded item always carries the time it stopped being true (04 §4.4).
    const validTo = to === 'superseded' ? (before.valid_to_ts ?? nowTs()) : before.valid_to_ts;
    db.prepare('UPDATE items SET status = ?, valid_to_ts = ?, updated_ts = ?, version = version + 1 WHERE item_id = ?').run(
      to,
      validTo,
      nowTs(),
      itemId,
    );
    audit(
      db,
      actor,
      'status_change',
      itemId,
      { status: before.status, ...(validTo !== before.valid_to_ts && { valid_to_ts: before.valid_to_ts }) },
      { status: to, ...(validTo !== before.valid_to_ts && { valid_to_ts: validTo }) },
    );
    return mustGet(db, itemId);
  });
}

/**
 * The user approves a pending candidate (06 §6.2, strict mode's "ask"): status confirmed, source_type
 * user_confirmed, visibility kept unless given. The one place source_type changes, and only for the user.
 * One audit row with status / source_type / visibility, no text.
 */
export function approveItem(db: Db, itemId: string, actor: Actor, visibility?: Visibility): ItemRow {
  if (actor !== 'user') throw new Error('only the user can approve a candidate');
  return tx(db, () => {
    const before = mustGet(db, itemId);
    if (before.status !== 'candidate') throw new IllegalTransition(`not pending: status ${before.status}`);
    const vis = visibility ?? before.visibility;
    db.prepare(
      "UPDATE items SET status = 'confirmed', source_type = 'user_confirmed', visibility = ?, updated_ts = ?, version = version + 1 WHERE item_id = ?",
    ).run(vis, nowTs(), itemId);
    const after = mustGet(db, itemId);
    const keys = { status: 0, source_type: 0, visibility: 0 };
    const view = (r: ItemRow) => Object.fromEntries(Object.keys(keys).map((k) => [k, r[k as keyof ItemRow]]));
    audit(db, actor, 'approve', itemId, view(before), view(after));
    return after;
  });
}

/** Compiler judged a candidate worthless: drop it, keep only the raw records. */
export function discardCandidate(db: Db, itemId: string, actor: Actor = 'compiler'): void {
  tx(db, () => {
    const it = mustGet(db, itemId);
    if (it.status !== 'candidate') throw new IllegalTransition(`only candidates can be discarded, ${itemId} is ${it.status}`);
    const children = (db.prepare('SELECT count(*) n FROM items WHERE parent_id = ?').get(itemId) as { n: number }).n;
    if (children > 0) {
      throw new IllegalTransition(`${itemId} has ${children} exception child item(s); discard or re-parent them first`);
    }
    db.prepare('DELETE FROM items WHERE item_id = ?').run(itemId);
    deleteItemVectors(db, [itemId]);
    // Earlier audit rows of a discarded candidate may carry its text; keep only a metadata row.
    db.prepare('DELETE FROM audit_log WHERE target = ?').run(itemId);
    audit(db, actor, 'discard', itemId, { status: it.status, kind: it.kind });
  });
}

/** Time update: old item becomes superseded with valid_to_ts, new item points back to it. */
export function supersede(db: Db, oldId: string, replacement: CreateItemInput, actor: Actor = 'compiler', at: number = nowTs()): ItemRow {
  return tx(db, () => {
    const old = mustGet(db, oldId);
    if (old.status === 'superseded') throw new IllegalTransition(`${oldId} is already superseded`);
    // valid_to_ts first, versioned and audited (L1); setStatus then keeps it.
    db.prepare('UPDATE items SET valid_to_ts = ?, updated_ts = ?, version = version + 1 WHERE item_id = ?').run(at, nowTs(), oldId);
    audit(db, actor, 'update', oldId, { valid_to_ts: old.valid_to_ts }, { valid_to_ts: at });
    setStatus(db, oldId, 'superseded', actor);
    return createItem(db, {
      ...replacement,
      subject: replacement.subject ?? old.subject ?? 'user',
      supersedes_id: oldId,
      valid_from_ts: replacement.valid_from_ts ?? at,
    }, actor);
  });
}

/** New evidence for an item. Supporting evidence bumps evidence_count and last_evidence_tick. */
export function addEvidence(
  db: Db, itemId: string, recordId: string, relation: EvidenceRelation, actor: Actor = 'compiler',
  options?: { promoteContext?: boolean },
): void {
  tx(db, () => {
    mustGet(db, itemId);
    if (!getRecord(db, recordId)) throw new Error(`record not found: ${recordId}`);
    const r = db.prepare(`
      INSERT OR IGNORE INTO item_evidence (item_id, record_id, relation) VALUES (?, ?, ?)
      ON CONFLICT(item_id, record_id) DO UPDATE SET relation = excluded.relation
      WHERE item_evidence.relation = 'context' AND excluded.relation = 'supports' AND ?
    `).run(itemId, recordId, relation, Number(options?.promoteContext ?? false));
    if (r.changes === 0) return;
    if (relation === 'origin' || relation === 'supports') {
      db.prepare(
        'UPDATE items SET evidence_count = evidence_count + 1, last_evidence_tick = ?, updated_ts = ?, version = version + 1 WHERE item_id = ?',
      ).run(currentTick(db), nowTs(), itemId);
    }
    audit(db, actor, 'evidence', itemId, undefined, { record_id: recordId, relation });
  });
}

/** "Really used" (05 §5.3 rule 5). Being injected alone must not call this. */
export function markUsed(db: Db, itemId: string): void {
  const r = db.prepare('UPDATE items SET use_count = use_count + 1, last_used_tick = ? WHERE item_id = ?').run(currentTick(db), itemId);
  if (r.changes === 0) throw new Error(`item not found: ${itemId}`);
}

/**
 * Evidence that can carry a non-user confirmation: not low trust and not host text (cron prompts and
 * system notices inserted as role=user are the impersonation case in 06 §6.3). A low-trust external record
 * the user accepted through intake counts: the acceptance is the user's confirmation (06 §6.4).
 */
function countsForConfirm(db: Db, r: { trust: string; source: string; record_id: string }): boolean {
  return (r.trust !== 'low' && r.source !== 'host') || acceptedIntake(db, r.record_id);
}

function onlyLowTrustEvidence(db: Db, itemId: string): boolean {
  const rows = db
    .prepare(
      "SELECT r.trust, r.source, r.record_id FROM item_evidence e JOIN records r ON r.record_id = e.record_id WHERE e.item_id = ? AND e.relation != 'context'",
    )
    .all(itemId) as { trust: string; source: string; record_id: string }[];
  return rows.length > 0 && !rows.some((r) => countsForConfirm(db, r));
}

function acceptedIntake(db: Db, recordId: string): boolean {
  return !!db.prepare("SELECT 1 FROM intake WHERE record_id = ? AND status = 'accepted'").get(recordId);
}

export function evidenceOf(db: Db, itemId: string): { record_id: string; relation: EvidenceRelation }[] {
  return db.prepare('SELECT record_id, relation FROM item_evidence WHERE item_id = ?').all(itemId) as unknown as {
    record_id: string;
    relation: EvidenceRelation;
  }[];
}

function pick<T extends object>(o: T, keys: (keyof T)[]): Partial<T> {
  const out: Partial<T> = {};
  for (const k of keys) out[k] = o[k];
  return out;
}

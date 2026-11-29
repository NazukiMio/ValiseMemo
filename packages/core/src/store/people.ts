import { type Db, newId, nowTs, setFlag, tx } from './db.ts';
import { audit } from './audit.ts';
import { currentTick } from './records.ts';
import { type ItemRow } from './items.ts';
import { redact } from '../capture/redact.ts';
import { resolveConfig, type RetrieveConfig } from '../retrieve/config.ts';
import { oneLine } from '../retrieve/render.ts';

export type PersonStatus = 'tentative' | 'confirmed';

export interface PersonRow {
  person_id: string;
  display_name: string;
  aliases: string;
  relation: string | null;
  status: PersonStatus;
  mention_count: number;
  first_ts: number;
  last_ts: number;
  last_tick: number;
  session_ids: string;
  entity_id: string | null;
}

const PERSON_ALIASES_MAX = 8;
const PERSON_SESSIONS_MAX = 200;
const DAY_SECONDS = 86400;

export function personSubject(personId: string): string {
  return `person:${personId}`;
}

export function personIdFromSubject(subject?: string | null): string | null {
  return subject && subject.startsWith('person:') ? subject.slice(7) : null;
}

export function isPersonItem(item: Pick<ItemRow, 'partition' | 'subject'>): boolean {
  return item.partition === 'relation' || (item.subject?.startsWith('person:') ?? false);
}

function parseJsonStringArray(raw: string | undefined): string[] {
  try {
    const parsed = JSON.parse(raw ?? '[]') as unknown;
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

export function personAliases(row: Pick<PersonRow, 'aliases'>): string[] {
  return parseJsonStringArray(row.aliases);
}

export function personSessions(row: Pick<PersonRow, 'session_ids'>): string[] {
  return parseJsonStringArray(row.session_ids);
}

export function meetsIndexThreshold(
  row: Pick<PersonRow, 'session_ids' | 'first_ts' | 'last_ts'>,
  cfg: Pick<RetrieveConfig, 'person_index_min_sessions' | 'person_index_min_span_days'>,
): boolean {
  const sessions = personSessions(row).length;
  const spanSeconds = Math.max(0, row.last_ts - row.first_ts);
  return sessions >= cfg.person_index_min_sessions && spanSeconds >= cfg.person_index_min_span_days * DAY_SECONDS;
}

export function getPerson(db: Db, personId: string): PersonRow | undefined {
  return db.prepare('SELECT * FROM people WHERE person_id = ?').get(personId) as unknown as PersonRow | undefined;
}

export function listPeople(db: Db): PersonRow[] {
  return db.prepare('SELECT * FROM people ORDER BY mention_count DESC, last_ts DESC, person_id ASC').all() as unknown as PersonRow[];
}

function norm(s: string): string {
  return s.normalize('NFKC').trim().toLowerCase();
}

function cleanPersonAliases(list: readonly string[]): string[] {
  const out: string[] = [];
  for (const raw of list) {
    const trimmed = raw.trim();
    if (!trimmed || redact(trimmed).text !== trimmed) continue;
    if (out.some((existing) => norm(existing) === norm(trimmed))) continue;
    out.push(trimmed);
    if (out.length >= PERSON_ALIASES_MAX) break;
  }
  return out;
}

function mergeSessionIds(existing: readonly string[], sessionId?: string): string[] {
  const out = [...existing];
  if (sessionId && !out.includes(sessionId)) {
    out.push(sessionId);
    if (out.length > PERSON_SESSIONS_MAX) out.shift();
  }
  return out;
}

/** Resolve a person card by `person:<id>`, exact normalized name/alias, or unique relation label. */
export function findPersonByRef(db: Db, ref: string, relation?: string): PersonRow | undefined {
  const trimmed = ref.trim();
  if (!trimmed) return undefined;
  const pid = personIdFromSubject(trimmed);
  if (pid) return getPerson(db, pid);

  const key = norm(trimmed);
  const all = listPeople(db);
  for (const p of all) {
    if (norm(p.display_name) === key || personAliases(p).some((a) => norm(a) === key)) return p;
  }
  // Unique relation match (e.g. a card was created with display_name="姐姐" or relation="婆婆" and no duplicate).
  const relMatches = all.filter((p) => p.relation && norm(p.relation) === key);
  if (relMatches.length === 1) return relMatches[0];
  if (relation) {
    const relKey = norm(relation);
    const namedByRel = all.filter((p) => norm(p.display_name) === relKey || personAliases(p).some((a) => norm(a) === relKey));
    if (namedByRel.length === 1 && !namedByRel[0]!.relation) return namedByRel[0];
  }
  return undefined;
}

export interface UpsertPersonInput {
  name: string;
  relation?: string;
  aliases?: string[];
  session_id?: string;
  now?: number;
  tick?: number;
  config?: Partial<RetrieveConfig>;
}

/** Create or update a person card; promotes tentative -> confirmed once span thresholds are met. */
export function upsertPerson(db: Db, input: UpsertPersonInput): PersonRow {
  const cfg = resolveConfig(input.config);
  const name = redact(input.name.trim()).text;
  if (!name) throw new Error('person name cannot be empty');
  const relationRaw = input.relation?.trim();
  const relation = relationRaw ? redact(relationRaw).text : undefined;
  const now = input.now ?? nowTs();
  const tick = input.tick ?? currentTick(db);

  return tx(db, () => {
    const existing = findPersonByRef(db, name, relation);
    if (existing) {
      const candidateAliases = [
        ...personAliases(existing),
        ...(norm(name) !== norm(existing.display_name) && !personIdFromSubject(name) ? [name] : []),
        ...(input.aliases ?? []),
      ];
      const aliases = cleanPersonAliases(candidateAliases);
      const nextRelation = existing.relation ?? (relation || null);
      const sessions = mergeSessionIds(personSessions(existing), input.session_id);
      const firstTs = Math.min(existing.first_ts, now);
      const lastTs = Math.max(existing.last_ts, now);
      const lastTick = Math.max(existing.last_tick, tick);
      const mentionCount = existing.mention_count + 1;
      const promoted = existing.status !== 'confirmed' && meetsIndexThreshold({ session_ids: JSON.stringify(sessions), first_ts: firstTs, last_ts: lastTs }, cfg);
      const nextStatus: PersonStatus = promoted ? 'confirmed' : existing.status;

      db.prepare(
        `UPDATE people
         SET aliases = ?, relation = ?, status = ?, mention_count = ?, first_ts = ?, last_ts = ?, last_tick = ?, session_ids = ?
         WHERE person_id = ?`,
      ).run(JSON.stringify(aliases), nextRelation, nextStatus, mentionCount, firstTs, lastTs, lastTick, JSON.stringify(sessions), existing.person_id);

      if (promoted) {
        setFlag(db, 'profile_dirty', '1');
        audit(db, 'compiler', 'person_promote', existing.person_id, { status: existing.status }, { status: nextStatus });
      }
      return getPerson(db, existing.person_id)!;
    }

    const aliases = cleanPersonAliases(input.aliases ?? []);
    const sessions = mergeSessionIds([], input.session_id);
    const status: PersonStatus = meetsIndexThreshold({ session_ids: JSON.stringify(sessions), first_ts: now, last_ts: now }, cfg)
      ? 'confirmed'
      : 'tentative';
    const row: PersonRow = {
      person_id: newId('per'),
      display_name: name,
      aliases: JSON.stringify(aliases),
      relation: relation || null,
      status,
      mention_count: 1,
      first_ts: now,
      last_ts: now,
      last_tick: tick,
      session_ids: JSON.stringify(sessions),
      entity_id: null,
    };
    db.prepare(
      `INSERT INTO people (person_id, display_name, aliases, relation, status, mention_count, first_ts, last_ts, last_tick, session_ids, entity_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(row.person_id, row.display_name, row.aliases, row.relation, row.status, row.mention_count, row.first_ts, row.last_ts, row.last_tick, row.session_ids, row.entity_id);
    audit(db, 'compiler', 'person_create', row.person_id, undefined, { status: row.status });
    return row;
  });
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function termInText(normText: string, rawTerm: string): boolean {
  const t = norm(rawTerm);
  if (!t) return false;
  if (/^[a-z0-9_-]+$/i.test(t)) {
    if (t.length < 2) return false;
    return new RegExp(`(?<![a-z0-9_])${escapeRegExp(t)}(?![a-z0-9_])`, 'i').test(normText);
  }
  const chars = [...t];
  if (chars.length === 1) {
    return new RegExp(`(?:我的?|他|她)${escapeRegExp(t)}`).test(normText);
  }
  return normText.includes(t);
}

/** Person cards mentioned by display_name, aliases, or unique relation in `text`. */
export function matchMentionedPeople(db: Db, text: string): PersonRow[] {
  const normText = norm(text);
  if (!normText) return [];
  const all = listPeople(db);
  if (!all.length) return [];
  const relationCounts = new Map<string, number>();
  for (const p of all) {
    if (!p.relation) continue;
    const rk = norm(p.relation);
    relationCounts.set(rk, (relationCounts.get(rk) ?? 0) + 1);
  }
  const matched: PersonRow[] = [];
  for (const p of all) {
    const terms = [p.display_name, ...personAliases(p)];
    if (p.relation && relationCounts.get(norm(p.relation)) === 1) terms.push(p.relation);
    if (terms.some((t) => termInText(normText, t))) matched.push(p);
  }
  return matched;
}

/** Update mention counts, session spans, and tentative -> confirmed promotions for people mentioned in a user turn. */
export function recordPersonMentionsForTurn(
  db: Db,
  text: string,
  opts: { session_id: string; now: number; tick: number; config?: Partial<RetrieveConfig> },
): PersonRow[] {
  const matched = matchMentionedPeople(db, text);
  if (!matched.length) return [];
  const cfg = resolveConfig(opts.config);
  const updated: PersonRow[] = [];
  tx(db, () => {
    for (const p of matched) {
      const fresh = getPerson(db, p.person_id);
      if (!fresh) continue;
      const sessions = mergeSessionIds(personSessions(fresh), opts.session_id);
      const firstTs = Math.min(fresh.first_ts, opts.now);
      const lastTs = Math.max(fresh.last_ts, opts.now);
      const lastTick = Math.max(fresh.last_tick, opts.tick);
      const mentionCount = fresh.mention_count + 1;
      const promoted = fresh.status !== 'confirmed' && meetsIndexThreshold({ session_ids: JSON.stringify(sessions), first_ts: firstTs, last_ts: lastTs }, cfg);
      const nextStatus: PersonStatus = promoted ? 'confirmed' : fresh.status;
      db.prepare(
        `UPDATE people SET status = ?, mention_count = ?, first_ts = ?, last_ts = ?, last_tick = ?, session_ids = ? WHERE person_id = ?`,
      ).run(nextStatus, mentionCount, firstTs, lastTs, lastTick, JSON.stringify(sessions), fresh.person_id);
      if (promoted) {
        setFlag(db, 'profile_dirty', '1');
        audit(db, 'compiler', 'person_promote', fresh.person_id, { status: fresh.status }, { status: nextStatus });
      }
      updated.push(getPerson(db, fresh.person_id)!);
    }
  });
  return updated;
}

/** Confirmed person cards meeting span thresholds and not completely excluded (e.g. forgotten). */
export function indexEligiblePeople(
  db: Db,
  opts: { config?: Partial<RetrieveConfig>; excludedItemIds?: ReadonlySet<string> } = {},
): PersonRow[] {
  const cfg = resolveConfig(opts.config);
  const excluded = opts.excludedItemIds;
  return listPeople(db).filter((p) => {
    if (!meetsIndexThreshold(p, cfg)) return false;
    if (excluded && excluded.size > 0) {
      const active = (db.prepare(
        `SELECT item_id FROM items WHERE tier = 'memory' AND subject = ? AND status NOT IN ('archived', 'superseded')`,
      ).all(personSubject(p.person_id)) as { item_id: string }[]).map((r) => r.item_id);
      if (active.length > 0 && active.every((id) => excluded.has(id))) return false;
    }
    return true;
  });
}

/** One-line person index appended to the resident profile (no details, English tag per AGENTS.md). */
export function formatPersonIndexLine(people: readonly PersonRow[], maxPeople = 12): string | null {
  if (!people.length) return null;
  const entries = people.slice(0, maxPeople).map((p) => {
    const name = oneLine(p.display_name);
    const rel = p.relation ? oneLine(p.relation) : '';
    return rel ? `${name} (${rel})` : name;
  });
  return `People: ${entries.join(', ')}`;
}

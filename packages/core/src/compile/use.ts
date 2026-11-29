// USE-1: the use pass. After a successful experience batch, one call judges which injected items each assistant
// reply followed or relied on, and credits them through countCompileUse (retrieve/use.ts, case 3). A separate pass
// like the cue pass: it never changes the experience compile prompt, its validation, its state or its retries.
//
// Input per assistant turn: the user message and the reply, under the compile's own visible-text rule
// (shownExperienceText), and the items injected for that turn: its recall block (injections.item_ids) plus the
// session's frozen profile and care area (v2_turns.frozen_ids). Items go by useEligibleItems: global, unsuppressed,
// not sealed, not forgotten; private items to a local route outside strict privacy, and (USE-2) to a cloud route
// outside strict privacy only when their evidence was already sent to a cloud compile (see privateSentToCloud).
// USE-2: standing items (STANDING_KINDS) are credited at most once per session (use_session_credits).
// Items are sent as local numbers with gist and condition only; the code maps numbers back and credits an item
// only if it was sent for that turn, at most once per turn.

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { redact } from '../capture/redact.ts';
import { audit } from '../store/audit.ts';
import { getFlag, nowTs, setFlag, tx, type Db } from '../store/db.ts';
import { getItem, type ItemRow } from '../store/items.ts';
import { getRecord, type RecordRow } from '../store/records.ts';
import { countCompileUse } from '../retrieve/use.ts';
import { compiledThrough } from './watermark.ts';
import { shownExperienceText } from './experience.ts';
import { type CueCaller, type CueRouteInfo } from './cues.ts';
import { currentRecallRows } from '../retrieve/eligible.ts';
import { experienceForbiddenIds } from '../store/experience.ts';

export const USE_STATE_FLAG = 'service_use_state';
export const USE_WATERMARK = 'experience_use_through_rowid';
export const USE_MAX_TURNS = 12;
export const USE_MAX_ATTEMPTS = 2;
const MAX_USER_CHARS = 2400;
const MAX_REPLY_CHARS = 1200;
const MAX_TURN_ITEMS = 60;

const TEMPLATE = readFileSync(new URL(import.meta.resolve('@valisememo/prompts/use.md')), 'utf8');
/** First 12 hex of sha256 over the template file: recorded with every credit. */
export const USE_PROMPT_HASH = createHash('sha256').update(TEMPLATE).digest('hex').slice(0, 12);
const USE_SYSTEM = TEMPLATE.trim();

export class UseReplyError extends Error {
  override name = 'UseReplyError';
}

export type UseSource = 'turn' | 'profile' | 'care';
/** Kinds credited at most once per session: any compliant reply "follows" a standing rule (USE-1: 16 of 31 credits). */
export const STANDING_KINDS: readonly string[] = ['style', 'directive', 'boundary'];

/** Why a private item was not sent on a cloud route. */
export type PrivateHold = 'strict' | 'forbidden' | 'not_compile_sourced' | 'evidence_local_only' | 'evidence_protected';
export type UseSkip = 'private' | 'sealed' | 'gone' | 'other' | `private_${PrivateHold}`;

export interface UseTurn {
  /** The (first) assistant record of the turn. */
  record_id: string;
  /** All assistant records of the turn, in order. */
  assistant_ids: string[];
  user_record_id: string;
  injection_id: string | null;
  user: string;
  reply: string;
  session_id: string;
  items: { item_id: string; source: UseSource; kind: string; visibility: string; gist: string; condition: string | null }[];
  /** Assistant rowid range covered, for the watermark. */
  last_rowid: number;
}

export interface UseVerdict { record_id: string; sent: { item_id: string; source: UseSource }[]; used: string[] }

export interface UsePassResult {
  state: 'idle' | 'ok' | 'failed' | 'skipped';
  /** Turns found in range; judged: turns sent to the model. */
  turns: number;
  judged: number;
  calls: number;
  credited: number;
  /** Returned numbers that were not a sent item of that turn, or a turn number not sent; items gone since. */
  dropped: { invalid: number; unknown_turn: number; gone: number };
  /** Injected items not sent (route rule or gone), by visibility; turns withheld by the visible-text rule. */
  skipped: Record<UseSkip, number> & { turns_withheld: number; turns_no_items: number };
  /** Item-turns sent, by visibility; private item-turns sent on a cloud route, by how the evidence check decided. */
  sent: { open: number; private: number; decided_location: number; decided_proxy: number };
  /** Standing-item credits the per-session cap removed, by kind. */
  capped: Record<string, number>;
  verdicts: UseVerdict[];
  ms: number;
  remaining: number;
  usage?: Record<string, number>;
  error?: string;
}

type RangeRow = RecordRow & { rowid: number };

function line(text: string | null): string {
  return redact(String(text ?? '')).text.replace(/\s+/g, ' ').trim();
}

function useFrom(db: Db): number {
  return Number(getFlag(db, USE_WATERMARK) ?? 0);
}

/** Assistant records already covered by the compile watermark and not yet judged, grouped per assistant turn. */
const emptySkipped = (): UsePassResult['skipped'] => ({ private: 0, sealed: 0, gone: 0, other: 0, private_strict: 0, private_forbidden: 0,
  private_not_compile_sourced: 0, private_evidence_local_only: 0, private_evidence_protected: 0, turns_withheld: 0, turns_no_items: 0 });
const emptySent = (): UsePassResult['sent'] => ({ open: 0, private: 0, decided_location: 0, decided_proxy: 0 });

interface Eligibility { items: Map<string, ItemRow>; held: Map<string, PrivateHold>; decided: Map<string, 'location' | 'proxy'> }

/**
 * Items the use pass may send on this route. Open items: the cue rule. Private items: a local route outside strict
 * privacy; on a cloud route outside strict privacy only when privateSentToCloud holds (USE-2).
 */
export function useEligibleItems(db: Db, route: CueRouteInfo, now = nowTs()): Eligibility {
  const local = route.location === 'local';
  const forbidden = experienceForbiddenIds(db, !local);
  const out: Eligibility = { items: new Map(), held: new Map(), decided: new Map() };
  const evidence = local || route.strict ? null : cloudEvidence(db);
  for (const i of currentRecallRows(db, now, [], true)) {
    if (i.scope !== 'global' || i.suppressed || i.visibility === 'sealed') continue;
    if (i.visibility === 'open') { if (!forbidden.has(i.item_id)) out.items.set(i.item_id, i); continue; }
    if (i.visibility !== 'private') continue;
    if (route.strict) { out.held.set(i.item_id, 'strict'); continue; }
    if (forbidden.has(i.item_id)) { out.held.set(i.item_id, 'forbidden'); continue; }
    if (local) { out.items.set(i.item_id, i); continue; }
    const r = privateSentToCloud(db, i, evidence!);
    if (r.ok) { out.items.set(i.item_id, i); out.decided.set(i.item_id, r.decided); } else out.held.set(i.item_id, r.hold);
  }
  return out;
}

interface CloudEvidence { batches: { from: number; to: number; location: string | null }[]; compiled: number }

function cloudEvidence(db: Db): CloudEvidence {
  const batches = (db.prepare(`SELECT json_extract(after, '$.from_rowid') AS f, json_extract(after, '$.to_rowid') AS t, json_extract(after, '$.location') AS loc
      FROM audit_log WHERE action = 'experience_batch' AND after IS NOT NULL`).all() as { f: number | null; t: number | null; loc: string | null }[])
    .filter((b) => b.f !== null && b.t !== null).map((b) => ({ from: Number(b.f), to: Number(b.t), location: b.loc }));
  return { batches, compiled: compiledThrough(db) };
}

/**
 * USE-2: was this private item's evidence already sent to a cloud compile route?
 * E1: the compile built it (source_type user_stated or assistant_inferred, compile/experience.ts) and every origin or
 *     supports row carries the quote the compile writes only for records in its request.
 * Then per evidence record (origin, supports, context): when an experience_batch audit row covering the record carries
 *     `location`, the record counts as sent only if every such row says `cloud` (exact path). Older batches have no
 *     location: the proxy E2 holds the record back when it is sensitive, carries the private-injection mark, or is not
 *     compiled yet (the lasting reasons shownRecord refuses a record on a cloud route; the mark counts
 *     only on assistant or tool records of a marked turn, as in experienceRecordPrivacy). Limit of the proxy: a record
 *     withheld only because it was then evidence of another private or sealed item, in a store that once compiled on
 *     a local route, cannot be told apart.
 */
export function privateSentToCloud(db: Db, item: ItemRow, ev: CloudEvidence): { ok: true; decided: 'location' | 'proxy' } | { ok: false; hold: PrivateHold } {
  if (item.source_type !== 'user_stated' && item.source_type !== 'assistant_inferred') return { ok: false, hold: 'not_compile_sourced' };
  // `protected` mirrors the lasting part of experienceRecordPrivacy (store/experience.ts:56-72): a sensitive record, or
  // an assistant or tool record whose turn (same session and tick) has a sensitive or private-injection-marked user
  // record. The mark does not protect the user record itself, as in the compile.
  const rows = db.prepare(`SELECT e.relation, e.quote, r.rowid AS rowid,
        (r.sensitivity = 'sensitive' OR ((r.source = 'assistant' OR r.source LIKE 'tool:%') AND (
          json_extract(r.meta, '$.experience_private_injected') = 1 OR EXISTS (SELECT 1 FROM records u WHERE u.session_id = r.session_id
            AND u.tick = r.tick AND u.source = 'user' AND (u.sensitivity = 'sensitive' OR json_extract(u.meta, '$.experience_private_injected') = 1))))) AS protected
      FROM item_evidence e JOIN records r USING (record_id) WHERE e.item_id = ? AND e.relation <> 'contradicts'`).all(item.item_id) as
    { relation: string; quote: string | null; rowid: number; protected: number }[];
  const cited = rows.filter((r) => r.relation === 'origin' || r.relation === 'supports');
  if (!cited.length || cited.some((r) => r.quote === null)) return { ok: false, hold: 'not_compile_sourced' };
  let decided: 'location' | 'proxy' = 'location';
  for (const r of rows) {
    const located = ev.batches.filter((b) => r.rowid > b.from && r.rowid <= b.to && b.location);
    if (located.length) {
      if (located.some((b) => b.location !== 'cloud')) return { ok: false, hold: 'evidence_local_only' };
      continue;
    }
    decided = 'proxy';
    if (r.protected || r.rowid > ev.compiled) return { ok: false, hold: 'evidence_protected' };
  }
  return { ok: true, decided };
}

export function pendingUseTurns(db: Db, route: CueRouteInfo, now = nowTs(), maxTurns = USE_MAX_TURNS): { turns: UseTurn[]; skipped: UsePassResult['skipped']; sent: UsePassResult['sent']; through: number; more: boolean } {
  const skipped = emptySkipped();
  const sent = emptySent();
  const from = useFrom(db);
  const to = compiledThrough(db);
  const local = route.location === 'local';
  const allowPrivate = local && !route.strict;
  const elig = useEligibleItems(db, route, now);
  const eligible = elig.items;
  const rows = db.prepare(`SELECT rowid, * FROM records WHERE rowid > ? AND rowid <= ? AND source = 'assistant'
      AND json_type(meta, '$.tool_calls') IS NULL AND trim(content) <> '' ORDER BY rowid`).all(from, to) as unknown as RangeRow[];
  // Group consecutive assistant rows that answer the same user turn.
  const groups: { user: RecordRow & { rowid: number }; rows: RangeRow[] }[] = [];
  for (const r of rows) {
    const user = db.prepare(`SELECT rowid, * FROM records WHERE session_id = ? AND source = 'user' AND rowid < ? ORDER BY rowid DESC LIMIT 1`)
      .get(r.session_id, r.rowid) as unknown as (RecordRow & { rowid: number }) | undefined;
    if (!user) continue;
    const last = groups.at(-1);
    if (last && last.user.record_id === user.record_id) last.rows.push(r);
    else groups.push({ user, rows: [r] });
  }
  const turns: UseTurn[] = [];
  let through = from;
  let more = false;
  for (const g of groups) {
    if (turns.length >= maxTurns) { more = true; break; }
    const lastRowid = g.rows.at(-1)!.rowid;
    through = lastRowid;
    const turn = db.prepare('SELECT injection_id, frozen_ids FROM v2_turns WHERE record_id = ?').get(g.user.record_id) as { injection_id: string | null; frozen_ids: string | null } | undefined;
    if (!turn) { skipped.turns_no_items++; continue; }
    const user = shownExperienceText(db, g.user, MAX_USER_CHARS, allowPrivate);
    const replies = g.rows.map((r) => shownExperienceText(db, r, MAX_REPLY_CHARS, allowPrivate));
    if (user === null || replies.some((t) => t === null)) { skipped.turns_withheld++; continue; }
    const injected: { item_id: string; source: UseSource }[] = [];
    const seen = new Set<string>();
    const add = (id: string, source: UseSource) => { if (!seen.has(id)) { seen.add(id); injected.push({ item_id: id, source }); } };
    const inj = turn.injection_id ? db.prepare('SELECT item_ids FROM injections WHERE injection_id = ?').get(turn.injection_id) as { item_ids: string } | undefined : undefined;
    // AG-2: timeline rows shown in <agenda> are never use evidence (they are not memory and never gain use_count).
    for (const e of JSON.parse(inj?.item_ids ?? '[]') as { item_id: string; agenda?: true }[]) if (!e.agenda) add(e.item_id, 'turn');
    const frozen = JSON.parse(turn.frozen_ids ?? '{}') as { profile?: string[]; care?: string[] };
    for (const id of frozen.profile ?? []) add(id, 'profile');
    for (const id of frozen.care ?? []) add(id, 'care');
    const items: UseTurn['items'] = [];
    for (const it of injected) {
      const row = eligible.get(it.item_id);
      if (!row) {
        const hold = elig.held.get(it.item_id);
        if (hold) { skipped.private++; skipped[`private_${hold}`]++; } else skipped[skipReason(db, it.item_id)]++;
        continue;
      }
      if (items.length >= MAX_TURN_ITEMS) continue;
      items.push({ ...it, kind: row.kind, visibility: row.visibility, gist: line(row.gist), condition: row.condition ? line(row.condition) : null });
      if (row.visibility === 'private') {
        sent.private++;
        const d = elig.decided.get(it.item_id);
        if (d === 'location') sent.decided_location++; else if (d === 'proxy') sent.decided_proxy++;
      } else sent.open++;
    }
    if (!items.length) { skipped.turns_no_items++; continue; }
    turns.push({ record_id: g.rows[0]!.record_id, session_id: g.user.session_id, assistant_ids: g.rows.map((r) => r.record_id), user_record_id: g.user.record_id, injection_id: turn.injection_id,
      user: user!, reply: [...replies.join('\n')].slice(0, MAX_REPLY_CHARS).join(''), items, last_rowid: lastRowid });
  }
  if (!more) through = Math.max(through, to);
  return { turns, skipped, sent, through, more };
}

function skipReason(db: Db, itemId: string): UseSkip {
  const i = getItem(db, itemId);
  if (!i || !['tentative', 'confirmed', 'contested'].includes(i.status)) return 'gone';
  if (i.visibility === 'sealed') return 'sealed';
  if (i.visibility === 'private') return 'private';
  return 'other';
}

export function useRequest(turns: readonly Pick<UseTurn, 'user' | 'reply' | 'items'>[]): { system: string; user: string } {
  const body = { turns: turns.map((t, k) => ({ turn: k + 1, user: t.user, reply: t.reply,
    items: t.items.map((i, n) => ({ n: n + 1, gist: i.gist, ...(i.condition && { condition: i.condition }) })) })) };
  return { system: USE_SYSTEM, user: JSON.stringify(body) };
}

/** Used item numbers per 1-based turn, with counts of numbers that were not sent. Throws UseReplyError on a bad shape. */
export function parseUseReply(reply: unknown, sizes: readonly number[]): { used: Map<number, Set<number>>; invalid: number; unknown_turn: number } {
  const turns = (reply as { turns?: unknown })?.turns;
  if (!Array.isArray(turns)) throw new UseReplyError('turns');
  const used = new Map<number, Set<number>>();
  let invalid = 0;
  let unknown_turn = 0;
  for (const t of turns) {
    const { turn, used: u } = (t ?? {}) as { turn?: unknown; used?: unknown };
    if (!Array.isArray(u)) throw new UseReplyError('used');
    if (!Number.isInteger(turn) || (turn as number) < 1 || (turn as number) > sizes.length) { unknown_turn++; continue; }
    const set = used.get(turn as number) ?? new Set<number>();
    for (const n of u) {
      if (Number.isInteger(n) && n >= 1 && n <= sizes[(turn as number) - 1]!) set.add(n);
      else invalid++;
    }
    used.set(turn as number, set);
  }
  return { used, invalid, unknown_turn };
}

interface UseAttempts { through: number; attempts: number }

/**
 * One use call (plus one retry on an unparseable reply) for up to USE_MAX_TURNS pending turns. Never throws.
 * Credits nothing on failure; a range that failed USE_MAX_ATTEMPTS passes is skipped (state 'skipped').
 */
export async function runUsePass(db: Db, route: CueRouteInfo, call: CueCaller, opts: { now?: () => number; maxTurns?: number } = {}): Promise<UsePassResult> {
  const t0 = Date.now();
  const now = opts.now ?? nowTs;
  let calls = 0;
  const usage: Record<string, number> = {};
  const base = { turns: 0, judged: 0, credited: 0, dropped: { invalid: 0, unknown_turn: 0, gone: 0 }, skipped: emptySkipped(), sent: emptySent(), capped: {} as Record<string, number>, verdicts: [] as UseVerdict[], remaining: 0 };
  const done = (r: Partial<UsePassResult> & Pick<UsePassResult, 'state'>): UsePassResult =>
    ({ ...base, ...r, calls, ms: Date.now() - t0, ...(Object.keys(usage).length && { usage }) });
  try {
    const pending = pendingUseTurns(db, route, now(), opts.maxTurns ?? USE_MAX_TURNS);
    const common = { turns: pending.turns.length + pending.skipped.turns_withheld + pending.skipped.turns_no_items, skipped: pending.skipped, sent: pending.sent, remaining: pending.more ? 1 : 0 };
    if (!pending.turns.length) {
      if (pending.through > useFrom(db)) setFlag(db, USE_WATERMARK, String(pending.through));
      return done({ state: 'idle', ...common });
    }
    const request = useRequest(pending.turns);
    let parsed: ReturnType<typeof parseUseReply> | null = null;
    let error: string | undefined;
    for (let attempt = 0; attempt < 2 && !parsed; attempt++) {
      const req = attempt ? { ...request, user: `${request.user}\n\n(The previous output was not valid JSON in the asked-for shape. Output only the JSON object.)` } : request;
      calls++;
      try {
        const r = await call(req);
        for (const [k, v] of Object.entries(r.usage ?? {})) usage[k] = (usage[k] ?? 0) + v;
        parsed = parseUseReply(r.reply, pending.turns.map((t) => t.items.length));
      } catch (e) {
        const name = e instanceof Error ? e.name : 'Error';
        error = /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) ? name : 'Error';
        if (!(e instanceof SyntaxError || e instanceof UseReplyError)) break;
      }
    }
    if (!parsed) {
      const prev = JSON.parse(getFlag(db, `${USE_WATERMARK}_attempts`) ?? '{}') as Partial<UseAttempts>;
      const attempts = prev.through === pending.through ? (prev.attempts ?? 0) + 1 : 1;
      if (attempts >= USE_MAX_ATTEMPTS) {
        tx(db, () => { setFlag(db, USE_WATERMARK, String(pending.through)); setFlag(db, `${USE_WATERMARK}_attempts`, '{}'); });
        return done({ state: 'skipped', ...common, ...(error && { error }) });
      }
      setFlag(db, `${USE_WATERMARK}_attempts`, JSON.stringify({ through: pending.through, attempts }));
      return done({ state: 'failed', ...common, ...(error && { error }) });
    }
    const p = parsed;
    const result = tx(db, () => {
      const live = new Set(useEligibleItems(db, route, now()).items.keys());
      const capped: Record<string, number> = {};
      const seenInSession = db.prepare('SELECT 1 FROM use_session_credits WHERE session_id = ? AND item_id = ?');
      const markSession = db.prepare('INSERT OR IGNORE INTO use_session_credits (session_id, item_id) VALUES (?, ?)');
      let credited = 0;
      let gone = 0;
      const verdicts: UseVerdict[] = [];
      pending.turns.forEach((t, k) => {
        const nums = p.used.get(k + 1) ?? new Set<number>();
        const ids: string[] = [];
        for (const n of nums) {
          const it = t.items[n - 1]!;
          if (!live.has(it.item_id) || !getRecord(db, t.record_id)) { gone++; continue; }
          if (STANDING_KINDS.includes(it.kind)) {
            // USE-2: a standing item is credited at most once per session (its own table, not the audit log).
            if (seenInSession.get(t.session_id, it.item_id)) { capped[it.kind] = (capped[it.kind] ?? 0) + 1; continue; }
            markSession.run(t.session_id, it.item_id);
          }
          ids.push(it.item_id);
        }
        const done = countCompileUse(db, ids); // at most once per item per turn (bump de-duplicates)
        for (const id of done) {
          const source = t.items.find((i) => i.item_id === id)!.source;
          audit(db, 'compiler', 'compile_use', id, undefined, { record_id: t.record_id, injection_id: t.injection_id, source, prompt_hash: USE_PROMPT_HASH });
        }
        credited += done.length;
        verdicts.push({ record_id: t.record_id, sent: t.items.map((i) => ({ item_id: i.item_id, source: i.source })), used: done });
      });
      setFlag(db, USE_WATERMARK, String(pending.through));
      setFlag(db, `${USE_WATERMARK}_attempts`, '{}');
      return { credited, gone, verdicts, capped };
    });
    return done({ state: 'ok', ...common, judged: pending.turns.length, credited: result.credited, verdicts: result.verdicts, capped: result.capped,
      dropped: { invalid: p.invalid, unknown_turn: p.unknown_turn, gone: result.gone } });
  } catch (e) {
    const name = e instanceof Error ? e.name : 'Error';
    return done({ state: 'failed', error: /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) ? name : 'Error' });
  }
}

/** Content-free record of a pass: the state flag and an audit row (no verdict ids beyond counts). */
export function recordUsePass(db: Db, r: UsePassResult): void {
  try {
    const { state, turns, judged, calls, credited, dropped, skipped, sent, capped, ms, remaining, usage, error } = r;
    const row = { state, turns, judged, calls, credited, dropped, skipped, sent, capped, ms, remaining, prompt_hash: USE_PROMPT_HASH, ...(usage && { usage }), ...(error && { error }) };
    setFlag(db, USE_STATE_FLAG, JSON.stringify({ ...row, ts: nowTs() }));
    if (state !== 'idle') audit(db, 'compiler', 'use_pass', 'use', undefined, row);
  } catch {
    // The store is gone; nothing to record.
  }
}

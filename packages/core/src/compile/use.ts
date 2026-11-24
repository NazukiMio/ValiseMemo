// USE-1: the use pass. After a successful experience batch, one call judges which injected items each assistant
// reply followed or relied on, and credits them through countCompileUse (retrieve/use.ts, case 3). A separate pass
// like the cue pass: it never changes the experience compile prompt, its validation, its state or its retries.
//
// Input per assistant turn: the user message and the reply, under the compile's own visible-text rule
// (shownExperienceText), and the items injected for that turn: its recall block (injections.item_ids) plus the
// session's frozen profile and care area (v2_turns.frozen_ids). Items go by the cue route rule (cueEligibleItems):
// global, unsuppressed, not sealed, not forgotten, private only to a local route outside strict-cloud privacy.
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
import { compiledThrough } from './compile.ts';
import { shownExperienceText } from './experience.ts';
import { cueEligibleItems, type CueCaller, type CueRouteInfo } from './cues.ts';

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
export type UseSkip = 'private' | 'sealed' | 'gone' | 'other';

export interface UseTurn {
  /** The (first) assistant record of the turn. */
  record_id: string;
  /** All assistant records of the turn, in order. */
  assistant_ids: string[];
  user_record_id: string;
  injection_id: string | null;
  user: string;
  reply: string;
  items: { item_id: string; source: UseSource; gist: string; condition: string | null }[];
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
export function pendingUseTurns(db: Db, route: CueRouteInfo, now = nowTs(), maxTurns = USE_MAX_TURNS): { turns: UseTurn[]; skipped: UsePassResult['skipped']; through: number; more: boolean } {
  const skipped: UsePassResult['skipped'] = { private: 0, sealed: 0, gone: 0, other: 0, turns_withheld: 0, turns_no_items: 0 };
  const from = useFrom(db);
  const to = compiledThrough(db);
  const local = route.location === 'local';
  const allowPrivate = local && !route.strict;
  const eligible = new Map(cueEligibleItems(db, route, now).map((i) => [i.item_id, i]));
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
    for (const e of JSON.parse(inj?.item_ids ?? '[]') as { item_id: string }[]) add(e.item_id, 'turn');
    const frozen = JSON.parse(turn.frozen_ids ?? '{}') as { profile?: string[]; care?: string[] };
    for (const id of frozen.profile ?? []) add(id, 'profile');
    for (const id of frozen.care ?? []) add(id, 'care');
    const items: UseTurn['items'] = [];
    for (const it of injected) {
      const row = eligible.get(it.item_id);
      if (!row) { skipped[skipReason(db, it.item_id)]++; continue; }
      if (items.length < MAX_TURN_ITEMS) items.push({ ...it, gist: line(row.gist), condition: row.condition ? line(row.condition) : null });
    }
    if (!items.length) { skipped.turns_no_items++; continue; }
    turns.push({ record_id: g.rows[0]!.record_id, assistant_ids: g.rows.map((r) => r.record_id), user_record_id: g.user.record_id, injection_id: turn.injection_id,
      user: user!, reply: [...replies.join('\n')].slice(0, MAX_REPLY_CHARS).join(''), items, last_rowid: lastRowid });
  }
  if (!more) through = Math.max(through, to);
  return { turns, skipped, through, more };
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
  const empty = { private: 0, sealed: 0, gone: 0, other: 0, turns_withheld: 0, turns_no_items: 0 };
  const base = { turns: 0, judged: 0, credited: 0, dropped: { invalid: 0, unknown_turn: 0, gone: 0 }, skipped: empty, verdicts: [] as UseVerdict[], remaining: 0 };
  const done = (r: Partial<UsePassResult> & Pick<UsePassResult, 'state'>): UsePassResult =>
    ({ ...base, ...r, calls, ms: Date.now() - t0, ...(Object.keys(usage).length && { usage }) });
  try {
    const pending = pendingUseTurns(db, route, now(), opts.maxTurns ?? USE_MAX_TURNS);
    const common = { turns: pending.turns.length + pending.skipped.turns_withheld + pending.skipped.turns_no_items, skipped: pending.skipped, remaining: pending.more ? 1 : 0 };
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
      const live = new Set(cueEligibleItems(db, route, now()).map((i) => i.item_id));
      let credited = 0;
      let gone = 0;
      const verdicts: UseVerdict[] = [];
      pending.turns.forEach((t, k) => {
        const nums = p.used.get(k + 1) ?? new Set<number>();
        const ids: string[] = [];
        for (const n of nums) {
          const it = t.items[n - 1]!;
          if (!live.has(it.item_id) || !getRecord(db, t.record_id)) { gone++; continue; }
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
      return { credited, gone, verdicts };
    });
    return done({ state: 'ok', ...common, judged: pending.turns.length, credited: result.credited, verdicts: result.verdicts,
      dropped: { invalid: p.invalid, unknown_turn: p.unknown_turn, gone: result.gone } });
  } catch (e) {
    const name = e instanceof Error ? e.name : 'Error';
    return done({ state: 'failed', error: /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) ? name : 'Error' });
  }
}

/** Content-free record of a pass: the state flag and an audit row (no verdict ids beyond counts). */
export function recordUsePass(db: Db, r: UsePassResult): void {
  try {
    const { state, turns, judged, calls, credited, dropped, skipped, ms, remaining, usage, error } = r;
    const row = { state, turns, judged, calls, credited, dropped, skipped, ms, remaining, prompt_hash: USE_PROMPT_HASH, ...(usage && { usage }), ...(error && { error }) };
    setFlag(db, USE_STATE_FLAG, JSON.stringify({ ...row, ts: nowTs() }));
    if (state !== 'idle') audit(db, 'compiler', 'use_pass', 'use', undefined, row);
  } catch {
    // The store is gone; nothing to record.
  }
}

// AG-2 (docs/13 §13.5): the agenda scan. On a user turn that asks about time, read the timeline rows (tier =
// agenda) and, when a schedule file is configured, its entries in the same range, then turn them into `<agenda>`
// lines. Never injected otherwise; never embedded (agenda rows have no vectors); never counted as use.
//
// Privacy (AG-3, user decision 2026-11-30): the host-declared occasion decides, not the wording of the turn. In `dm`
// private rows render like open ones, marked, and schedule entries show; in `shared` (or no occasion) only c1 rows.
// Structural rules on top, on every occasion: roles never see agenda rows; sealed, suppressed, forgotten and
// rewrite-queued rows, and rows citing a record a sealed item cites, are never read.

import type { Db } from '../store/db.ts';
import type { ItemRow, OccursPrecision } from '../store/items.ts';
import { experienceForbiddenIds } from '../store/experience.ts';
import { sharesContent } from '../compile/content-keys.ts';
import { listScheduleRange, TOPIC_LOOKUP_RADIUS_DAYS, type ScheduleEntry, type ScheduleRecurringView } from '../control/schedule/schedule.ts';
import { isPrivateLevel, privacyClass } from '../iam/level.ts';
import { evaluate, type Principal } from '../iam/policy.ts';
import type { RetrieveConfig } from './config.ts';
import { REWRITE_FILTER, scopeFilterFor, sealedSourceFree } from './eligible.ts';
import type { ExperienceRecallAuthority } from './experience-policy.ts';
import { turnFrame } from './recall.ts';
import { TextIndex } from './text-index.ts';
import { dayOf, formatIsoDate, isoOf, localParts } from './time.ts';
import { detectTimeCue, withoutCues, type TimeCue } from './time-cues.ts';

export { scheduleIntent } from './time-cues.ts';
import { analyze, relevanceOf } from './tokenize.ts';

/** Lexical floor for (b) and (c): lower than recall's, since the pool is small and only scanned on time questions. */
export const AGENDA_RELEVANCE = 0.2;
/** (c): upcoming rows within this many days are listed even without a lexical match. */
export const AGENDA_UPCOMING_DAYS = 30;
const CANDIDATES = 50;
/** At most this many schedule lines in one block, so a busy appointment book cannot crowd out the timeline. */
export const SCHEDULE_LINES = 3;

export interface AgendaScanInput {
  /** The stored (redacted) user text. */
  query: string;
  now: number;
  tick: number;
  config: RetrieveConfig;
  principal: Principal;
  experience?: ExperienceRecallAuthority;
  hybrid: boolean;
  ownerTaskRewrite?: boolean;
  scopes?: readonly string[];
  /** The store's `schedule.md`; read-only. */
  schedulePath?: string | null;
  /**
   * AG-3 round 3: the host-declared occasion of the turn. `dm` (one-to-one with the user) shows private rows (marked)
   * and schedule lines; anything else, missing included, is `shared`: c1 rows only.
   */
  occasion?: 'dm' | 'shared';
}

export interface AgendaLine {
  /** Set for a timeline row; schedule entries carry none. */
  item_id?: string;
  text: string;
  private: boolean;
  score: number;
  /** A private line on a wide turn (`dm`) that keeps one place inside the budget. */
  reserve?: true;
}

export interface AgendaScan {
  cue: TimeCue;
  /** Ranked lines, before the budget. */
  lines: AgendaLine[];
  /** A plans or range cue with a schedule-intent word: the render may use the larger budget (capacity only). */
  wide?: boolean;
}

const NONE: AgendaScan = { cue: { kind: 'none' }, lines: [] };

function agendaRows(db: Db, scopes: readonly string[]): ItemRow[] {
  return db.prepare(
    `SELECT * FROM items
     WHERE tier = 'agenda' AND status IN ('tentative', 'confirmed') AND suppressed = 0 AND visibility <> 'sealed'
       AND ${sealedSourceFree('items')} AND occurs_from_ts IS NOT NULL AND occurs_to_ts IS NOT NULL
       AND ${REWRITE_FILTER} AND ${scopeFilterFor(scopes)}`,
  ).all(...scopes) as unknown as ItemRow[];
}

// ---- line format ----

const two = (n: number) => String(n).padStart(2, '0');

/** The date span by precision, always with the year: `2023-06-29`, `2023-06-29 ~ 07-05`, `2023-08`, `about …`. */
export function formatSpan(from: string, to: string, precision: OccursPrecision): string {
  const [fy, fm] = from.split('-');
  const [ty, tm] = to.split('-');
  const tail = (a: string, b: string) => (a.slice(0, 4) === b.slice(0, 4) ? b.slice(5) : b);
  const monthSpan = () => (fy === ty && fm === tm ? `${fy}-${fm}` : `${fy}-${fm} ~ ${fy === ty ? tm : `${ty}-${tm}`}`);
  switch (precision) {
    case 'day': return from === to ? from : `${from} ~ ${tail(from, to)}`;
    case 'weekend':
    case 'week': return from === to ? from : `${from} ~ ${tail(from, to)}`;
    case 'month':
    case 'season': return monthSpan();
    case 'year': return fy === ty ? fy! : `${fy} ~ ${ty}`;
    case 'approx': return dayOf(to) - dayOf(from) > 62 ? `about ${monthSpan()}` : `about ${from === to ? from : `${from} ~ ${tail(from, to)}`}`;
  }
}

/** "in N days" / "N days ago" / "today" for day-level dates; "past" / "ongoing" / "upcoming" for coarser ones. */
export function dateStatus(from: string, to: string, today: string, exact: boolean): string {
  const f = dayOf(from), t = dayOf(to), n = dayOf(today);
  if (exact) {
    if (f === n && t === n) return 'today';
    if (f > n) return `in ${f - n} day${f - n === 1 ? '' : 's'}`;
    if (t < n) return `${n - t} day${n - t === 1 ? '' : 's'} ago`;
    return 'ongoing';
  }
  if (t < n) return 'past';
  if (f > n) return 'upcoming';
  return 'ongoing';
}

// ---- the scan ----

/** Expand schedule.md over one or more disjoint windows, deduplicating single entries and merging recurring dates. */
function listScheduleWindows(
  schedulePath: string,
  windows: readonly [string, string][],
  tz: string,
): { recurring: ScheduleRecurringView[]; single: ScheduleEntry[] } {
  if (windows.length === 1) return listScheduleRange(schedulePath, windows[0]![0], windows[0]![1], tz);
  const singleSeen = new Set<string>();
  const single: ScheduleEntry[] = [];
  const recurringMap = new Map<string, { view: ScheduleRecurringView; dates: Set<string> }>();
  for (const [from, to] of windows) {
    const listed = listScheduleRange(schedulePath, from, to, tz);
    for (const e of listed.single) {
      const key = `${e.id}\0${e.date}\0${e.time ?? ''}`;
      if (!singleSeen.has(key)) {
        singleSeen.add(key);
        single.push(e);
      }
    }
    for (const r of listed.recurring) {
      const existing = recurringMap.get(r.id);
      if (existing) {
        for (const d of r.dates) existing.dates.add(d);
      } else {
        recurringMap.set(r.id, { view: { ...r, dates: [] }, dates: new Set(r.dates) });
      }
    }
  }
  const recurring = [...recurringMap.values()].map(({ view, dates }) => ({
    ...view,
    dates: [...dates].sort(),
  }));
  return { recurring, single };
}

/**
 * Detects the turn's time cue and, if there is one, returns the ranked agenda lines this principal may read.
 * Returns no lines when nothing qualifies; the caller then renders exactly what it rendered before AG-2.
 */
export function scanAgenda(db: Db, input: AgendaScanInput): AgendaScan {
  const cfg = input.config;
  const tz = cfg.timezone;
  // Roles (worker, external, custom) never see agenda rows; the turn rules would admit their open ones.
  if (input.principal.kind === 'role') return NONE;
  if (input.experience && input.experience.authorized !== true) return NONE;
  const raw = detectTimeCue(input.query, input.now, tz);
  if (raw.kind === 'none') return NONE;
  const { ownerTask, frame, query, mentionedNonUserOnly } = turnFrame(db, input.query, input.tick, input.hybrid, input.experience, input.ownerTaskRewrite);
  if (frame && !query) return { cue: raw, lines: [] };
  // The cue and its spans come from the text the scan actually matches on: when the frame narrows the turn (a
  // withdrawn topic), the narrowed text decides, so spans never point into a different string.
  const cue = query === input.query ? raw : detectTimeCue(query, input.now, tz);
  if (cue.kind === 'none') return { cue, lines: [] };
  const p = localParts(input.now, tz);
  const today = `${p.year}-${two(p.month)}-${two(p.day)}`;
  const todayN = dayOf(today);
  const scopes = [...new Set(input.scopes ?? [])];

  // Privacy follows the host-declared occasion, not the wording of the turn (AG-3 round 3, user decision 2026-11-30;
  // supersedes the docs/13 §13.5 topic and third-person rules for the agenda block). In `dm` a private row is read
  // like an open one and marked; in `shared` (or no occasion) only c1 rows. Roles, sealed, forgotten, scopes and
  // strict-cloud rules are unchanged.
  const dm = input.occasion === 'dm';
  const experience = input.experience;
  const userFrameBlocks = !!(frame && !frame.personal) || mentionedNonUserOnly;
  const strictCloud = !!experience && cfg.privacy_mode === 'strict' && experience.modelLocation !== 'local';
  // Ranking runs on the cue-stripped content, never on the cue words ("日程安排", "schedule").
  const content = withoutCues(query, cue);
  const contentA = analyze(content);
  const blocked = experienceForbiddenIds(db, !!experience);
  const all = agendaRows(db, scopes).filter((r) => !blocked.has(r.item_id));
  const wide = cue.kind === 'plans' || (cue.kind === 'range' && cue.plans);
  const readable = (row: ItemRow): { ok: boolean; priv: boolean } => {
    // The level (docs/11 §11.15): sealed rows never reach here, so private means c3.
    const level = privacyClass(row, cfg.privacy);
    if (!dm && level !== 'c1') return { ok: false, priv: false };
    const priv = isPrivateLevel(level);
    const allow = evaluate(input.principal, 'memory:Read', row, {
      surface: 'turn',
      topical: priv,
      // AG-3 round 4: the host's dm declaration is the owner proof for this block, under every main policy.
      ownerProof: dm ? 'proved' : experience ? (ownerTask?.authorized ? 'proved' : 'unproved') : 'none',
      frameBlocks: !dm && userFrameBlocks,
      strictCloud,
      privacy: cfg.privacy,
    }).allow;
    return { ok: allow, priv };
  };

  const topicFrom = todayN - TOPIC_LOOKUP_RADIUS_DAYS;
  const topicTo = todayN + TOPIC_LOOKUP_RADIUS_DAYS;
  const rangeWindows: [string, string][] | null = cue.kind === 'range'
    ? (cue.ranges?.length ? cue.ranges : [[cue.from, cue.to]])
    : null;
  const bounds: [number, number][] | null = rangeWindows
    ? rangeWindows.map(([a, b]) => [dayOf(a), dayOf(b)])
    : cue.kind === 'when' ? [[topicFrom, topicTo]] : null;
  const rows = all.flatMap((row) => {
    const from = formatIsoDate(row.occurs_from_ts!, tz);
    const to = formatIsoDate(row.occurs_to_ts!, tz);
    const f = dayOf(from), t = dayOf(to);
    if (bounds && !bounds.some(([a, b]) => f <= b && t >= a)) return [];
    return [{ row, from, to, f, t, rel: relevanceOf(contentA, analyze(row.gist)) }];
  });

  // Lexical candidates through the same FTS index recall uses (bigrams and words), over the agenda pool only.
  const lexical = new Set<string>();
  if (rows.length && content.trim()) {
    const docs = rows.map((r) => ({ id: r.row.item_id, text: r.row.gist }));
    const bigrams = new TextIndex(docs, 'bigrams');
    const words = new TextIndex(docs, 'words');
    try {
      for (const h of bigrams.search(content, CANDIDATES)) lexical.add(h.id);
      for (const h of words.searchWords(content, CANDIDATES)) lexical.add(h.id);
    } finally {
      bigrams.close();
      words.close();
    }
  }
  const lexRel = (r: (typeof rows)[number]) => (lexical.has(r.row.item_id) ? r.rel : 0);

  let picked: { r: (typeof rows)[number]; score: number; dist: number }[];
  let windows: [string, string][] | null = null;
  if (cue.kind === 'range') {
    windows = rangeWindows;
    picked = rows.map((r) => ({ r, score: lexRel(r), dist: Math.abs(r.f - todayN) }));
  } else {
    const matched = rows.filter((r) => lexRel(r) >= AGENDA_RELEVANCE);
    if (cue.kind === 'when') {
      // Most recent first among equals.
      picked = matched.map((r) => ({ r, score: lexRel(r), dist: Math.max(0, todayN - r.t) }));
    } else {
      windows = [[today, isoOf(todayN + AGENDA_UPCOMING_DAYS)]];
      const ids = new Set(matched.map((r) => r.row.item_id));
      const upcoming = rows.filter((r) => !ids.has(r.row.item_id) && r.t >= todayN && r.f <= todayN + AGENDA_UPCOMING_DAYS);
      picked = [...matched, ...upcoming].map((r) => ({ r, score: lexRel(r) >= AGENDA_RELEVANCE ? lexRel(r) : 0, dist: Math.abs(r.f - todayN) }));
    }
  }

  // schedule.md is the authoritative appointment book: list it in the same window, unless the turn is about someone
  // else (the frame that blocks the user's private rows; D1). A recurring arrangement is one line; at most
  // SCHEDULE_LINES lines. A day-precision timeline row on the same date as an entry, with shared content, repeats it
  // and is dropped (B2).
  // AG-3 round 3: schedule entries are the user's own, so they show only in `dm`, on every time-cued turn there.
  // A `when` question matches by topic within a year either side (round 4).
  const onTopic = (title: string) => relevanceOf(contentA, analyze(title)) >= AGENDA_RELEVANCE;
  const listed = dm && input.schedulePath && (windows || cue.kind === 'when')
    ? listScheduleWindows(input.schedulePath, windows ?? [[isoOf(topicFrom), isoOf(topicTo)]], tz)
    : { recurring: [], single: [] };
  const schedule = windows ? listed : { single: listed.single.filter((e) => onTopic(e.title)), recurring: listed.recurring.filter((r) => onTopic(r.title)) };
  const entryDates = [
    ...schedule.single.map((e) => ({ date: e.date, title: e.title })),
    ...schedule.recurring.flatMap((r) => r.dates.map((date) => ({ date, title: r.title }))),
  ];
  const repeats = (r: (typeof rows)[number]) => r.row.occurs_precision === 'day' && r.f === r.t &&
    entryDates.some((e) => e.date === r.from && sharesContent(e.title, { gist: r.row.gist }));

  // One ranking for both sources: relevance to the turn, then distance from today, then date.
  // For range and plans questions, at equal relevance (AG-3 item 2): rows whose span lies inside the asked window,
  // then upcoming before past, then day- and weekend-level rows (and schedule entries) before coarse ones, then
  // distance from today. A month-level plan for "next month" is inside the range and no longer loses to a row that
  // only overlaps it; a dated appointment is not crowded out by month-level rows.
  const ranks = cue.kind !== 'when';
  const windowDays = windows ? windows.map(([a, b]): [number, number] => [dayOf(a), dayOf(b)]) : null;
  const order = (f: number, t: number, fine: boolean) => ranks
    ? { inside: windowDays?.some(([wa, wb]) => f >= wa && t <= wb) ? 0 : 1, past: t < todayN ? 1 : 0, tier: fine ? 0 : 1 }
    : { inside: 0, past: 0, tier: 0 };
  type Ranked = { line: AgendaLine; score: number; inside: number; past: number; tier: number; dist: number; at: number; schedule: boolean };
  const ranked: Ranked[] = [];
  for (const e of schedule.single) {
    const status = e.status === 'cancelled' ? 'cancelled' : dateStatus(e.date, e.date, today, true);
    const score = relevanceOf(contentA, analyze(e.title));
    ranked.push({ line: { text: `[${e.date}${e.time ? ` ${e.time}` : ''}, schedule, ${status}] ${e.title}`, private: false, score },
      score, ...order(dayOf(e.date), dayOf(e.date), true), dist: Math.abs(dayOf(e.date) - todayN), at: dayOf(e.date), schedule: true });
  }
  for (const r of schedule.recurring) {
    const score = relevanceOf(contentA, analyze(r.title));
    // One occurrence in the window reads as a dated entry; more collapse into one recurring line (A3).
    const when = r.dates.length === 1 ? `${r.dates[0]} ${r.time}` : r.day === 'Daily' ? `daily ${r.time}` : `every ${r.day} ${r.time}`;
    const status = r.dates.length === 1 ? `, ${dateStatus(r.dates[0]!, r.dates[0]!, today, true)}` : '';
    const days = r.dates.map(dayOf);
    ranked.push({ line: { text: `[${when}, schedule${status}] ${r.title}`, private: false, score },
      score, ...order(Math.min(...days), Math.max(...days), true), dist: Math.min(...days.map((d) => Math.abs(d - todayN))), at: days[0]!, schedule: true });
  }
  for (const { r, score, dist } of picked) {
    if (repeats(r)) continue;
    const gate = readable(r.row);
    if (!gate.ok) continue;
    const precision = (r.row.occurs_precision ?? 'approx') as OccursPrecision;
    const exact = precision === 'day' || precision === 'weekend';
    const tags = [formatSpan(r.from, r.to, precision), ...(r.row.kind === 'plan' ? ['plan'] : []), dateStatus(r.from, r.to, today, exact),
      ...(gate.priv ? ['private'] : [])];
    // A private row on a wide turn keeps one line inside the budget (renderAgendaBlock); private rows exist only in dm.
    const reserve = gate.priv && wide;
    ranked.push({ line: { item_id: r.row.item_id, text: `[${tags.join(', ')}] ${r.row.gist}`, private: gate.priv, score, ...(reserve && { reserve }) },
      score, ...order(r.f, r.t, exact), dist, at: r.f, schedule: false });
  }
  ranked.sort((x, y) => y.score - x.score || x.inside - y.inside || x.past - y.past || x.tier - y.tier || x.dist - y.dist || x.at - y.at || x.line.text.localeCompare(y.line.text));
  let scheduleLines = 0;
  const lines: AgendaLine[] = [];
  for (const x of ranked) {
    if (x.schedule && scheduleLines++ >= SCHEDULE_LINES) continue;
    lines.push(x.line);
  }
  return { cue, lines, ...(wide && { wide: true }) };
}

// AG-2 (docs/13 §13.5): the agenda scan. On a user turn that asks about time, read the timeline rows (tier =
// agenda) and, when a schedule file is configured, its entries in the same range, then turn them into `<agenda>`
// lines. Never injected otherwise; never embedded (agenda rows have no vectors); never counted as use.
//
// Privacy runs the same read decision as recall's gate (iam/policy.ts evaluate on the `turn` surface, with the
// frame and owner proof from `turnFrame`). Structural rules on top: roles never see agenda rows; a private row needs
// a topic match of its own (a range match alone never shows it); sealed, suppressed, forgotten and rewrite-queued
// rows are never read.

import type { Db } from '../store/db.ts';
import type { ItemRow, OccursPrecision } from '../store/items.ts';
import { experienceForbiddenIds } from '../store/experience.ts';
import { sharesContent } from '../compile/content-keys.ts';
import { listScheduleRange } from '../control/schedule/schedule.ts';
import { evaluate, type Principal } from '../iam/policy.ts';
import type { RetrieveConfig } from './config.ts';
import { REWRITE_FILTER, scopeFilterFor } from './eligible.ts';
import type { ExperienceRecallAuthority } from './experience-policy.ts';
import { turnFrame } from './recall.ts';
import { TextIndex } from './text-index.ts';
import { formatIsoDate, localParts } from './time.ts';
import { dayOf, detectTimeCue, isoOf, withoutCues, type TimeCue } from './time-cues.ts';
import { analyze, relevanceOf, topicMatch } from './tokenize.ts';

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
}

export interface AgendaLine {
  /** Set for a timeline row; schedule entries carry none. */
  item_id?: string;
  text: string;
  private: boolean;
  score: number;
}

export interface AgendaScan {
  cue: TimeCue;
  /** Ranked lines, before the budget. */
  lines: AgendaLine[];
}

const NONE: AgendaScan = { cue: { kind: 'none' }, lines: [] };

function agendaRows(db: Db, scopes: readonly string[]): ItemRow[] {
  return db.prepare(
    `SELECT * FROM items
     WHERE tier = 'agenda' AND status IN ('tentative', 'confirmed') AND suppressed = 0 AND visibility <> 'sealed'
       AND occurs_from_ts IS NOT NULL AND occurs_to_ts IS NOT NULL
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

/** Words that ask about one's schedule in general, beyond the cue words themselves; they never make a topic. */
const GENERIC_SCHEDULE = /安排|行程|日程|计划|打算|事情|事儿|事|活动|哪些|有什么|干|做|忙|看看|告诉|帮我|查查|一下|列|\b(?:plans?|planned|schedule|agenda|anything|something|things?|events?|on|coming|up|going|have|any|doing|got)\b/giu;

/** A range question with no content of its own: only cue, question and schedule words ("下周我的日程安排是什么？"). */
export function genericScheduleAsk(content: string): boolean {
  return analyze(content.replace(GENERIC_SCHEDULE, ' ')).atomWeights.every((w) => w === 0);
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

  // Same read decision as recall's gate (recall.ts), on the same frame.
  const experience = input.experience;
  const userFrameBlocks = !!(frame && !frame.personal) || mentionedNonUserOnly;
  const strictCloud = !!experience && cfg.privacy_mode === 'strict' && experience.modelLocation !== 'local';
  // The private topic test runs on the cue-stripped content, never on the cue words ("日程安排", "schedule").
  const content = withoutCues(query, cue);
  const contentA = analyze(content);
  const blocked = experienceForbiddenIds(db, !!experience);
  // The owner asking about their own schedule ("下周有什么安排", "what's on next week") is the topic: private rows render
  // (marked private) without a topic match of their own. A content question keeps the A2 rule. The frame, roles,
  // sealed and forgotten rules are unchanged (the frame still goes to evaluate below).
  const ownSchedule = cue.kind === 'plans' || (cue.kind === 'range' && genericScheduleAsk(content));
  const readable = (row: ItemRow): { ok: boolean; priv: boolean } => {
    const priv = row.visibility !== 'open';
    const topical = priv && (ownSchedule || topicMatch(contentA, analyze([row.gist, row.detail].filter(Boolean).join(' \n ')), cfg.use_relevance_threshold));
    if (priv && !topical) return { ok: false, priv };
    const allow = evaluate(input.principal, 'memory:Read', row, {
      surface: 'turn',
      topical,
      ownerProof: experience ? (ownerTask?.authorized ? 'proved' : 'unproved') : 'none',
      frameBlocks: userFrameBlocks,
      strictCloud,
    }).allow;
    return { ok: allow, priv };
  };

  const rows = agendaRows(db, scopes).filter((r) => !blocked.has(r.item_id)).map((row) => {
    const from = formatIsoDate(row.occurs_from_ts!, tz);
    const to = formatIsoDate(row.occurs_to_ts!, tz);
    return { row, from, to, f: dayOf(from), t: dayOf(to), rel: relevanceOf(contentA, analyze(row.gist)) };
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
  let window: [string, string] | null = null;
  if (cue.kind === 'range') {
    const a = dayOf(cue.from), b = dayOf(cue.to);
    window = [cue.from, cue.to];
    picked = rows.filter((r) => r.f <= b && r.t >= a).map((r) => ({ r, score: lexRel(r), dist: Math.abs(r.f - todayN) }));
  } else {
    const matched = rows.filter((r) => lexRel(r) >= AGENDA_RELEVANCE);
    if (cue.kind === 'when') {
      // Most recent first among equals.
      picked = matched.map((r) => ({ r, score: lexRel(r), dist: Math.max(0, todayN - r.t) }));
    } else {
      window = [today, isoOf(todayN + AGENDA_UPCOMING_DAYS)];
      const ids = new Set(matched.map((r) => r.row.item_id));
      const upcoming = rows.filter((r) => !ids.has(r.row.item_id) && r.t >= todayN && r.f <= todayN + AGENDA_UPCOMING_DAYS);
      picked = [...matched, ...upcoming].map((r) => ({ r, score: lexRel(r) >= AGENDA_RELEVANCE ? lexRel(r) : 0, dist: Math.abs(r.f - todayN) }));
    }
  }

  // schedule.md is the authoritative appointment book: list it in the same window, unless the turn is about someone
  // else (the frame that blocks the user's private rows; D1). A recurring arrangement is one line; at most
  // SCHEDULE_LINES lines. A day-precision timeline row on the same date as an entry, with shared content, repeats it
  // and is dropped (B2).
  const schedule = window && input.schedulePath && !userFrameBlocks
    ? listScheduleRange(input.schedulePath, window[0], window[1], tz)
    : { recurring: [], single: [] };
  const entryDates = [
    ...schedule.single.map((e) => ({ date: e.date, title: e.title })),
    ...schedule.recurring.flatMap((r) => r.dates.map((date) => ({ date, title: r.title }))),
  ];
  const repeats = (r: (typeof rows)[number]) => r.row.occurs_precision === 'day' && r.f === r.t &&
    entryDates.some((e) => e.date === r.from && sharesContent(e.title, { gist: r.row.gist }));

  // One ranking for both sources: relevance to the turn, then distance from today, then date.
  type Ranked = { line: AgendaLine; score: number; dist: number; at: number; schedule: boolean };
  const ranked: Ranked[] = [];
  for (const e of schedule.single) {
    const status = e.status === 'cancelled' ? 'cancelled' : dateStatus(e.date, e.date, today, true);
    const score = relevanceOf(contentA, analyze(e.title));
    ranked.push({ line: { text: `[${e.date}${e.time ? ` ${e.time}` : ''}, schedule, ${status}] ${e.title}`, private: false, score },
      score, dist: Math.abs(dayOf(e.date) - todayN), at: dayOf(e.date), schedule: true });
  }
  for (const r of schedule.recurring) {
    const score = relevanceOf(contentA, analyze(r.title));
    // One occurrence in the window reads as a dated entry; more collapse into one recurring line (A3).
    const when = r.dates.length === 1 ? `${r.dates[0]} ${r.time}` : r.day === 'Daily' ? `daily ${r.time}` : `every ${r.day} ${r.time}`;
    const status = r.dates.length === 1 ? `, ${dateStatus(r.dates[0]!, r.dates[0]!, today, true)}` : '';
    const days = r.dates.map(dayOf);
    ranked.push({ line: { text: `[${when}, schedule${status}] ${r.title}`, private: false, score },
      score, dist: Math.min(...days.map((d) => Math.abs(d - todayN))), at: days[0]!, schedule: true });
  }
  for (const { r, score, dist } of picked) {
    if (repeats(r)) continue;
    const gate = readable(r.row);
    if (!gate.ok) continue;
    const precision = (r.row.occurs_precision ?? 'approx') as OccursPrecision;
    const exact = precision === 'day' || precision === 'weekend';
    const tags = [formatSpan(r.from, r.to, precision), ...(r.row.kind === 'plan' ? ['plan'] : []), dateStatus(r.from, r.to, today, exact),
      ...(gate.priv ? ['private'] : [])];
    ranked.push({ line: { item_id: r.row.item_id, text: `[${tags.join(', ')}] ${r.row.gist}`, private: gate.priv, score }, score, dist, at: r.f, schedule: false });
  }
  ranked.sort((x, y) => y.score - x.score || x.dist - y.dist || x.at - y.at || x.line.text.localeCompare(y.line.text));
  let scheduleLines = 0;
  const lines: AgendaLine[] = [];
  for (const x of ranked) {
    if (x.schedule && scheduleLines++ >= SCHEDULE_LINES) continue;
    lines.push(x.line);
  }
  return { cue, lines };
}

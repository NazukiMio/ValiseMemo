import {
  type ScheduleDay,
  addScheduleDays, normalizeScheduleDate, normalizeScheduleDay, normalizeScheduleDestination, normalizeScheduleTime,
  normalizeScheduleWeek, occursOn, scheduleDateDistance, scheduleToday, ScheduleInputError,
} from './dates.ts';
import {
  arrangementKey, cleanCell, commitScheduleFile, datedEventRow, digest, historyRow, loadScheduleFile, overrideRow,
  recurringRow, type DatedEvent, type DateOverride, type Recurring, type ScheduleFile, type ScheduleHistory,
} from './file.ts';

export interface ScheduleAccess {
  authorized: boolean;
  recordId: string;
  text: string;
  timestamp: number;
  timezone: string;
}

interface WriteRequest {
  title: string;
  evidence: string;
  expectedRevision?: string;
}

export type ScheduleRequest =
  | { action: 'list' | 'history'; date?: string; through?: string; title?: string }
  | (WriteRequest & { action: 'set_recurring'; day: string; time: string })
  | (WriteRequest & { action: 'set_override'; date: string; time?: string; moveTo?: string; cancel?: boolean; calendarEvidence?: string })
  | (WriteRequest & { action: 'add_event'; date: string; time: string });

export interface ScheduleEntry {
  id: string;
  title: string;
  originalDate: string;
  date: string;
  time: string;
  status: 'scheduled' | 'cancelled';
  source: 'schedule' | 'calendar';
  confirmed?: { at: number; recordId: string };
}

export interface CalendarLookup {
  from: string;
  through: string;
  timezone: string;
  title?: string;
}

export interface CalendarEffect {
  idempotencyKey: string;
  entry: ScheduleEntry;
}

export interface ScheduleResult {
  status: 'listed' | 'history' | 'updated' | 'unchanged' | 'unauthorized' | 'invalid' | 'invalid_file' | 'conflict' | 'not_found';
  revision?: string;
  timezone?: string;
  entries?: ScheduleEntry[];
  history?: ScheduleHistory[];
  issues?: ScheduleFile['issues'];
  more?: boolean;
  message?: string;
  calendarLookup?: CalendarLookup;
  calendarEffect?: CalendarEffect;
}

const MAX_DAYS = 31;
const MAX_ROWS = 20;
export const TOPIC_LOOKUP_RADIUS_DAYS = 365;
const QUOTATION = /[“「『"][^”」』"\n]+[”」』"]/gu;
const INDIRECT = /(?:假如|假设|举例|如果|要是|设想|试着|据说|听说|翻译|润色|台词|他(?:们)?说|她(?:们)?说|别人说|朋友说|同事说)|\b(?:hypothetical|suppose|as an example|translate|proofread|(?:he|she|they) said)\b/iu;
const NEGATED = /(?:不是|并非|没有|不用|无需|不必|别|不要|不想|拒绝)(?:再|去|把|给|替我|帮我|想|要|继续|只){0,3}(?:记|存|录|改|取消|挪|调|同步|写)|\b(?:don't|do not|no need to) (?:record|save|change|move|cancel|update)\b/iu;
const CHANGE = /改到|改成|改为|调整到|调到|挪到|移到|换成|换到|提前到|推迟到|延到|变成|\b(?:change|move|reschedule|switch)\b[^.!?]{0,55}?\bto\b/giu;
const CANCEL = /(?:取消|不举行|不办了|停一次|不去了)|\b(?:cancel|skip)\b/iu;
const CALENDAR_EDIT = /(?:同步|修改|改|更新|移到|挪到|取消|写到|加到).{0,18}(?:日历|行事曆)|(?:日历|行事曆).{0,18}(?:同步|改|更新|取消)|\b(?:update|change|cancel|move|sync)\b.{0,28}\bcalendar\b/iu;
const CALENDAR_DENIED = /(?:无需|不用|不必|不要|别)(?:再|去|帮我)*(?:(?:同步|修改|改|更新|写到|加到)[^，,。!?！？]{0,15}(?:日历|行事曆)|(?:动|碰)(?:我的)?(?:日历|行事曆))|\b(?:do not|don't|no need to) (?:update|change|sync)\b[^.!?]{0,28}\bcalendar\b/giu;
const RECURRING_INTENT = /固定|常规|通常|今后|往后|以后|\b(?:regularly|from now on)\b/iu;
const QUESTION = /[？?]|(?:吗|么)\s*[。.!！]?$|是否|是不是|\b(?:what time|which day|is it)\b/iu;
const POLITE_REQUEST = /^(?:请|麻烦|能不能|可不可以|可以|能帮我|帮我|请问能不能|(?:could|can|would) you|please).*(?:记下|记录|改|挪|调|取消|同步|record|change|move|cancel|update|sync)/iu;
const SENTENCE_BOUNDARY = /[。.!！？?\n]/u;
const UNCONFIRMED_EVENT = /(?:不|没)(?:再|准备|打算|会|想){0,2}(?:去|参加|到场)|(?:不|尚未|还没|未)确定|待定|暂定|可能|大概|或许|取消|看情况|\b(?:might|maybe|tentative|not going|won't attend|called off|cancelled)\b/iu;

function evidenceFor(access: ScheduleAccess, request: Extract<ScheduleRequest, WriteRequest>): string {
  const { evidence, title } = request;
  const unquoted = access.text.replace(QUOTATION, ' ');
  if (typeof evidence !== 'string' || !evidence.trim() || evidence.length > 500 ||
      !unquoted.includes(evidence) || !evidence.includes(cleanCell(title))) {
    throw new ScheduleInputError('Use the current user’s direct, exact schedule wording');
  }
  const at = unquoted.indexOf(evidence);
  const priorSentence = unquoted.slice(0, at).split(SENTENCE_BOUNDARY).at(-1) ?? '';
  const tail = SENTENCE_BOUNDARY.test(evidence.trim().at(-1) ?? '') ? '' : unquoted.slice(at + evidence.length);
  const end = tail.search(SENTENCE_BOUNDARY);
  const sentence = `${priorSentence}${evidence}${end < 0 ? tail : tail.slice(0, end + 1)}`.trim();
  if (INDIRECT.test(sentence) || NEGATED.test(sentence.replace(CALENDAR_DENIED, ' '))) {
    throw new ScheduleInputError('Use the current user’s direct, affirmative schedule wording');
  }
  if (QUESTION.test(sentence) && !POLITE_REQUEST.test(sentence)) {
    throw new ScheduleInputError('A question about the schedule does not confirm a change');
  }
  if (request.action === 'add_event' && UNCONFIRMED_EVENT.test(sentence)) {
    throw new ScheduleInputError('Add a dated event only when the user confirms that it is happening');
  }
  return evidence;
}

function literal(evidence: string, field: string, label: string): string {
  if (typeof field !== 'string' || !field.trim() || field.length > 60) {
    throw new ScheduleInputError(`Supply the user’s exact ${label} phrase`);
  }
  const position = evidence.indexOf(field);
  if (position < 0 || (/^\d/u.test(field) && /\d/u.test(evidence[position - 1] ?? '')) ||
      (/\d$/u.test(field) && /\d/u.test(evidence[position + field.length] ?? '')) ||
      (/^[a-z]/iu.test(field) && /[a-z]/iu.test(evidence[position - 1] ?? '')) ||
      (/[a-z]$/iu.test(field) && /[a-z]/iu.test(evidence[position + field.length] ?? ''))) {
    throw new ScheduleInputError(`Supply the user’s exact ${label} phrase`);
  }
  return field;
}

function revisedText(evidence: string): { before: string; after: string } {
  const change = [...evidence.matchAll(CHANGE)].at(-1);
  return change
    ? { before: evidence.slice(0, change.index), after: evidence.slice(change.index + change[0].length) }
    : { before: evidence, after: evidence };
}

function recurringOn(row: Recurring, date: string): boolean {
  return (!row.from || row.from <= date) && (!row.through || date <= row.through) && occursOn(row.day, date);
}

function fileConfirmation(file: ScheduleFile, receipt: string): ScheduleEntry['confirmed'] {
  const history = file.history.find(({ value }) => receipt && value.receipt === receipt)?.value;
  return history ? { at: history.at, recordId: history.recordId } : undefined;
}

function occurrence(file: ScheduleFile, base: Recurring, originalDate: string, override?: DateOverride): ScheduleEntry {
  return {
    id: base.id, title: base.title, originalDate, date: override?.date || originalDate,
    time: override ? override.time : base.time, status: override?.status ?? 'scheduled', source: 'schedule',
    confirmed: fileConfirmation(file, override ? override.receipt : base.receipt),
  };
}

function datedOccurrence(file: ScheduleFile, event: DatedEvent): ScheduleEntry {
  return {
    id: event.id, title: event.title, date: event.date, originalDate: event.date, time: event.time,
    status: 'scheduled', source: 'schedule', confirmed: fileConfirmation(file, event.receipt),
  };
}

function dateWindow(request: { date?: string; through?: string }, today: string): { from: string; through: string } {
  const week = request.date === undefined ? undefined : normalizeScheduleWeek(request.date, today);
  const from = week?.from ?? (request.date === undefined ? today : normalizeScheduleDate(request.date, today));
  const through = request.through === undefined ? week?.through ?? from : normalizeScheduleDate(request.through, today);
  const distance = scheduleDateDistance(from, through);
  if (distance < 0 || distance >= MAX_DAYS) throw new ScheduleInputError('Select a range of one to 31 days');
  return { from, through };
}

function listed(
  file: ScheduleFile, lookup: CalendarLookup, limit = MAX_ROWS,
): ScheduleResult {
  const { from, through, title } = lookup;
  const matches = (row: Pick<Recurring, 'title'>) => !title || arrangementKey(row.title) === arrangementKey(title);
  const inside = (date: string) => date >= from && date <= through;
  const candidates = file.recurring.map(({ value }) => value).filter(matches);
  const touchedDates = new Map<string, ScheduleEntry>();
  if (candidates.length) {
    const distance = scheduleDateDistance(from, through);
    for (let step = 0; step <= distance; step++) {
      const date = addScheduleDays(from, step);
      for (const row of candidates.filter((row) => recurringOn(row, date))) {
        const override = file.overrides.find(({ value }) => value.id === row.id && value.originalDate === date)?.value;
        touchedDates.set(`${row.id}/${date}`, occurrence(file, row, date, override));
      }
    }
  }
  // Include moved occurrences when the query covers their destination but omits their original date.
  for (const { value } of file.overrides) {
    if (!inside(value.date)) continue;
    const row = candidates.find((candidate) => candidate.id === value.id && recurringOn(candidate, value.originalDate));
    if (row) touchedDates.set(`${row.id}/${value.originalDate}`, occurrence(file, row, value.originalDate, value));
  }
  const dated = file.events.filter(({ value }) => inside(value.date) && matches(value)).map(({ value }) => datedOccurrence(file, value));
  const entries = [...touchedDates.values(), ...dated].sort((a, b) =>
    a.date.localeCompare(b.date) || a.time.localeCompare(b.time) || a.title.localeCompare(b.title));
  return {
    status: 'listed', revision: file.revision, timezone: lookup.timezone, calendarLookup: lookup,
    entries: entries.slice(0, limit), more: entries.length > limit, issues: file.issues,
  };
}

function historyOf(
  file: ScheduleFile, request: { date?: string; through?: string; title?: string }, today: string, timezone: string,
): ScheduleResult {
  const range = request.date === undefined && request.through === undefined ? undefined : dateWindow(request, today);
  const key = request.title && arrangementKey(request.title);
  const ids = new Set([...file.recurring, ...file.events]
    .filter(({ value }) => !key || arrangementKey(value.title) === key).map(({ value }) => value.id));
  const history = file.history.map(({ value }) => value).filter((r) =>
    (!key || ids.has(r.id)) && (!range || (r.originalDate >= range.from && r.originalDate <= range.through)));
  history.reverse();
  return {
    status: 'history', revision: file.revision, timezone, history: history.slice(0, MAX_ROWS),
    more: history.length > MAX_ROWS, issues: file.issues,
  };
}

type MutationResult = Pick<ScheduleResult, 'status' | 'message' | 'entries' | 'calendarEffect' | 'calendarLookup'>;
const conflict = (message: string): MutationResult => ({ status: 'conflict', message });

function sameSlotWrite(file: ScheduleFile, access: ScheduleAccess, action: ScheduleHistory['action'], id: string, date: string) {
  return file.history.find(({ value }) =>
    value.recordId === access.recordId && value.id === id && value.action === action && value.originalDate === date)?.value;
}

function addDatedEvent(
  path: string, file: ScheduleFile, access: ScheduleAccess, request: Extract<ScheduleRequest, { action: 'add_event' }>,
  today: string, evidence: string,
): MutationResult {
  const proposed = revisedText(evidence).after;
  const date = normalizeScheduleDate(literal(proposed, request.date, 'date'), today);
  const time = normalizeScheduleTime(literal(proposed, request.time, 'time'));
  const title = cleanCell(request.title);
  const id = `evt-${digest(JSON.stringify([arrangementKey(title), date])).slice(0, 16)}`;
  const receipt = digest(JSON.stringify([access.recordId, request.action, id, time])).slice(0, 24);
  const prior = sameSlotWrite(file, access, request.action, id, date);
  const calendarLookup = { title, from: date, through: date, timezone: access.timezone };
  const current = listed(file, calendarLookup).entries?.find((entry) => entry.date === date && entry.status === 'scheduled');
  if (prior) {
    if (prior.receipt !== receipt || !current || current.time !== time) return conflict('This user message already recorded a dated event');
    return { status: 'unchanged', entries: [current], calendarLookup };
  }
  if (request.expectedRevision !== undefined && request.expectedRevision !== file.revision) return conflict('schedule.md changed since it was read');
  if (current) {
    return current.time === time ? { status: 'unchanged', entries: [current], calendarLookup } :
      conflict('This arrangement already has a different time on that date');
  }
  const event: DatedEvent = { id, title, date, time, receipt };
  const history: ScheduleHistory = {
    at: access.timestamp, recordId: access.recordId, receipt, action: request.action, id, originalDate: date,
    before: 'none', after: `${date} ${time}`,
  };
  const additions = { History: historyRow(history), 'Dated events': datedEventRow(event) };
  if (!commitScheduleFile(path, file, new Map(), additions)) return conflict('schedule.md changed during the write');
  const entry = datedOccurrence(file, event);
  entry.confirmed = { at: access.timestamp, recordId: access.recordId };
  return { status: 'updated', entries: [entry], calendarLookup };
}

function editRecurring(
  path: string, file: ScheduleFile, access: ScheduleAccess, request: Extract<ScheduleRequest, { action: 'set_recurring' }>,
  today: string, evidence: string,
): MutationResult {
  const proposed = revisedText(evidence).after;
  const day = normalizeScheduleDay(literal(proposed, request.day, 'recurring day'), RECURRING_INTENT.test(evidence));
  const time = normalizeScheduleTime(literal(proposed, request.time, 'time'));
  const series = file.recurring.filter(({ value }) => arrangementKey(value.title) === arrangementKey(request.title));
  const current = series.find(({ value }) => (!value.from || value.from <= today) && (!value.through || today <= value.through));
  const next = series.find(({ value }) => value.from > today);
  const id = series[0]?.value.id ?? `arr-${digest(arrangementKey(request.title)).slice(0, 12)}`;
  const title = series[0]?.value.title ?? cleanCell(request.title);
  const receipt = digest(JSON.stringify([access.recordId, request.action, id, today, day, time])).slice(0, 24);
  const prior = sameSlotWrite(file, access, request.action, id, today);
  if (prior?.receipt === receipt) return { status: 'unchanged' };
  if (prior) return conflict('This user message already wrote a different recurring arrangement');
  if (request.expectedRevision !== undefined && request.expectedRevision !== file.revision) return conflict('schedule.md changed since it was read');
  if (current?.value.day === day && current.value.time === time) return { status: 'unchanged' };
  if (current && request.expectedRevision !== file.revision) return conflict('Read the current schedule revision before replacing a recurring arrangement');
  if (next) return conflict('The arrangement has a later recurring period that would conflict with this change');
  if (current && current.value.day !== day &&
      file.overrides.some(({ value }) => value.id === id && value.originalDate >= today && !occursOn(day, value.originalDate))) {
    return conflict('A dated override refers to a day changed by this arrangement');
  }
  const recurring: Recurring = { id, title, day, time, from: today, through: '', receipt };
  const before = current ? `${current.value.day} ${current.value.time}` : 'none';
  const entry: ScheduleHistory = {
    at: access.timestamp, recordId: access.recordId, receipt, action: request.action, id, originalDate: today,
    before, after: `${day} ${time}`,
  };
  const replacements = new Map<number, string>();
  const additions: Parameters<typeof commitScheduleFile>[3] = { History: historyRow(entry) };
  if (current?.value.from === today) replacements.set(current.index, recurringRow(recurring));
  else {
    if (current) replacements.set(current.index, recurringRow({ ...current.value, through: addScheduleDays(today, -1) }));
    additions.Recurring = recurringRow(recurring);
  }
  return commitScheduleFile(path, file, replacements, additions) ? { status: 'updated' } : conflict('schedule.md changed during the write');
}

function editOccurrence(
  path: string, file: ScheduleFile, access: ScheduleAccess, request: Extract<ScheduleRequest, { action: 'set_override' }>,
  today: string, evidence: string,
): MutationResult {
  const { before: priorText, after: newText } = revisedText(evidence);
  const idOf = (row: Recurring) => arrangementKey(row.title) === arrangementKey(request.title);
  const datePhrase = literal(priorText, request.date, 'original date or week');
  const week = normalizeScheduleWeek(datePhrase, today);
  const dateEnd = priorText.indexOf(datePhrase) + datePhrase.length;
  if (week && /[一二三四五六日天]/u.test(priorText[dateEnd] ?? '')) {
    throw new ScheduleInputError('Use the specific weekday in the user’s date phrase');
  }
  const dates = week ? Array.from({ length: 7 }, (_, day) => addScheduleDays(week.from, day)) :
    [normalizeScheduleDate(datePhrase, today)];
  const matching = dates.flatMap((date) => file.recurring.filter(({ value }) => idOf(value) && recurringOn(value, date))
    .map(({ value: base }) => ({ originalDate: date, base })));
  if (matching.length > 1) return conflict('More than one occurrence matches. Specify its original date');
  if (matching.length === 0) return { status: 'not_found', message: 'No occurrence of that arrangement on the original date or week' };
  const { originalDate, base } = matching[0]!;
  const previous = file.overrides.find(({ value }) => value.id === base.id && value.originalDate === originalDate);
  const cancel = request.cancel === true;
  if (request.cancel !== undefined && typeof request.cancel !== 'boolean') throw new ScheduleInputError('Expected a boolean cancel field');
  if (cancel ? !CANCEL.test(evidence) || request.time !== undefined || request.moveTo !== undefined
    : CANCEL.test(evidence) || (request.time === undefined && request.moveTo === undefined)) {
    throw new ScheduleInputError('State one cancellation or the replacement date or time');
  }
  const date = cancel ? '' : request.moveTo === undefined ? previous?.value.date || originalDate :
    normalizeScheduleDestination(literal(newText, request.moveTo, 'replacement date'), today, originalDate);
  const time = cancel ? '' : request.time === undefined ? previous?.value.time || base.time :
    normalizeScheduleTime(literal(newText, request.time, 'replacement time'));
  const calendarEvidence = request.calendarEvidence === undefined ? '' : literal(evidence, request.calendarEvidence, 'calendar permission');
  if (calendarEvidence && (!CALENDAR_EDIT.test(calendarEvidence) || [...access.text.matchAll(CALENDAR_DENIED)].length > 0)) {
    throw new ScheduleInputError('Calendar edits require an explicit request to edit the calendar');
  }
  const receipt = digest(JSON.stringify([access.recordId, request.action, base.id, originalDate, date, time, cancel, !!calendarEvidence])).slice(0, 24);
  const prior = sameSlotWrite(file, access, request.action, base.id, originalDate);
  if (prior && prior.receipt !== receipt) return conflict('This user message already wrote a different dated change');
  if (!prior && request.expectedRevision !== undefined && request.expectedRevision !== file.revision) return conflict('schedule.md changed since it was read');
  const status = cancel ? 'cancelled' : 'scheduled';
  const override: DateOverride = { id: base.id, originalDate, date, time, status, receipt };
  const before = occurrence(file, base, originalDate, previous?.value);
  const entry = occurrence(file, base, originalDate, override);
  entry.confirmed = { at: access.timestamp, recordId: access.recordId };
  const lookup = {
    title: entry.title, timezone: access.timezone, from: [originalDate, entry.date].sort()[0]!, through: [originalDate, entry.date].sort()[1]!,
  };
  const same = previous?.value.status === status && previous.value.date === date && previous.value.time === time;
  if (prior) return {
    status: 'unchanged', entries: [before], calendarLookup: lookup, message: 'This user message was already applied',
  };
  if (!calendarEvidence && (same || (!cancel && date === originalDate && time === base.time && !previous))) return {
    status: 'unchanged', entries: [entry], calendarLookup: lookup,
  };
  if (previous && !same && request.expectedRevision !== file.revision) return conflict('Read the current schedule revision before replacing a dated override');
  const history: ScheduleHistory = {
    at: access.timestamp, recordId: access.recordId, receipt, action: request.action, id: base.id, originalDate,
    before: before.status === 'cancelled' ? 'cancelled' : `${before.date} ${before.time}`,
    after: cancel ? 'cancelled' : `${date} ${time}`,
  };
  const replacements = previous ? new Map([[previous.index, overrideRow(override)]]) : new Map<number, string>();
  const additions = previous ? { History: historyRow(history) } :
    { History: historyRow(history), 'Date overrides': overrideRow(override) };
  if (!commitScheduleFile(path, file, replacements, additions)) return conflict('schedule.md changed during the write');
  return {
    status: 'updated', entries: [entry], calendarLookup: lookup,
    ...(calendarEvidence && { calendarEffect: { idempotencyKey: receipt, entry } }),
  };
}

/** Schedule IO is scoped to the currently admitted user record by the caller. */
export function runSchedule(path: string, access: ScheduleAccess, request: ScheduleRequest): ScheduleResult {
  if (!access.authorized) return { status: 'unauthorized' };
  try {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/u.test(access.recordId) ||
        typeof access.text !== 'string' || typeof access.timezone !== 'string' || !request) {
      throw new ScheduleInputError('The active user record is missing');
    }
    const today = scheduleToday(access.timestamp, access.timezone);
    const file = loadScheduleFile(path);
    if (file.issues.length) {
      const title = request.action === 'list' && request.title !== undefined ? cleanCell(request.title) : undefined;
      return {
        status: 'invalid_file', revision: file.revision, issues: file.issues, timezone: access.timezone,
        ...(request.action === 'list' && { calendarLookup: { ...dateWindow(request, today), title, timezone: access.timezone } }),
      };
    }
    if (request.action === 'list') {
      const title = request.title !== undefined ? cleanCell(request.title) : undefined;
      return listed(file, { ...dateWindow(request, today), title, timezone: access.timezone });
    }
    if (request.action === 'history') return historyOf(file, request, today, access.timezone);
    if (request.action !== 'set_recurring' && request.action !== 'set_override' && request.action !== 'add_event') {
      throw new ScheduleInputError('Unknown schedule action');
    }
    const evidence = evidenceFor(access, request);
    const result = request.action === 'set_recurring' ? editRecurring(path, file, access, request, today, evidence) :
      request.action === 'set_override' ? editOccurrence(path, file, access, request, today, evidence) :
        addDatedEvent(path, file, access, request, today, evidence);
    return { ...result, timezone: access.timezone, revision: result.status === 'updated' ? loadScheduleFile(path).revision : file.revision };
  } catch (error) {
    if (error instanceof ScheduleInputError || error instanceof TypeError || error instanceof RangeError ||
        (error instanceof Error && error.message.startsWith('Expected a nonempty'))) {
      return { status: 'invalid', message: error.message };
    }
    throw error;
  }
}

export { reconcileScheduleCalendar, type ScheduleCalendarEvent, type ScheduleCalendarResult } from './calendar.ts';

/** AG-2: one recurring arrangement in the agenda window, collapsed to a single line. */
export interface ScheduleRecurringView {
  id: string;
  title: string;
  day: ScheduleDay;
  time: string;
  /** Its regular (not overridden) dates inside the window, in order. */
  dates: string[];
}

/**
 * AG-2: read-only listing of the schedule file for the agenda block (docs/13 §13.5). The same parser and expansion as
 * the `schedule` tool's list action, with a bound of one year on either side for topic queries. Regular
 * occurrences of a recurring arrangement come back once per arrangement (`recurring`); dated events and overridden
 * occurrences (moved, retimed, cancelled) come back one by one (`single`). A missing, invalid or unreadable file
 * lists nothing (the tool reports those to the assistant).
 */
export function listScheduleRange(path: string, from: string, through: string, timezone: string): { recurring: ScheduleRecurringView[]; single: ScheduleEntry[] } {
  const none = { recurring: [], single: [] };
  try {
    // Schedule files support dates from 1900 onward. A derived window can begin earlier.
    const first = from < '1900-01-01' ? '1900-01-01' : from;
    if (through < first || scheduleDateDistance(first, through) > 2 * TOPIC_LOOKUP_RADIUS_DAYS) return none;
    const file = loadScheduleFile(path);
    if (file.issues.length || file.original === null) return none;
    const result = listed(file, { from: first, through, timezone }, Number.POSITIVE_INFINITY);
    if (result.status !== 'listed') return none;
    const bases = new Map(file.recurring.map(({ value }) => [value.id, value]));
    const recurring = new Map<string, ScheduleRecurringView>();
    const single: ScheduleEntry[] = [];
    for (const e of result.entries ?? []) {
      if (e.date < first || e.date > through) continue;
      const base = bases.get(e.id);
      const regular = base && e.status === 'scheduled' && e.date === e.originalDate && e.time === base.time;
      if (!base || !regular) { single.push(e); continue; }
      const view = recurring.get(e.id) ?? { id: e.id, title: base.title, day: base.day, time: base.time, dates: [] };
      view.dates.push(e.date);
      recurring.set(e.id, view);
    }
    return { recurring: [...recurring.values()], single };
  } catch {
    return none;
  }
}

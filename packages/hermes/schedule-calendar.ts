import { requireIsoDate, requireScheduleTime } from './schedule-dates.ts';
import { arrangementKey } from './schedule-file.ts';
import type { ScheduleEntry, ScheduleResult } from './schedule.ts';

export interface ScheduleCalendarEvent {
  id: string;
  title: string;
  date: string;
  time: string;
  /** Optional original occurrence date for a moved event in a recurring calendar series. */
  originalDate?: string;
  status?: 'scheduled' | 'cancelled';
  updatedAt?: number;
}

export interface ScheduleCalendarResult extends ScheduleResult {
  calendarStatus: 'available' | 'unavailable' | 'incomplete' | 'ambiguous' | 'already_current' | 'edit_ready' | 'not_found';
  calendarNotices?: string[];
  calendarEdit?: {
    eventId: string;
    idempotencyKey: string;
    originalDate: string;
    date: string;
    time: string;
    cancel: boolean;
    expectedUpdatedAt?: number;
  };
}

function currentCalendarEvent(event: ScheduleCalendarEvent): ScheduleEntry {
  if (!event.id || typeof event.title !== 'string' || !event.title.trim()) throw new Error('Invalid calendar event');
  const date = requireIsoDate(event.date);
  return {
    id: event.id, title: event.title, date, originalDate: requireIsoDate(event.originalDate ?? date),
    time: event.status === 'cancelled' ? '' : requireScheduleTime(event.time),
    status: event.status ?? 'scheduled', source: 'calendar',
  };
}

function sameEvent(a: ScheduleEntry, b: ScheduleEntry): boolean {
  return a.status === b.status && (a.status === 'cancelled' || (a.date === b.date && a.time === b.time));
}

function sameOccurrence(local: ScheduleEntry, remote: ScheduleEntry): boolean {
  return arrangementKey(local.title) === arrangementKey(remote.title) &&
    (local.originalDate === remote.originalDate || (remote.originalDate === remote.date && local.date === remote.date));
}

/**
 * Reconcile results from a complete read of the host's existing calendar tool.
 * A missing or partial calendar response leaves local entries intact and never authorizes an edit.
 */
export function reconcileScheduleCalendar(
  local: ScheduleResult,
  calendar?: { events: readonly ScheduleCalendarEvent[]; complete: boolean },
  currentRecordId?: string,
): ScheduleCalendarResult {
  if (!local.calendarLookup || !calendar) return { ...local, calendarStatus: 'unavailable' };
  if (!calendar.complete) return { ...local, calendarStatus: 'incomplete' };
  let remote: { input: ScheduleCalendarEvent; entry: ScheduleEntry }[];
  try {
    remote = calendar.events.map((input) => ({ input, entry: currentCalendarEvent(input) }));
    if (new Set(remote.map(({ entry }) => entry.id)).size !== remote.length) return { ...local, calendarStatus: 'incomplete' };
  } catch {
    return { ...local, calendarStatus: 'incomplete' };
  }
  const consumed = new Set<string>();
  const calendarNotices: string[] = [];
  const entries = (local.entries ?? []).map((entry) => {
    const found = remote.filter((candidate) => sameOccurrence(entry, candidate.entry));
    for (const { entry: matched } of found) consumed.add(matched.id);
    if (found.length > 1) calendarNotices.push(`${entry.title} has several calendar matches on ${entry.originalDate}.`);
    if (found.length !== 1) return entry;
    const { entry: match, input } = found[0]!;
    const freshConfirmation = entry.confirmed !== undefined &&
      (entry.confirmed.recordId === currentRecordId || (input.updatedAt !== undefined && entry.confirmed.at > input.updatedAt));
    if (freshConfirmation && !sameEvent(entry, match)) {
      calendarNotices.push(`${entry.title} uses the user's confirmed time. The calendar still shows the previous arrangement.`);
      return entry;
    }
    return match;
  });
  // Calendar-origin rows take precedence on ordinary reads and may exist without a local series.
  if (local.status === 'listed' || local.status === 'invalid_file') {
    const { from, through, title } = local.calendarLookup;
    for (const { entry } of remote) {
      if (!consumed.has(entry.id) && entry.date >= from && entry.date <= through &&
          (!title || arrangementKey(entry.title) === arrangementKey(title))) entries.push(entry);
    }
  }
  const output: ScheduleCalendarResult = {
    ...local, calendarStatus: 'available', entries: entries.sort((a, b) =>
      a.date.localeCompare(b.date) || a.time.localeCompare(b.time)).slice(0, 20),
    more: local.more || entries.length > 20,
    ...(calendarNotices.length > 0 && { calendarNotices }),
  };
  if (!local.calendarEffect) return output;
  const { entry, idempotencyKey } = local.calendarEffect;
  const found = remote.filter((candidate) => sameOccurrence(entry, candidate.entry));
  if (found.length !== 1) return { ...output, calendarStatus: found.length === 0 ? 'not_found' : 'ambiguous' };
  const target = found[0]!;
  if (sameEvent(entry, target.entry)) return { ...output, calendarStatus: 'already_current' };
  return {
    ...output, calendarStatus: 'edit_ready',
    calendarEdit: {
      eventId: target.entry.id, idempotencyKey, originalDate: entry.originalDate,
      date: entry.date, time: entry.time, cancel: entry.status === 'cancelled', expectedUpdatedAt: target.input.updatedAt,
    },
  };
}

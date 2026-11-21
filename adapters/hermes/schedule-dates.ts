import { localParts } from '../../packages/core/src/retrieve/time.ts';

const DAY_MS = 86_400_000;
const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'] as const;
export type ScheduleDay = (typeof WEEKDAYS)[number] | 'Daily';

export class ScheduleInputError extends Error {}

export function isoDate(year: number, month: number, day: number): string {
  if (year < 1900 || year > 9999) throw new ScheduleInputError('Date year is outside 1900–9999');
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) {
    throw new ScheduleInputError('Invalid calendar date');
  }
  return date.toISOString().slice(0, 10);
}

export function requireIsoDate(value: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(value);
  if (!match) throw new ScheduleInputError('Expected a YYYY-MM-DD date');
  return isoDate(Number(match[1]), Number(match[2]), Number(match[3]));
}

export function scheduleToday(timestamp: number, timezone: string): string {
  if (!Number.isSafeInteger(timestamp)) throw new ScheduleInputError('Expected the user record timestamp');
  const { year, month, day } = localParts(timestamp, timezone);
  return isoDate(year, month, day);
}

export function addScheduleDays(date: string, days: number): string {
  const shifted = new Date(Date.parse(requireIsoDate(date)) + days * DAY_MS);
  return isoDate(shifted.getUTCFullYear(), shifted.getUTCMonth() + 1, shifted.getUTCDate());
}

export function scheduleDateDistance(from: string, to: string): number {
  return (Date.parse(requireIsoDate(to)) - Date.parse(requireIsoDate(from))) / DAY_MS;
}

const hanWeekday = '一二三四五六日天';

function weekdayIndex(value: string): number {
  const index = hanWeekday.indexOf(value);
  return index === 7 ? 6 : index;
}

function weekdayOf(date: string): number {
  return (new Date(requireIsoDate(date)).getUTCDay() + 6) % 7;
}

export function normalizeScheduleWeek(value: string, today: string): { from: string; through: string } | undefined {
  const phrase = value.normalize('NFKC').trim().toLowerCase();
  const han = /^(上|本|这|下下|下)(?:周|星期|礼拜)$/u.exec(phrase);
  const weekOffsets: Record<string, number> = { 上: -1, 本: 0, 这: 0, 下: 1, 下下: 2, last: -1, this: 0, next: 1 };
  const offset = weekOffsets[han?.[1] ?? phrase.replace(/ week$/u, '')];
  if (typeof offset !== 'number' || (!han && !/^(?:last|this|next) week$/u.test(phrase))) return undefined;
  const from = addScheduleDays(today, 7 * offset - weekdayOf(today));
  return { from, through: addScheduleDays(from, 6) };
}

/** A relative weekday following a reschedule uses the original occurrence's Monday-based week. */
export function normalizeScheduleDestination(value: string, today: string, originalDate: string): string {
  const phrase = value.normalize('NFKC').trim();
  const han = /^(?:周|星期|礼拜)([一二三四五六日天])$/u.exec(phrase);
  if (han) return addScheduleDays(originalDate, weekdayIndex(han[1]!) - weekdayOf(originalDate));
  return normalizeScheduleDate(value, today);
}

export function normalizeScheduleDate(value: string, today: string): string {
  const phrase = value.normalize('NFKC').trim();
  if (/^\d{4}-\d{2}-\d{2}$/u.test(phrase)) return requireIsoDate(phrase);
  const written = /^(?:(\d{4})年\s*)?(\d{1,2})月\s*(\d{1,2})[日号]$/u.exec(phrase);
  if (written) return isoDate(Number(written[1] ?? today.slice(0, 4)), Number(written[2]), Number(written[3]));
  const relativeDays: Readonly<Record<string, number>> = {
    今天: 0, 明天: 1, 后天: 2, 大后天: 3, 昨天: -1, 前天: -2, today: 0, tomorrow: 1, yesterday: -1,
  };
  const offset = relativeDays[phrase.toLowerCase()];
  if (typeof offset === 'number') return addScheduleDays(today, offset);
  const weekly = /^(上|本|这|下下|下)(?:周|星期|礼拜)([一二三四五六日天])$/u.exec(phrase);
  if (weekly) {
    const weeks: Record<string, number> = { 上: -1, 本: 0, 这: 0, 下: 1, 下下: 2 };
    return addScheduleDays(today, 7 * weeks[weekly[1]!]! + weekdayIndex(weekly[2]!) - weekdayOf(today));
  }
  const english = /^(last|this|next) (monday|tuesday|wednesday|thursday|friday|saturday|sunday)$/iu.exec(phrase);
  if (english) {
    const week = ['last', 'this', 'next'].indexOf(english[1]!.toLowerCase()) - 1;
    const day = WEEKDAYS.findIndex((key) => english[2]!.toLowerCase().startsWith(key.toLowerCase()));
    return addScheduleDays(today, week * 7 + day - weekdayOf(today));
  }
  throw new ScheduleInputError('Specify a full date or an unambiguous relative date such as 下周五');
}

export function normalizeScheduleDay(value: string, explicitRecurrence = false): ScheduleDay {
  const phrase = value.normalize('NFKC').trim();
  if (/^(?:每天|每日|every day)$/iu.test(phrase)) return 'Daily';
  const weekly = /^(?:固定(?:在)?)?每(?:个)?(?:周|星期|礼拜)([一二三四五六日天])$/u;
  const fixed = /^(?:固定(?:在)?)?(?:周|星期|礼拜)([一二三四五六日天])$/u;
  const han = weekly.exec(phrase) ?? (explicitRecurrence ? fixed.exec(phrase) : null);
  if (han) return WEEKDAYS[weekdayIndex(han[1]!)]!;
  const english = /^every (monday|tuesday|wednesday|thursday|friday|saturday|sunday)$/iu.exec(phrase);
  const day = english && WEEKDAYS.find((key) => english[1]!.toLowerCase().startsWith(key.toLowerCase()));
  if (day) return day;
  throw new ScheduleInputError('Supply a recurring phrase such as 每周五 or 每天');
}

export function requireScheduleDay(value: string): ScheduleDay {
  if (value === 'Daily' || (WEEKDAYS as readonly string[]).includes(value)) return value as ScheduleDay;
  throw new ScheduleInputError('Expected Mon, Tue, Wed, Thu, Fri, Sat, Sun or Daily');
}

export function occursOn(day: ScheduleDay, date: string): boolean {
  return day === 'Daily' || day === WEEKDAYS[weekdayOf(date)];
}

function chineseNumber(value: string): number {
  if (/^\d+$/u.test(value)) return Number(value);
  const digits = '零一二三四五六七八九';
  const normalized = value.replace('两', '二');
  if (normalized.length === 1 && normalized !== '十') return digits.indexOf(normalized);
  const match = /^([一二三四五])?十([一二三四五六七八九])?$/u.exec(normalized);
  if (!match) return NaN;
  return 10 * (match[1] ? digits.indexOf(match[1]) : 1) + (match[2] ? digits.indexOf(match[2]) : 0);
}

function clock(hour: number, minute: number): string {
  if (!Number.isInteger(hour) || hour < 0 || hour > 23 || !Number.isInteger(minute) || minute < 0 || minute > 59) {
    throw new ScheduleInputError('Invalid clock time');
  }
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
}

export function requireScheduleTime(value: string): string {
  if (!/^\d{2}:\d{2}$/u.test(value)) throw new ScheduleInputError('Expected a 24-hour HH:MM time');
  return clock(Number(value.slice(0, 2)), Number(value.slice(3)));
}

export function normalizeScheduleTime(value: string): string {
  const phrase = value.normalize('NFKC').trim();
  const colon = /^(\d{1,2}):(\d{2})$/u.exec(phrase);
  if (colon) return clock(Number(colon[1]), Number(colon[2]));
  const han = /^(凌晨|早上|上午|中午|下午|傍晚|晚上)?\s*([零一二两三四五六七八九十\d]{1,3})点(?:钟)?(半|[一三]刻|[零一二三四五六七八九十\d]{1,3}分)?$/u.exec(phrase);
  if (!han) throw new ScheduleInputError('Specify a 24-hour time or a period, such as 晚上七点');
  const [, period, writtenHour, writtenMinute] = han;
  let hour = chineseNumber(writtenHour!);
  if (period && (hour < 1 || hour > 12)) throw new ScheduleInputError('Invalid hour for that period');
  if (!period && hour > 0 && hour < 13) throw new ScheduleInputError('Specify morning or evening, or use HH:MM');
  if (period === '晚上' && hour === 12) throw new ScheduleInputError('Specify the calendar date and 00:00 for midnight');
  if (period && ['下午', '傍晚', '晚上'].includes(period)) hour = hour % 12 + 12;
  if (period && ['凌晨', '早上', '上午'].includes(period)) hour %= 12;
  if (period === '中午' && (hour < 11 || hour > 12)) throw new ScheduleInputError('Specify an unambiguous time for noon');
  const minute = writtenMinute === '半' ? 30 : writtenMinute === '一刻' ? 15 : writtenMinute === '三刻' ? 45 :
    writtenMinute ? chineseNumber(writtenMinute.slice(0, -1)) : 0;
  return clock(hour, minute);
}

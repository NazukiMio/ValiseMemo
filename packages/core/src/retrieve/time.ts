export interface LocalParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  weekday: string;
}

const DAY_MS = 86_400_000;

/** Use UTC day numbers to do arithmetic on calendar dates, independently of local DST. */
export const calendarDay = (year: number, month: number, day: number): number => Date.UTC(year, month - 1, day) / DAY_MS;
export const isoOf = (day: number): string => new Date(day * DAY_MS).toISOString().slice(0, 10);
export const dayOf = (iso: string): number => Date.parse(`${iso}T00:00:00Z`) / DAY_MS;
export const daysInMonth = (year: number, month: number): number => new Date(Date.UTC(year, month, 0)).getUTCDate();
export const mondayIndex = (day: number): number => ((day + 3) % 7 + 7) % 7;

export function calendarParts(day: number): { year: number; month: number; day: number } {
  const date = new Date(day * DAY_MS);
  return { year: date.getUTCFullYear(), month: date.getUTCMonth() + 1, day: date.getUTCDate() };
}

const fmtCache = new Map<string, Intl.DateTimeFormat>();

function formatter(tz: string): Intl.DateTimeFormat {
  let f = fmtCache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      weekday: 'short',
    });
    fmtCache.set(tz, f);
  }
  return f;
}

/** Wall-clock parts of a Unix-seconds timestamp in a time zone. */
export function localParts(ts: number, tz: string): LocalParts {
  const parts = formatter(tz).formatToParts(new Date(ts * 1000));
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '';
  return {
    year: Number(get('year')),
    month: Number(get('month')),
    day: Number(get('day')),
    hour: Number(get('hour')),
    minute: Number(get('minute')),
    weekday: get('weekday'),
  };
}

/**
 * The program day of `ts` (days since 1970-01-01): the local calendar date on the time zone's own wall
 * clock, where hours before `boundaryHour` still belong to the previous date. Uses the local hour, not a
 * fixed `ts - boundaryHour * 3600`, so DST changes do not move the boundary (M-final F11).
 */
export function localDayNumber(ts: number, tz: string, boundaryHour: number): number {
  const p = localParts(ts, tz);
  const day = calendarDay(p.year, p.month, p.day);
  return p.hour < boundaryHour ? day - 1 : day;
}

const two = (n: number) => String(n).padStart(2, '0');

/** `2026-11-17 21:30 Mon Europe/Madrid` (05 §5.2). */
export function formatNow(ts: number, tz: string): string {
  const p = localParts(ts, tz);
  return `${p.year}-${two(p.month)}-${two(p.day)} ${two(p.hour)}:${two(p.minute)} ${p.weekday} ${tz}`;
}

/** `MM-DD`, or `YYYY-MM-DD` when the date is not in the same year as `nowTs`. */
export function formatDate(ts: number, nowTs: number, tz: string): string {
  const p = localParts(ts, tz);
  const cur = localParts(nowTs, tz);
  const md = `${two(p.month)}-${two(p.day)}`;
  return p.year === cur.year ? md : `${p.year}-${md}`;
}

/** `YYYY-MM-DD` in `tz`. */
export function formatIsoDate(ts: number, tz: string): string {
  const p = localParts(ts, tz);
  return `${p.year}-${two(p.month)}-${two(p.day)}`;
}

/** `YYYY-MM-DD Mon` in `tz`. */
export function formatDateWithWeekday(ts: number, tz: string): string {
  const p = localParts(ts, tz);
  return `${p.year}-${two(p.month)}-${two(p.day)} ${p.weekday}`;
}

/** Parse strict `YYYY-MM-DD` into local noon (`12:00`) Unix seconds in `tz`, or `null` if invalid. */
export function parseLocalDateToNoonTs(ymd: string, tz: string): number | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 1900 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) return null;
  const check = new Date(Date.UTC(year, month - 1, day));
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) return null;
  const targetUtcNoon = Date.UTC(year, month - 1, day, 12, 0, 0) / 1000;
  let ts = targetUtcNoon;
  for (let i = 0; i < 2; i++) {
    const p = localParts(ts, tz);
    const seenAsUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, 0) / 1000;
    const diff = targetUtcNoon - seenAsUtc;
    if (diff === 0) break;
    ts += diff;
  }
  const final = localParts(ts, tz);
  if (final.year !== year || final.month !== month || final.day !== day) return null;
  return ts;
}

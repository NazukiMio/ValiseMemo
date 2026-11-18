export interface LocalParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  weekday: string;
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

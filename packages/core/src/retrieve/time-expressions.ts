import type { OccursPrecision } from '../store/items.ts';
import { CHINESE_HOLIDAY_COLUMNS, CHINESE_HOLIDAY_DATES, LUNAR_EDGE_DATES } from './chinese-holidays.ts';
import { calendarDay, calendarParts, dayOf, daysInMonth, isoOf, localParts, mondayIndex } from './time.ts';

export interface TimeContext {
  ts: number;
  timezone: string;
  direction?: 'past' | 'future';
  schedule?: boolean;
}

export interface ResolvedTime {
  from: string;
  to: string;
  precision: OccursPrecision;
  /** Half-open offsets into the NFKC-normalized text. */
  span: [number, number];
}

type Unit = 'day' | 'week' | 'weekend' | 'month' | 'season' | 'year';
type Window = { first: number; last: number; precision: OccursPrecision; anchor?: 'start' | 'end'; endBoundary?: boolean };
type DateFields = { year?: number; month?: number; day?: number };
type Anchor = { year: number; month: number; day: number; today: number; context: TimeContext };
type Atom = { start: number; end: number; window: Window | null; fields?: DateFields; reduced?: boolean; misplaced?: boolean; invalidYear?: boolean; unresolved?: boolean; needsSubdivision?: boolean; meal?: boolean };
type Groups = Record<string, string | undefined>;
type Production = { pattern: RegExp; read: (g: Groups, a: Anchor) => Omit<Atom, 'start' | 'end'>; positioned?: boolean };

const EN_WEEKDAYS = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'];
const EN_MONTHS = ['jan(?:uary)?', 'feb(?:ruary)?', 'mar(?:ch)?', 'apr(?:il)?', 'may', 'jun(?:e)?',
  'jul(?:y)?', 'aug(?:ust)?', 'sep(?:t(?:ember)?)?', 'oct(?:ober)?', 'nov(?:ember)?', 'dec(?:ember)?'];
const ZH_DIGITS: Record<string, number> = { 零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
const EN_COUNTS = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve',
  'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen', 'twenty'];
const EN_ORDINALS = ['first', 'second', 'third', 'fourth', 'fifth', 'sixth', 'seventh', 'eighth', 'ninth', 'tenth',
  'eleventh', 'twelfth', 'thirteenth', 'fourteenth', 'fifteenth', 'sixteenth', 'seventeenth', 'eighteenth', 'nineteenth', 'twentieth'];
const EN_TENS: Record<string, number> = { twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90 };
const VAGUE_COUNTS: Record<string, number> = { 几: 3, 半: 0.5, 'a few': 3, few: 3, several: 3, 'a couple of': 2, a: 1, an: 1, half: 0.5 };
const ZH_DAYS: Record<string, number> = {
  前天: -2, 昨天: -1, 昨日: -1, 昨早: -1, 昨晚: -1, 今天: 0, 今日: 0, 今早: 0, 今晚: 0,
  明天: 1, 明日: 1, 明早: 1, 明晚: 1, 后天: 2,
};
const EN_DAYS: Record<string, number> = { yesterday: -1, today: 0, tomorrow: 1, tonight: 0 };
const SHIFTS: Record<string, number> = {
  上: -1, 下: 1, 这: 0, 本: 0, 前年: -2, 去年: -1, 今年: 0, 明年: 1, 来年: 1, 后年: 2, last: -1, this: 0, next: 1,
};
const ZH_UNITS: Record<string, Unit> = { 天: 'day', 日: 'day', 周: 'week', 星期: 'week', 礼拜: 'week', 周末: 'weekend', 月: 'month', 季: 'season', 季度: 'season', 年: 'year' };
const SEASONS: Record<string, [number, number]> = {
  spring: [3, 5], summer: [6, 8], fall: [9, 11], autumn: [9, 11], winter: [12, 14],
  春天: [3, 5], 春季: [3, 5], 夏天: [6, 8], 夏季: [6, 8], 暑假: [7, 8], 秋天: [9, 11], 秋季: [9, 11], 冬天: [12, 14], 冬季: [12, 14], 寒假: [1, 2],
};
// Fixed-date holidays and the US Thanksgiving weekday rule.
const HOLIDAYS: Record<string, [number, number, number] | 'thanksgiving'> = {
  元旦: [1, 1, 1], 'new year': [1, 1, 1], 'new years': [1, 1, 1], 'new years day': [1, 1, 1],
  情人节: [2, 14, 14], valentines: [2, 14, 14], 'valentines day': [2, 14, 14],
  劳动节: [5, 1, 1], 五一: [5, 1, 1], 国庆: [10, 1, 7], 国庆节: [10, 1, 7],
  'fourth of july': [7, 4, 4], '4th of july': [7, 4, 4],
  万圣节: [10, 31, 31], halloween: [10, 31, 31], 平安夜: [12, 24, 24], 'christmas eve': [12, 24, 24],
  圣诞: [12, 25, 25], 圣诞节: [12, 25, 25], christmas: [12, 25, 25], xmas: [12, 25, 25],
  跨年: [12, 31, 31], 'new years eve': [12, 31, 31], thanksgiving: 'thanksgiving',
};

const alt = (words: readonly string[]) => `(?:${[...words].sort((a, b) => b.length - a.length).join('|')})`;
const keys = (table: Record<string, unknown>) => alt(Object.keys(table));
const ZH_NUMBER = `(?:\\d+|[${Object.keys(ZH_DIGITS).join('')}十]+)`;
const ZH_COUNT = `(?:${ZH_NUMBER}|半|几)`;
const EN_COMPOUND_COUNT = `${keys(EN_TENS)}(?:[- ]${alt(EN_COUNTS.slice(1, 10))})?`;
const EN_COMPOUND_ORDINAL = `${keys(EN_TENS)}[- ]${alt(EN_ORDINALS.slice(0, 9))}`;
const EN_COUNT = `(?:(?:\\d{1,3}(?:,\\d{3})+|\\d+)(?:\\.\\d+)?|${EN_COMPOUND_COUNT}|${alt(EN_COUNTS)}|half\\s+an?|${alt(Object.keys(VAGUE_COUNTS).filter((word) => /^[a-z]/.test(word)))})`;
const EN_ORDINAL = `(?:\\d{1,2}(?:st|nd|rd|th)|${EN_COMPOUND_ORDINAL}|${alt(EN_ORDINALS)})`;
const EN_DATE_DAY = `(?:${EN_ORDINAL}|\\d{1,2})`;
const MONTH = alt(EN_MONTHS);
const WEEK = '(?:周|星期|礼拜)';
const ZH_WEEKDAY = '[一二三四五六日天1-7]';
const ZH_YEAR = '(?:前年|去年|今年|明年|来年|后年)';
const ZH_PERIOD = '[上下这本]';
const EN_SHIFT = '(?:last|this|next)';
const COMING = '(?:this\\s+)?coming';
const ZH_DAYPART = '(?:凌晨|早晨|早上|上午|中午|下午|傍晚|晚上|夜里|白天)';
const EN_DAYPART = /^(?:\s+)(?:morning|afternoon|evening|night)\b/iu;
const ZH_AFTER_DAY = new RegExp(`^${ZH_DAYPART}`, 'u');
const EN_UNIT = '(?:day|weekend|week|month|season|year)';
const ZH_UNIT = keys(ZH_UNITS);
const EN_HOLIDAY = "(?:new\\s+year(?:['’]?s(?:\\s+(?:day|eve))?)?|valentine['’]?s(?:\\s+day)?|christmas(?:\\s+eve)?|xmas|halloween|thanksgiving|(?:the\\s+)?(?:fourth|4th)\\s+of\\s+july)";
const ZH_HOLIDAY = alt([...Object.keys(CHINESE_HOLIDAY_COLUMNS), ...Object.keys(HOLIDAYS).filter((word) => /\p{Script=Han}/u.test(word))]);
const EN_SEASON = alt(Object.keys(SEASONS).filter((word) => /^[a-z]/.test(word)));
const ZH_SEASON = alt(Object.keys(SEASONS).filter((word) => /\p{Script=Han}/u.test(word)));
const ZH_DEICTIC = '(?:这|那)(?:个?时候|个?时侯|会儿)';

function count(raw: string): number {
  const word = raw.toLowerCase().replace(/\s+/gu, ' ');
  if (/^\d/u.test(word)) return Number.parseFloat(word.replaceAll(',', ''));
  if (Object.hasOwn(VAGUE_COUNTS, word)) return VAGUE_COUNTS[word]!;
  if (/^half an?$/u.test(word)) return 0.5;
  const [base, remainder] = word.split(/[- ]/u);
  if (base && Object.hasOwn(EN_TENS, base)) return EN_TENS[base]! + (remainder ? count(remainder) : 0);
  const cardinal = EN_COUNTS.indexOf(word);
  if (cardinal >= 0) return cardinal;
  const ordinal = EN_ORDINALS.indexOf(word);
  if (ordinal >= 0) return ordinal + 1;
  const tens = /^(.?)十(.?)$/u.exec(word);
  if (tens) return (tens[1] ? ZH_DIGITS[tens[1]]! : 1) * 10 + (tens[2] ? ZH_DIGITS[tens[2]]! : 0);
  return Number([...word].map((digit) => ZH_DIGITS[digit] ?? 'NaN').join(''));
}

const window = (first: number, last = first, precision: OccursPrecision = 'day'): Window => ({ first, last, precision });
const MAX_SCAN_DAYS = 366;

function scanWindow(w: Window): Window {
  const excess = w.last - w.first + 1 - MAX_SCAN_DAYS;
  if (excess <= 0) return w;
  // Rolling periods keep their edge at today. Explicit ranges keep the middle of the interval.
  const first = w.first + (w.anchor === 'start' ? 0 : w.anchor === 'end' ? excess : Math.floor(excess / 2));
  return { ...w, first, last: first + MAX_SCAN_DAYS - 1 };
}

function unsupportedYear(raw: string | undefined): boolean {
  if (!raw) return false;
  const year = count(raw);
  return !(year >= 1900 && year <= 2100);
}

function calendar(fields: DateFields, a: Anchor): Window | null {
  const { year = a.year, month = fields.day === undefined ? 1 : a.month, day } = fields;
  if (!(year >= 100 && year <= 9999 && month >= 1 && month <= 12)) return null;
  if (day !== undefined) return day >= 1 && day <= daysInMonth(year, month) ? window(calendarDay(year, month, day)) : null;
  if (fields.month === undefined) return window(calendarDay(year, 1, 1), calendarDay(year, 12, 31), 'year');
  return window(calendarDay(year, month, 1), calendarDay(year, month + 1, 0), 'month');
}

/** Choices must be in chronological order. A range that includes today qualifies either way. */
function directionalWindow(at: (shift: number) => Window | null, a: Anchor): Window | null {
  if (!a.context.direction) return at(0);
  const choices = [-1, 0, 1].map(at);
  return (a.context.direction === 'future' ? choices.find((w) => w && w.last >= a.today)
    : choices.findLast((w) => w && w.first <= a.today)) ?? null;
}

function date(g: Groups, a: Anchor): { window: Window | null; fields: DateFields } {
  const month = g.month && (/^[a-z]/iu.test(g.month)
    ? EN_MONTHS.findIndex((entry) => entry.slice(0, 3) === g.month!.slice(0, 3).toLowerCase()) + 1
    : count(g.month));
  const fields: DateFields = {
    year: g.year ? count(g.year) : g.shift ? a.year + SHIFTS[g.shift.toLowerCase()]! : undefined,
    month: month || (g.month ? 0 : undefined),
    day: g.day ? count(g.day) : undefined,
  };
  if (fields.year !== undefined || !a.context.direction) return { fields, window: calendar(fields, a) };
  return { fields, window: directionalWindow((shift) => {
    if (fields.month !== undefined) return calendar({ ...fields, year: a.year + shift }, a);
    const { year, month } = calendarParts(calendarDay(a.year, a.month + shift, 1));
    return calendar({ ...fields, year, month }, a);
  }, a) };
}

function weekday(g: Groups, a: Anchor): Window {
  const token = g.weekday!.toLowerCase();
  const day = /^[1-7]$/.test(token) ? Number(token) - 1
    : EN_WEEKDAYS.includes(token) ? EN_WEEKDAYS.indexOf(token) : Math.min('一二三四五六日天'.indexOf(token), 6);
  const localWeekday = mondayIndex(a.today);
  if (g.afterNext) return window(a.today - localWeekday + day + 14);
  if (g.shift) {
    const shift = g.shift.toLowerCase();
    if (shift.endsWith('coming')) return window(a.today + ((day - localWeekday + 7) % 7 || 7));
    return window(a.today - localWeekday + day + 7 * SHIFTS[shift]!);
  }
  const previous = a.today - (localWeekday - day + 7) % 7;
  if (a.context.direction === 'past') return window(previous);
  if (a.context.direction === 'future') return window(a.today + (day - localWeekday + 7) % 7);
  return window(previous, previous + 7, 'approx');
}

function period(unit: Unit, shift: number, a: Anchor): Window {
  const monday = a.today - mondayIndex(a.today) + 7 * shift;
  if (unit === 'week') return window(monday, monday + 6, unit);
  if (unit === 'weekend') return window(monday + 5, monday + 6, unit);
  if (unit === 'month') return window(calendarDay(a.year, a.month + shift, 1), calendarDay(a.year, a.month + shift + 1, 0), unit);
  if (unit === 'year') return window(calendarDay(a.year + shift, 1, 1), calendarDay(a.year + shift, 12, 31), unit);
  if (unit === 'season') {
    // Meteorological seasons begin in March, June, September and December.
    const first = Math.floor((a.month - 3) / 3) * 3 + 3 + 3 * shift;
    return window(calendarDay(a.year, first, 1), calendarDay(a.year, first + 3, 0), unit);
  }
  return window(a.today + shift);
}

function season(g: Groups, a: Anchor): Window | null {
  const [first, last] = SEASONS[g.season!.toLowerCase()]!;
  const shift = g.shift ? SHIFTS[g.shift.toLowerCase()]! : 0;
  const winterYear = first === 12 && a.month <= 2 && !g.shift?.endsWith('年') ? a.year - 1 : a.year;
  const year = g.year ? count(g.year) : winterYear + shift;
  const at = (offset: number) => window(calendarDay(year + offset, first, 1), calendarDay(year + offset, last + 1, 0), 'season');
  return g.shift || g.year ? at(0) : directionalWindow(at, a);
}

function holiday(g: Groups, a: Anchor): Window | null {
  const name = g.holiday!.toLowerCase().replace(/['’]/gu, '').replace(/\s+/gu, ' ').replace(/^the /u, '');
  const column = CHINESE_HOLIDAY_COLUMNS[name as keyof typeof CHINESE_HOLIDAY_COLUMNS];
  const value = HOLIDAYS[name];
  const at = (year: number): Window | null => {
    if (column !== undefined) {
      const date = CHINESE_HOLIDAY_DATES[year]?.[column];
      return date ? window(dayOf(year + '-' + date)) : null;
    }
    if (value === 'thanksgiving') {
      const first = calendarDay(year, 11, 1);
      return window(first + (3 - mondayIndex(first) + 7) % 7 + 21);
    }
    const [month, first, last] = value!;
    return window(calendarDay(year, month, first), calendarDay(year, month, last), first === last ? 'day' : 'approx');
  };
  if (g.year) return at(count(g.year));
  if (g.shift && !g.shift.toLowerCase().endsWith('coming')) return at(a.year + SHIFTS[g.shift.toLowerCase()]!);
  if (column === CHINESE_HOLIDAY_COLUMNS.清明 && !CHINESE_HOLIDAY_DATES[a.year]) return null;
  const years = [a.year - 1, a.year, a.year + 1];
  const choices = years.map(at).filter((w): w is Window => w !== null);
  if (g.shift) return choices.find((w) => w.first > a.today) ?? null;
  if (a.context.direction) {
    const selected = directionalWindow((offset) => {
      const year = a.year + offset;
      const edge = column !== undefined && LUNAR_EDGE_DATES[year]?.[column];
      return edge ? window(dayOf(year + '-' + edge)) : at(year);
    }, a);
    return selected && choices.some((w) => w.first === selected.first && w.last === selected.last) ? selected : null;
  }
  const distance = (w: Window) => Math.max(w.first - a.today, a.today - w.last, 0);
  const closest = choices.sort((x, y) => distance(x) - distance(y))[0];
  if (!closest || column === undefined) return closest ?? null;
  for (const year of years) {
    const edge = LUNAR_EDGE_DATES[year]?.[column];
    if (edge && Math.abs(dayOf(year + '-' + edge) - a.today) < distance(closest)) return null;
  }
  return closest;
}

function offset(g: Groups, a: Anchor): Window | null {
  const unitText = g.unit!.toLowerCase();
  const fortnight = /^fortnight/u.test(unitText);
  const quantity = count(g.count!) * (fortnight ? 14 : 1);
  const unit = fortnight ? 'day' : ZH_UNITS[unitText] ?? unitText.replace(/s$/u, '') as Unit;
  // Bound arithmetic to supported four-digit calendar dates before producing ISO strings.
  if (!Number.isFinite(quantity) || quantity > 9999) return null;
  const sign = g.future || /后/u.test(g.side ?? '') ? 1 : -1;
  if (unit === 'day') {
    const day = a.today + sign * quantity;
    return window(Math.floor(day), Math.ceil(day), Number.isInteger(day) && !/几|few|several|couple/u.test(g.count!.toLowerCase()) ? 'day' : 'approx');
  }
  const weeks = unit === 'week' || unit === 'weekend';
  const months = unit === 'year' ? 12 : unit === 'season' ? 3 : 1;
  const center = weeks ? a.today + sign * quantity * 7 : shiftMonths(a, sign * quantity * months);
  const halfUnit = weeks ? 3 : unit === 'year' ? 182 : unit === 'season' ? 45 : 15;
  return window(Math.floor(center - halfUnit), Math.ceil(center + halfUnit), 'approx');
}

function shiftMonths(a: Anchor, amount: number): number {
  const shifted = calendarParts(calendarDay(a.year, a.month + Math.trunc(amount), 1));
  const days = daysInMonth(shifted.year, shifted.month);
  return calendarDay(shifted.year, shifted.month, Math.min(a.day, days)) + (amount % 1) * days;
}

function recent(text: string, a: Anchor): Window {
  const days = /^(?:这几天|这两天)$/u.test(text) ? 7 : 30;
  return window(a.context.direction === 'future' ? a.today : a.today - days,
    a.context.direction === 'future' || (a.context.schedule && a.context.direction !== 'past') ? a.today + days : a.today, 'approx');
}

function durationWindow(g: Groups, a: Anchor): Window | null {
  const unitText = g.unit!.toLowerCase();
  const unit = ZH_UNITS[unitText] ?? unitText.replace(/s$/u, '');
  const quantity = g.count ? count(g.count) : 3;
  if (!Number.isFinite(quantity) || quantity <= 0 || quantity > 9999) return null;
  const future = !!g.future;
  const signed = future ? quantity : -quantity;
  const months = unit === 'month' ? 1 : unit === 'season' ? 3 : unit === 'year' ? 12 : 0;
  const days = unit === 'fortnight' ? 14 : unit === 'week' || unit === 'weekend' ? 7 : 1;
  const endpoint = months ? shiftMonths(a, signed * months) : a.today + signed * days;
  // Count today as part of the rolling span in either direction.
  return future ? { ...window(a.today, Math.max(a.today, Math.ceil(endpoint) - 1), 'approx'), anchor: 'start' }
    : { ...window(Math.min(a.today, Math.floor(endpoint) + 1), a.today, 'approx'), anchor: 'end' };
}

// Calendar productions combine the token classes above. English and numeric forms have lexical boundaries.
// A longer syntactic atom claims its span even when its date or position is invalid.
const production = (source: string, read: Production['read'], positioned = false): Production =>
  ({ pattern: new RegExp(source, 'giu'), read, positioned });
const ranged = (resolve: (g: Groups, a: Anchor) => Window | null): Production['read'] => (g, a) => {
  const value = resolve(g, a);
  return { window: value, unresolved: value === null };
};
const zhCalendarYear = `(?:(?<year>${ZH_NUMBER})年|(?<shift>${ZH_YEAR}))`;
const enCalendarYear = '(?:,?\\s+(?<year>\\d{4}))?';
const EN_SPAN_UNIT = '(?:days?|weeks?|months?|seasons?|years?|fortnights?)';

const PRODUCTIONS: readonly Production[] = [
  production(String.raw`(?<![\p{L}\p{N}])(?<year>\d{4})(?<sep>[-/.])(?<month>\d{1,2})\k<sep>(?<day>\d{1,2})(?![\p{L}\p{N}])`, date),
  production(`(?<![\\d年])${zhCalendarYear}?(?<month>${ZH_NUMBER})月(?<day>${ZH_NUMBER})[日号]?`, date, true),
  production(`(?<![\\d年])${zhCalendarYear}?(?<month>${ZH_NUMBER})月(?:份)?`, date, true),
  production(`(?<![\\d月])(?<day>${ZH_NUMBER})[日号]`, date, true),
  production(`\\b(?:(?<shift>${EN_SHIFT}|${COMING})\\s+)?(?<holiday>${EN_HOLIDAY})${enCalendarYear}\\b`, ranged(holiday), true),
  production(`\\b(?<month>${MONTH})\\.?\\s+(?<day>${EN_DATE_DAY})(?!\\d)${enCalendarYear}\\b`, date, true),
  production(`\\b(?<day>${EN_DATE_DAY})\\s+(?:of\\s+)?(?<month>${MONTH})${enCalendarYear}\\b`, date, true),
  production(`\\bthe\\s+(?<day>${EN_ORDINAL})(?!\\w)`, date, true),
  production(`\\b(?:(?<shift>${EN_SHIFT})\\s+)?(?<month>${MONTH})${enCalendarYear}\\b`, date, true),
  production(`${zhCalendarYear}(?!\\d)`, date, true),
  production(String.raw`(?<=\b(?:in|since|during|by|before|after|from|to)\s)\b(?<year>\d{4})\b`, date, true),
  production(`(?:(?<shift>${ZH_PERIOD})个?)?${WEEK}(?<weekday>${ZH_WEEKDAY})`, ranged(weekday), true),
  production(`\\b(?:(?<shift>${EN_SHIFT}|${COMING})\\s+)?(?<weekday>${alt(EN_WEEKDAYS)})(?<afterNext>\\s+after\\s+next)?\\b`, ranged(weekday), true),
  production(String.raw`\b(?:the\s+)?(?<unit>day|weekend|week|month|year)\s+after\s+next\b`,
    ranged((g, a) => period(g.unit!.toLowerCase() as Unit, 2, a)), true),
  production(`(?<shift>${ZH_PERIOD})(?:个)?(?<unit>${ZH_UNIT})|(?<bare>周末)`,
    ranged((g, a) => g.bare ? directionalWindow((shift) => period('weekend', shift, a), a)
      : period(ZH_UNITS[g.unit!]!, SHIFTS[g.shift!]!, a)), true),
  production(`\\b(?:(?<shift>${EN_SHIFT}|${COMING})\\s+(?<unit>${EN_UNIT})|(?:my|our|your|his|her|their)\\s+(?<owned>week|weekend)|(?<bare>weekend))\\b`,
    ranged((g, a) => g.bare ? directionalWindow((shift) => period('weekend', shift, a), a) : period((g.unit ?? g.owned)!.toLowerCase() as Unit,
      g.shift ? SHIFTS[g.shift.toLowerCase()] ?? 1 : 0, a)), true),
  production(`${zhCalendarYear}${ZH_DEICTIC}`, ranged((g, a) => {
    const shift = g.year ? count(g.year) - a.year : SHIFTS[g.shift!]!;
    return { ...period('month', 12 * shift, a), precision: 'approx' };
  }), true),
  production(`(?:${zhCalendarYear}的?)?(?<season>${ZH_SEASON})(?:${ZH_DEICTIC})?`, ranged(season), true),
  production(`\\b(?:(?<shift>${EN_SHIFT})\\s+)?(?<season>${EN_SEASON})${enCalendarYear}\\b`, ranged(season), true),
  production(`(?:${zhCalendarYear}的?|(?<zhShift>${ZH_PERIOD}))?(?<holiday>${ZH_HOLIDAY})`,
    ranged((g, a) => holiday({ ...g, shift: g.shift ?? g.zhShift }, a)), true),
  production(String.raw`\bthis\s+(?:morning|afternoon|evening)\b`, ranged((_, a) => window(a.today)), true),
  production(`(?<relative>${keys(ZH_DAYS)})`, ranged((g, a) => window(a.today + ZH_DAYS[g.relative!]!)), true),
  production(`\\b(?:(?<relative>${keys(EN_DAYS)})|(?<lastNight>last\\s+night)|(?<afterTomorrow>the\\s+day\\s+after\\s+tomorrow)|(?<beforeYesterday>the\\s+day\\s+before\\s+yesterday))\\b`,
    ranged((g, a) => window(a.today + (g.relative ? EN_DAYS[g.relative.toLowerCase()]! : g.lastNight ? -1 : g.afterTomorrow ? 2 : -2))), true),
  production(`(?<count>${ZH_COUNT})个?(?<unit>${ZH_UNIT})(?<side>以?[前后])`, ranged(offset)),
  production(`(?<side>前)(?<count>${ZH_COUNT})个?(?<unit>${ZH_UNIT})`, ranged(offset)),
  production(`(?<future>过)(?<count>${ZH_COUNT})个?(?<unit>${ZH_UNIT})`, ranged(offset), true),
  production(`(?:(?<future>未来|接下来|往后)|最近|过去|近)(?:的)?(?<count>${ZH_COUNT})个?(?<unit>${ZH_UNIT})`, ranged(durationWindow), true),
  production(`\\b(?:the\\s+)?(?:(?<future>coming|next)\\s+|(?:past|last)\\s+)(?:(?<count>${EN_COUNT})\\s+(?<unit>${EN_SPAN_UNIT})|(?<unitPlural>days|weeks|months|seasons|years)|(?<unitFortnight>fortnight))\\b`,
    ranged((g, a) => durationWindow({ ...g, unit: g.unit ?? g.unitPlural ?? g.unitFortnight, count: g.unitFortnight ? 'one' : g.count }, a)), true),
  production(String.raw`\b(?:the|this)\s+fortnight\b`, ranged((_, a) => window(a.today, a.today + 13, 'approx')), true),
  production(`\\b(?:(?<future>in)\\s+)?(?<count>${EN_COUNT})\\s+(?<unit>${EN_UNIT}s?|fortnights?)(?:\\s+(?<side>ago|back)\\b|\\b)`,
    (g, a) => {
      if (!g.future && !g.side) return { window: null };
      const value = offset(g, a);
      return { window: value, unresolved: value === null };
    }),
  production(String.raw`\b(?:before|after)\s+(?:breakfast|lunch|dinner|supper)\b`,
    (_, a) => ({ window: window(a.today), meal: true }), true),
  production(String.raw`(?:等一?|待一?|一)会儿`, ranged((_, a) => window(a.today, a.today, 'approx'))),
  production(String.raw`\b(?:at\s+)?(?:the\s+)?(?<unit>month|year)[\s-]+end\b`,
    ranged((g, a) => ({ ...subdivision(period(g.unit!.toLowerCase() as Unit, 0, a), 2), endBoundary: true })), true),
  // A subdivision can supply the frame for an otherwise unmodified period ("end of the year", "月底").
  production(`\\b(?<unit>week|month|season|year)\\b`, (g, a) => ({ window: period(g.unit!.toLowerCase() as Unit, 0, a), needsSubdivision: true }), true),
  production(String.raw`(?<unit>[年月])(?=[初中末底])`,
    (g, a) => ({ window: period(ZH_UNITS[g.unit!]!, 0, a), needsSubdivision: true }), true),
  production(String.raw`(?<recent>最近|近来|这阵子|这段时间|这几天|这两天|\b(?:recently|lately|these\s+days)\b)`,
    ranged((g, a) => recent(g.recent!, a))),
];

// A date adjunct can end before a subject, a predicate, a clause boundary or another time adjunct.
// An adjacent noun or possessive marks attribution. Temporal genitives can head a schedule request.
const EN_GOVERNOR = /\b(on|in|at|for|over|during|by|until|till|before|after|since|from|to|through)\s+(?:the\s+)?$/iu;
const EN_RIGHT = /^(?:[\s\p{P}]*$|\s*[,.;!?):\]\-–—~]|\s+(?:I|we|you|he|she|they|it|there|what|when|where|how|who|which|is|are|was|were|be|will|would|do|does|did|can|could|have|has|had|work|works|suit|suits|look|looks|like|mean|means|sound|sounds|okay|ok|free|busy|on|at|in|until|till|before|after|to|through|and|or)\b)/iu;
const ZH_GOVERNOR = /(?:在|到|从|至|过|那个|等到)$/u;
const ZH_RIGHT = /^(?:\s*\p{P}|\s*$|[我你您他她它]|们|有|没|无|忙|空|能|可|会|是|要|还|在|将|刚|正|很|就|才|都|也|又|再|已经|一直|一起|得|该|需|去|做|干|开|看|说|问|想|打算|准备|约|吃|玩|见|回|出|进|来|走|放|休|过|期间|那天|之前|之后|前|后|的时候|呢|吗|嘛|么|啥|哪|何时|几|多|怎么|什么|是否|到|至|和|或|下个?|上个?)/u;
const EN_GENITIVE = /^['’]s\s+(?:schedule|plans?|calendar|agenda|appointments?|meetings?)\b/iu;
const ZH_GENITIVE = /^的(?:(?:日程|行程)(?:安排|计划)?|安排|计划|打算|待办|会议|事(?:情|项)?|活动|约会)(?:$|[\s\p{P}]|是|有|没|怎么|呢|吗|么|要|还有)/u;
const ZH_ASPECT = /^[\p{Script=Han}]{1,3}(?:了|过|着)/u;
const ZH_SUBJECT_MODAL = /^[\p{Script=Han}]{1,8}(?:能|会|可以|要|应该|有没有)/u;
const ZH_POSTPOSITION = /^(?:前后|之前|之后|以前|以后|期间|的时[候侯]|前|后)/u;
const ZH_SPEECH = /^(?:说|问|回答|表示|回复|告诉|解释)/u;
const EN_SPEECH = /^\s+(?:says?|said|asks?|asked|repl(?:y|ies|ied)|answers?|answered|responds?|responded|tells?|told)\b/iu;
const EN_CLAUSE_SUBJECT = /^\s+(?:[a-z]+s|is|are|was|were|has|had|will|can|could|would)\b/iu;
const EN_COPULA = /^\s*(?:am|are|is|was|were)\s+$/iu;
const EN_PREDICATIVE = /^\s+\p{L}+[\s?.!]*$/u;
const EN_SUBDIVISION = /\b(?<part>early|mid|late|(?:the\s+)?(?:beginning|middle|end)\s+of)\s*[-–]?\s*(?:the\s+)?$/iu;
const ZH_SUBDIVISION = /^(?<part>中旬|上旬|下旬|年初|年末|年底|月初|月末|月底|初|中|末|底)/u;
const ZH_TEMPORAL_GENITIVE = /^的(?:$|\p{Script=Han}|\p{P})/u;
const ZH_SHORT_QUESTION = /^[\p{Script=Han}]{1,6}(?:[吗呢么]|\?)[\s\p{P}]*$/u;
const EN_HOLIDAY_WEEK = /\bthe\s+week\s+(?<relation>before|after)\s+(?:the\s+)?$/iu;
const EN_BACK_IN = /\bback\s+in\s+$/iu;
const OPEN_DAY = new RegExp(`(?<![\\p{L}\\p{N}])(?<day>${EN_DATE_DAY})(?![\\p{L}\\p{N}])${enCalendarYear}|(?<zhDay>${ZH_NUMBER})(?=\\s*(?:到|至|[-–—~～]))`, 'giu');
const RANGE_JOIN = /^\s*(?:到|至|[-–—~～]|\b(?:to|through|until|till)\b)\s*/iu;

function validPosition(text: string, match: RegExpMatchArray, atom: Atom): boolean {
  const g = match.groups ?? {};
  const left = text.slice(0, atom.start);
  const right = text.slice(atom.end);
  const zh = /\p{Script=Han}/u.test(match[0]);
  if (zh) {
    if (g.weekday && /[每个几十零〇一二两三四五六七八九\d]$/u.test(left)) return false;
    if (g.weekday && ZH_SPEECH.test(right)) return !!g.shift || ZH_GOVERNOR.test(left);
    const part = ZH_SUBDIVISION.exec(right);
    const complement = part ?? ZH_POSTPOSITION.exec(right);
    const following = right.slice(complement?.[0].length ?? 0);
    return ZH_RIGHT.test(following) || ZH_GENITIVE.test(following) ||
      (!!g.count && (ZH_SUBJECT_MODAL.test(following) || (!!g.future && ZH_SHORT_QUESTION.test(following)))) ||
      (!!(part || g.count || (g.shift && g.weekday)) && ZH_TEMPORAL_GENITIVE.test(following)) ||
      (!!g.shift && ZH_ASPECT.test(following));
  }

  if (/\b(?:every|each)\s+(?:the\s+)?$/iu.test(left)) return false;
  if (/^['’]\p{L}/u.test(right)) return EN_GENITIVE.test(right) && (g.month === undefined || g.year !== undefined || g.day !== undefined);
  const governor = EN_GOVERNOR.exec(left)?.[1]?.toLowerCase();
  // Named months have the same date syntax, including those that share a spelling with given names.
  if (g.month && !g.year && !g.shift && !g.day) {
    const calendarSyntax = governor || EN_SUBDIVISION.test(left) || RANGE_JOIN.test(right);
    const fragment = !left.trim() && /^[A-Z]/u.test(g.month) && /^[\s\p{P}]*$/u.test(right);
    if (!calendarSyntax && !fragment) return false;
  }
  // With a finite predicate, an unqualified calendar word can head a subject clause.
  if (!g.shift && !g.year && !g.day && !g.afterNext && (g.month || g.weekday || g.holiday) &&
    (EN_SPEECH.test(right) || (/^(?:until|till)$/u.test(governor ?? '') && EN_CLAUSE_SUBJECT.test(right)))) return false;
  return EN_RIGHT.test(right) || (EN_COPULA.test(left) && EN_PREDICATIVE.test(right));
}

function refine(text: string, match: RegExpMatchArray, atom: Atom, positioned: boolean): Atom {
  const zh = /\p{Script=Han}/u.test(match[0]);
  const tail = text.slice(atom.end);
  const left = text.slice(0, atom.start);
  // In the copular focus construction, the quantity is a question slot rather than a vague offset.
  if (match.groups?.count === '几' && match.groups.side && /是$/u.test(left) && /^的/u.test(tail)) {
    return { ...atom, window: null };
  }
  const daypart = (zh ? ZH_AFTER_DAY : EN_DAYPART).exec(tail);
  if (daypart && (atom.window?.precision === 'day' || match.groups?.weekday)) atom.end += daypart[0].length;
  if (positioned && !validPosition(text, match, atom)) {
    atom.misplaced = true;
    atom.window = null;
  }
  if (!atom.window) return atom;
  if (match.groups?.holiday && !zh) {
    const relative = EN_HOLIDAY_WEEK.exec(left);
    if (relative) {
      const { first } = atom.window;
      const monday = first - mondayIndex(first) + (relative.groups!.relation!.toLowerCase() === 'before' ? -7 : 7);
      return { ...atom, start: relative.index, window: window(monday, monday + 6, 'week') };
    }
  }
  const intro = match.groups?.afterNext ? /\bthe\s+$/iu.exec(left)
    : !zh && (match.groups?.month || match.groups?.year) ? EN_BACK_IN.exec(left) : null;
  if (intro) atom.start = intro.index;
  if (atom.window.precision === 'day') return atom;
  const part = zh ? ZH_SUBDIVISION.exec(tail) : EN_SUBDIVISION.exec(left);
  if (!part) {
    if (atom.needsSubdivision) atom.window = null;
    return atom;
  }
  const label = part.groups!.part!.toLowerCase();
  const third = /early|beginning|上旬|初/u.test(label) ? 0 : /mid|中/u.test(label) ? 1 : 2;
  atom.window = subdivision(atom.window, third);
  if (/^(?:(?:the\s+)?end\b|[年月]?[末底])/u.test(label)) atom.window.endBoundary = true;
  atom.fields = undefined;
  if (zh) atom.end += part[0].length;
  else atom.start = part.index;
  return atom;
}

function subdivision({ first, last, precision }: Window, third: number): Window {
  const size = precision === 'month' ? 10 : Math.ceil((last - first + 1) / 3);
  const start = first + third * size;
  return window(Math.min(start, last), third === 2 ? last : Math.min(start + size - 1, last), 'approx');
}

function readAtoms(text: string, a: Anchor): Atom[] {
  const candidates: Atom[] = [];
  for (const { pattern, read, positioned } of PRODUCTIONS) {
    for (const match of text.matchAll(pattern)) {
      const start = match.index;
      const groups = match.groups ?? {};
      const value = unsupportedYear(groups.year) ? { window: null, invalidYear: true } : read(groups, a);
      const atom = { start, end: start + match[0].length, ...value };
      candidates.push(refine(text, match, atom, positioned ?? false));
    }
  }
  // Unqualified numbers participate only as day endpoints beside a calendar date.
  for (const match of text.matchAll(OPEN_DAY)) {
    const start = match.index;
    candidates.push({ start, end: start + match[0].length, reduced: true, window: null,
      invalidYear: unsupportedYear(match.groups!.year),
      fields: { day: count((match.groups!.day ?? match.groups!.zhDay)!), year: match.groups!.year ? count(match.groups!.year) : undefined } });
  }
  candidates.sort((x, y) => x.start - y.start || y.end - x.end);
  const atoms: Atom[] = [];
  for (const atom of candidates) {
    if (atom.start >= (atoms.at(-1)?.end ?? 0)) atoms.push(atom);
  }
  return atoms;
}

function isRangePair(left: Atom, right: Atom): boolean {
  if (left.misplaced || right.misplaced || (left.reduced && right.reduced)) return false;
  if (left.reduced) return right.fields?.day !== undefined || !!right.invalidYear;
  if (right.reduced) return left.fields?.day !== undefined || !!left.invalidYear;
  return [left, right].every((atom) => atom.window || atom.fields || atom.invalidYear || atom.unresolved);
}

function range(left: Atom, right: Atom, a: Anchor): Window | null {
  if (left.invalidYear || right.invalidYear) return null;
  if (left.fields && right.fields) {
    const l = left.fields, r = right.fields;
    const crossesYear = l.month !== undefined && r.month !== undefined && l.month > r.month;
    const at = (year: number) => joined(
      calendar({ ...l, year: l.year ?? (crossesYear && r.year ? year - 1 : year), month: l.month ?? r.month }, a),
      calendar({ ...r, year: r.year ?? (crossesYear ? year + 1 : year), month: r.month ?? l.month }, a),
    );
    if (l.year !== undefined || r.year !== undefined) return at(l.year ?? r.year!);
    return directionalWindow((shift) => at(a.year + shift), a);
  }
  return joined(left.window, right.window);
}

function joined(start: Window | null, end: Window | null): Window | null {
  if (!start || !end || start.first > end.last) return null;
  return window(start.first, end.last, 'approx');
}

/** Extract ordered calendar expressions and keep the spans of invalid compound ranges. */
export function analyzeTimeExpressions(text: string, context: TimeContext) {
  const normalized = text.normalize('NFKC');
  const local = localParts(context.ts, context.timezone);
  const a: Anchor = { ...local, today: calendarDay(local.year, local.month, local.day), context };
  const atoms = readAtoms(normalized, a);
  const times: ResolvedTime[] = [];
  const invalidRanges: ResolvedTime['span'][] = [];
  for (let i = 0; i < atoms.length; i++) {
    const atom = atoms[i]!;
    const next = atoms[i + 1];
    let w = atom.window;
    let { start, end } = atom;
    const gap = next && normalized.slice(end, next.start);
    if (next && gap && /^\s+(?:on\s+)?$/iu.test(gap) &&
      ((atom.meal && !next.meal && next.window?.precision === 'day') ||
        (next.meal && !atom.meal && w?.precision === 'day'))) {
      w = atom.meal ? next.window : w;
      end = next.end;
      i++;
    } else if (next && gap && RANGE_JOIN.exec(gap)?.[0].length === gap.length && isRangePair(atom, next)) {
      w = range(atom, next, a);
      start -= /(?:从|\bfrom\s+)$/iu.exec(normalized.slice(0, start))?.[0].length ?? 0;
      end = next.end;
      i++;
      if (!w) invalidRanges.push([start, end]);
    }
    if (w) {
      const prefix = /\b(?:before|after)\s+(?:the\s+)?$/iu.exec(normalized.slice(0, start));
      const suffix = (context.direction ? /^(?:[之以]?[前后])/u : /^(?:之前|以前|之后|以后)/u).exec(normalized.slice(end));
      const boundary = prefix ?? suffix;
      if (boundary) {
        const before = /^(?:before|[之以]?前)/iu.test(boundary[0]);
        const last = (w.endBoundary ? w.last : w.first) - 1;
        const bounded = before ? window(
          context.direction === 'future' && a.today <= last ? Math.max(a.today, last - MAX_SCAN_DAYS + 1) : last - MAX_SCAN_DAYS + 1,
          last, 'approx',
        ) : context.direction === 'past' && w.first <= a.today ? { ...window(w.first, a.today, 'approx'), anchor: 'end' as const }
          : context.direction === 'future' ? window(Math.max(a.today, w.last + 1), Math.max(a.today, w.last + 1) + MAX_SCAN_DAYS - 1, 'approx') : null;
        if (bounded) {
          w = bounded;
          if (prefix) start = prefix.index;
          else end += boundary[0].length;
        }
      }
    }
    if (w) {
      w = scanWindow(w);
      if (w.first >= calendarDay(100, 1, 1) && w.last <= calendarDay(9999, 12, 31)) {
        times.push({ from: isoOf(w.first), to: isoOf(w.last), precision: w.precision, span: [start, end] });
      }
    }
  }
  return { times, invalidRanges };
}

export function resolveTimeExpressions(text: string, context: TimeContext): ResolvedTime[] {
  return analyzeTimeExpressions(text, context).times;
}

// AG-2 (docs/13 §13.5): deterministic time-cue detection on the user's turn text. No model call.
//
// Every phrase lives in CUE_RULES. A rule names its kind and, for a range, one resolver from a fixed set, so adding
// a phrase is a new row, never a new code path. A range rule (and an `ask` rule) counts only when the turn also asks
// something (ASK_MARKERS) or asks about plans: "我今天很累" or "I'm moving next month" never trigger.
// Dates are local calendar dates in the configured time zone, against the turn's own timestamp.

import { localParts } from './time.ts';

export type CueKind = 'range' | 'when' | 'plans';

export type Resolver =
  | 'day' | 'week' | 'weekend' | 'weekdayIn' | 'month' | 'namedMonth' | 'monthDay' | 'year' | 'season' | 'dayOfMonth'
  | 'isoDate' | 'lastNDays' | 'ago' | 'holiday';

export interface CueRule {
  id: string;
  lang: 'zh' | 'en';
  kind: CueKind;
  pattern: RegExp;
  /** Ranges only: how the match becomes a date range. */
  resolve?: Resolver;
  /** Resolver argument: an offset (days, weeks, months, years), a season name, or a day count. */
  arg?: number | string;
  /** The rule counts only when the turn also asks (ASK_MARKERS) or asks about plans. Every range rule asks. */
  ask?: boolean;
}

export type TimeCue =
  | { kind: 'range'; from: string; to: string; ruleId: string; plans: boolean; spans: Array<[number, number]> }
  | { kind: 'when' | 'plans'; ruleId: string; spans: Array<[number, number]> }
  | { kind: 'none' };

const ZH_WD = '[一二三四五六日天1-7]';
const ZH_NUM = '(?:\\d{1,2}|[一二三四五六七八九十两]{1,3})';
const EN_WD = '(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday)';
const EN_MONTH = '(?:January|February|March|April|May|June|July|August|September|October|November|December)';
/** Capitalised short month names; only used after a preposition, so "Mar" or "Jan" alone never match. */
const EN_MONTH_ABBR = '(?:Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)';
const ZH_TOD = '(?:上午|下午|晚上|早上|中午|傍晚|夜里|早晨|凌晨|白天)';
const EN_TOD = '(?:morning|afternoon|evening|night)';
const EN_NUM = '(?:\\d{1,2}|a|an|one|two|three|four|five|six|seven|eight|nine|ten|a few|few|several|a couple of)';
// AG-3 round 2: position rules for the bare weekday, holiday and abbreviated-month rows. A calendar word is a date
// only when a date word precedes it, or when it ends the phrase: the end, punctuation, or a word that starts the
// clause's predicate. Followed by a noun ("圣诞老人", "Christmas tree", "Friday night lights") it is a modifier.
const ZH_AFTER_DATE = `(?=$|[\\s\\p{P}]|有|要|想|打算|准备|去|回|放|休|过|期间|那天|之前|之后|前|后|的时候)`;
const ZH_HOLIDAY = '元旦|情人节|劳动节|五一|国庆节?|万圣节|平安夜|圣诞节?|跨年';
const EN_BEFORE_DATE = '(?:on|at|for|over|during|by|until|till|before|after|since|this|next|last|that)';
const EN_AFTER_DATE = '(?=\\s*(?:$|[\\p{P}]|(?:I|we|you|he|she|they|this|last|next)\\b))';
const EN_HOLIDAY = "New\\s+Year['’]?s(?:\\s+(?:Day|Eve))?|Valentine['’]?s(?:\\s+Day)?|Halloween|Christmas(?:\\s+Eve)?|Xmas|Thanksgiving";

/** The cue table. Order matters only for ties: the first range rule found in text order wins. */
export const CUE_RULES: readonly CueRule[] = [
  // ---- zh ranges ----
  { id: 'zh.iso-date', lang: 'zh', kind: 'range', resolve: 'isoDate', pattern: /(?<y>\d{4})[年\-/.](?<m>\d{1,2})[月\-/.](?<d>\d{1,2})[日号]?/gu },
  { id: 'zh.month-day', lang: 'zh', kind: 'range', resolve: 'monthDay', pattern: new RegExp(`(?<m>${ZH_NUM})月(?<d>${ZH_NUM})[日号]`, 'gu') },
  { id: 'zh.day-before-yesterday', lang: 'zh', kind: 'range', resolve: 'day', arg: -2, pattern: /前天/gu },
  { id: 'zh.yesterday', lang: 'zh', kind: 'range', resolve: 'day', arg: -1, pattern: /昨天|昨日|昨晚/gu },
  { id: 'zh.today', lang: 'zh', kind: 'range', resolve: 'day', arg: 0, pattern: /今天|今日|今晚/gu },
  { id: 'zh.tomorrow', lang: 'zh', kind: 'range', resolve: 'day', arg: 1, pattern: /明天|明日|明晚/gu },
  { id: 'zh.day-after-tomorrow', lang: 'zh', kind: 'range', resolve: 'day', arg: 2, pattern: /(?<![先])后天/gu },
  { id: 'zh.last-weekday', lang: 'zh', kind: 'range', resolve: 'weekdayIn', arg: -1, pattern: new RegExp(`(?:上个?)(?:周|星期|礼拜)(?<wd>${ZH_WD})`, 'gu') },
  { id: 'zh.this-weekday', lang: 'zh', kind: 'range', resolve: 'weekdayIn', arg: 0, pattern: new RegExp(`(?:这个?|本)(?:周|星期|礼拜)(?<wd>${ZH_WD})`, 'gu') },
  { id: 'zh.next-weekday', lang: 'zh', kind: 'range', resolve: 'weekdayIn', arg: 1, pattern: new RegExp(`(?:下个?)(?:周|星期|礼拜)(?<wd>${ZH_WD})`, 'gu') },
  // A bare weekday ("周三下午", "星期五有空吗") means the nearest such day either side; 每周五 (a habit) is not a date.
  // Only where it is a date: before a time of day or the predicate ("周三下午", "星期五有空吗"), or after 在 / 到 / 那个.
  { id: 'zh.weekday', lang: 'zh', kind: 'range', resolve: 'weekdayIn', arg: 'near', pattern: new RegExp(`(?<![上下这本个每一两几\\d])(?:周|星期|礼拜)(?<wd>${ZH_WD})(?:${ZH_TOD}(?!的)|${ZH_AFTER_DATE})`, 'gu') },
  { id: 'zh.weekday-after', lang: 'zh', kind: 'range', resolve: 'weekdayIn', arg: 'near', pattern: new RegExp(`(?<=在|到|那个)(?:周|星期|礼拜)(?<wd>${ZH_WD})(?![天次个年日号])`, 'gu') },
  { id: 'zh.last-weekend', lang: 'zh', kind: 'range', resolve: 'weekend', arg: -1, pattern: /上个?周末/gu },
  { id: 'zh.this-weekend', lang: 'zh', kind: 'range', resolve: 'weekend', arg: 0, pattern: /(?:这个?|本)周末/gu },
  { id: 'zh.next-weekend', lang: 'zh', kind: 'range', resolve: 'weekend', arg: 1, pattern: /下个?周末/gu },
  { id: 'zh.last-week', lang: 'zh', kind: 'range', resolve: 'week', arg: -1, pattern: /上个?(?:周|星期|礼拜)(?![一二三四五六日天末1-7])/gu },
  { id: 'zh.this-week', lang: 'zh', kind: 'range', resolve: 'week', arg: 0, pattern: /(?:这个?|本)(?:周|星期|礼拜)(?![一二三四五六日天末1-7])/gu },
  { id: 'zh.next-week', lang: 'zh', kind: 'range', resolve: 'week', arg: 1, pattern: /下个?(?:周|星期|礼拜)(?![一二三四五六日天末1-7])/gu },
  { id: 'zh.last-month', lang: 'zh', kind: 'range', resolve: 'month', arg: -1, pattern: /上个月/gu },
  { id: 'zh.this-month', lang: 'zh', kind: 'range', resolve: 'month', arg: 0, pattern: /这个月|本月/gu },
  { id: 'zh.next-month', lang: 'zh', kind: 'range', resolve: 'month', arg: 1, pattern: /下个月/gu },
  { id: 'zh.season', lang: 'zh', kind: 'range', resolve: 'season', pattern: /(?<y>去年|今年|明年|前年)?(?<s>春天|夏天|秋天|冬天|春季|夏季|秋季|冬季|暑假|寒假)/gu },
  { id: 'zh.named-month', lang: 'zh', kind: 'range', resolve: 'namedMonth', pattern: new RegExp(`(?<y>去年|今年|明年|前年)?(?<m>${ZH_NUM})月(?![\\d一二三四五六七八九十两]{0,3}[日号])(?!份?[的地]?[\\d一二三四五六七八九十两])`, 'gu') },
  { id: 'zh.year', lang: 'zh', kind: 'range', resolve: 'year', pattern: /(?<y>去年|今年|明年|前年)(?![春夏秋冬暑寒\d一二三四五六七八九十两])/gu },
  { id: 'zh.day-of-month', lang: 'zh', kind: 'range', resolve: 'dayOfMonth', pattern: new RegExp(`(?<![月\\d])(?<d>${ZH_NUM})[号](?![码])`, 'gu') },
  { id: 'zh.recent', lang: 'zh', kind: 'range', resolve: 'lastNDays', arg: 30, pattern: /最近|近来|这阵子|这段时间/gu },
  { id: 'zh.these-days', lang: 'zh', kind: 'range', resolve: 'lastNDays', arg: 7, pattern: /这几天|这两天/gu },
  // Fixed-date holidays only; lunar ones (春节, 中秋, 端午) need a calendar table and are left out.
  // A year word or 这 / 上 / 下 / 在 / 到 / 过 before it, or the predicate after it ("国庆打算去哪"); "圣诞老人", "跨年度" are not dates.
  { id: 'zh.holiday', lang: 'zh', kind: 'range', resolve: 'holiday', pattern: new RegExp(`(?<y>去年|今年|明年)的?(?<h>${ZH_HOLIDAY})|(?<=这|上|下|那个|在|到|过)(?<h2>${ZH_HOLIDAY})`, 'gu') },
  { id: 'zh.holiday-bare', lang: 'zh', kind: 'range', resolve: 'holiday', pattern: new RegExp(`(?<![一二三四五六七八九十\\d])(?<h>${ZH_HOLIDAY})${ZH_AFTER_DATE}`, 'gu') },
  { id: 'zh.ago', lang: 'zh', kind: 'range', resolve: 'ago', pattern: new RegExp(`(?<n>${ZH_NUM}|半)(?<u>天|周|个星期|个礼拜|个月|年)(?:以?前)`, 'gu') },

  // ---- zh when ----
  { id: 'zh.when', lang: 'zh', kind: 'when', pattern: /什么时候(?![都也])|啥时候|何时|哪天|哪一天|哪年|哪一年|哪个月|几月份?|几号|几时/gu },
  { id: 'zh.how-long-ago', lang: 'zh', kind: 'when', pattern: /多久(?:以前|之前|前|了)|多长时间(?:以前|之前|了)|多少天(?:以前|之前|前|了)/gu },
  // A time unit is required: "离搬家还有多久", "还有几天发工资"; "距离北京还有多远", "还有多久到" are not dates.
  { id: 'zh.until', lang: 'zh', kind: 'when', pattern: /(?:离|距离?)[^，。？?,]{1,12}?还(?:有|剩)(?:多久|多长时间)|还(?:有|剩)(?:几|多少)(?:天|周|个星期|个礼拜|个月)/gu },
  { id: 'zh.until-ask', lang: 'zh', kind: 'when', ask: true, pattern: /倒计时/gu },
  { id: 'zh.last-time', lang: 'zh', kind: 'when', ask: true, pattern: /上一?次|最后一次|第一次/gu },

  // ---- zh plans ----
  { id: 'zh.plans', lang: 'zh', kind: 'plans', pattern: /(?:有|是)?(?:什么|啥|哪些)(?:安排|计划|打算|日程|行程)|(?:安排|计划|打算)(?:了|好)?(?:什么|啥|哪些)|要(?:做|干)(?:什么|啥)/gu },
  { id: 'zh.plans-word', lang: 'zh', kind: 'plans', ask: true, pattern: /安排|计划|打算|日程|行程/gu },

  // ---- en ranges ----
  { id: 'en.iso-date', lang: 'en', kind: 'range', resolve: 'isoDate', pattern: /\b(?<y>\d{4})-(?<m>\d{1,2})-(?<d>\d{1,2})\b/g },
  { id: 'en.month-day', lang: 'en', kind: 'range', resolve: 'monthDay', pattern: new RegExp(`\\b(?<mn>${EN_MONTH})\\s+(?<d>\\d{1,2})(?:st|nd|rd|th)?\\b|\\b(?<d2>\\d{1,2})(?:st|nd|rd|th)?\\s+(?:of\\s+)?(?<mn2>${EN_MONTH})\\b`, 'g') },
  { id: 'en.yesterday', lang: 'en', kind: 'range', resolve: 'day', arg: -1, pattern: /\byesterday\b|\blast night\b/gi },
  { id: 'en.today', lang: 'en', kind: 'range', resolve: 'day', arg: 0, pattern: /\btoday\b|\btonight\b/gi },
  { id: 'en.tomorrow', lang: 'en', kind: 'range', resolve: 'day', arg: 1, pattern: /\btomorrow\b/gi },
  { id: 'en.last-weekday', lang: 'en', kind: 'range', resolve: 'weekdayIn', arg: -1, pattern: new RegExp(`\\blast\\s+(?<wd>${EN_WD})\\b`, 'gi') },
  { id: 'en.this-weekday', lang: 'en', kind: 'range', resolve: 'weekdayIn', arg: 0, pattern: new RegExp(`\\bthis\\s+(?<wd>${EN_WD})\\b`, 'gi') },
  { id: 'en.next-weekday', lang: 'en', kind: 'range', resolve: 'weekdayIn', arg: 1, pattern: new RegExp(`\\bnext\\s+(?<wd>${EN_WD})\\b`, 'gi') },
  { id: 'en.coming-weekday', lang: 'en', kind: 'range', resolve: 'weekdayIn', arg: 'ahead', pattern: new RegExp(`\\b(?:this\\s+)?coming\\s+(?<wd>${EN_WD})\\b`, 'gi') },
  { id: 'en.weekday-tod', lang: 'en', kind: 'range', resolve: 'weekdayIn', arg: 'near', pattern: new RegExp(`\\b(?<wd>${EN_WD})\\s+${EN_TOD}\\b${EN_AFTER_DATE}`, 'giu') },
  { id: 'en.on-weekday', lang: 'en', kind: 'range', resolve: 'weekdayIn', arg: 'near', pattern: new RegExp(`\\bon\\s+(?<wd>${EN_WD})\\b`, 'gi') },
  { id: 'en.last-weekend', lang: 'en', kind: 'range', resolve: 'weekend', arg: -1, pattern: /\blast\s+weekend\b/gi },
  { id: 'en.this-weekend', lang: 'en', kind: 'range', resolve: 'weekend', arg: 0, pattern: /\b(?:this|the)\s+weekend\b/gi },
  { id: 'en.next-weekend', lang: 'en', kind: 'range', resolve: 'weekend', arg: 1, pattern: /\bnext\s+weekend\b/gi },
  { id: 'en.last-week', lang: 'en', kind: 'range', resolve: 'week', arg: -1, pattern: /\blast\s+week\b/gi },
  { id: 'en.this-week', lang: 'en', kind: 'range', resolve: 'week', arg: 0, pattern: /\bthis\s+week\b/gi },
  { id: 'en.next-week', lang: 'en', kind: 'range', resolve: 'week', arg: 1, pattern: /\bnext\s+week\b/gi },
  { id: 'en.last-month', lang: 'en', kind: 'range', resolve: 'month', arg: -1, pattern: /\blast\s+month\b/gi },
  { id: 'en.this-month', lang: 'en', kind: 'range', resolve: 'month', arg: 0, pattern: /\bthis\s+month\b/gi },
  { id: 'en.next-month', lang: 'en', kind: 'range', resolve: 'month', arg: 1, pattern: /\bnext\s+month\b/gi },
  { id: 'en.season', lang: 'en', kind: 'range', resolve: 'season', pattern: /\b(?:(?<y>last|this|next)\s+)?(?<s>summer|winter|spring|fall|autumn)\b/gi },
  // Capitalised month names only, so the modal "may" never matches; a preposition or a year anchors bare names.
  { id: 'en.named-month', lang: 'en', kind: 'range', resolve: 'namedMonth', pattern: new RegExp(`\\b(?:(?<y>last|this|next)\\s+(?<mn>${EN_MONTH})|(?:in|since|during|by|until|early|late|mid-?)\\s+(?<mn2>${EN_MONTH}|${EN_MONTH_ABBR}(?![A-Za-z]|['’]s|\\s+[a-z]))(?:\\s+(?<year>\\d{4}))?|(?<mn3>${EN_MONTH})\\s+(?<year2>\\d{4}))\\b`, 'g') },
  { id: 'en.year', lang: 'en', kind: 'range', resolve: 'year', pattern: /\b(?<y>last|this|next)\s+year\b|\b(?:in|since|during)\s+(?<year>(?:19|20)\d{2})\b/gi },
  { id: 'en.day-of-month', lang: 'en', kind: 'range', resolve: 'dayOfMonth', pattern: /\b(?:on\s+)?the\s+(?<d>\d{1,2})(?:st|nd|rd|th)\b/gi },
  { id: 'en.recent', lang: 'en', kind: 'range', resolve: 'lastNDays', arg: 30, pattern: /\brecently\b|\blately\b|\bthese days\b/gi },
  // After a date word ("for Christmas", "last Thanksgiving"), or ending the phrase ("Halloween?"); "Christmas tree" is not a date.
  { id: 'en.holiday', lang: 'en', kind: 'range', resolve: 'holiday', pattern: new RegExp(`\\b(?:(?<y>last|this|next)|${EN_BEFORE_DATE})\\s+(?<h>${EN_HOLIDAY})\\b|\\b(?<h2>${EN_HOLIDAY})\\b${EN_AFTER_DATE}`, 'giu') },
  { id: 'en.ago', lang: 'en', kind: 'range', resolve: 'ago', pattern: new RegExp(`\\b(?<n>${EN_NUM})\\s+(?<u>day|week|month|year)s?\\s+ago\\b`, 'gi') },

  // ---- en when ----
  // "When's my dentist appointment", "When's Mia's party", "When'd I last see Sam"; not "When's the best time to plant".
  { id: 'en.when-contraction', lang: 'en', kind: 'when', pattern: /\b[Ww]hen['’]s\s+(?:my|our|your|his|her|their|[A-Z][a-z]+['’]s)\b|\b[Ww]hen['’](?:d|re|ll)\s+(?:I|we|you|he|she|they)\b/gu },
  { id: 'en.until', lang: 'en', kind: 'when', pattern: /\bhow\s+many\s+(?:more\s+)?(?:days|weeks|months|nights)\s+(?:until|till|til|before|left)\b/gi },
  { id: 'en.when', lang: 'en', kind: 'when', pattern: /\bwhen\s+(?:did|do|does|was|were|is|are|will|have|has|had|am|should|would|can|could)\b/gi },
  { id: 'en.how-long', lang: 'en', kind: 'when', pattern: /\bhow\s+long\s+(?:ago|has|have|had|did|since|was|were)\b/gi },
  { id: 'en.what-date', lang: 'en', kind: 'when', pattern: /\b(?:what|which)\s+(?:date|day|year|month|week|weekend|time of year)\b|\bsince\s+when\b/gi },
  { id: 'en.last-time', lang: 'en', kind: 'when', ask: true, pattern: /\b(?:the\s+)?(?:last|first)\s+time\s+(?:I|we|you)\b/gi },

  // ---- en plans ----
  { id: 'en.plans', lang: 'en', kind: 'plans', pattern: /\bwhat(?:'s|\s+is|\s+was)\s+(?:planned|on|coming\s+up|scheduled)\b|\bany\s+plans\b|\bwhat\s+are\s+(?:my|our)\s+plans\b|\bwhat\s+(?:am|are)\s+(?:I|we)\s+doing\b|\bwhat\s+do\s+(?:I|we)\s+have\s+(?:on|planned|scheduled|coming\s+up|going\s+on)\b|\banything\s+(?:planned|scheduled|coming\s+up)\b/gi },
  { id: 'en.plans-word', lang: 'en', kind: 'plans', ask: true, pattern: /\bplans?\b|\bplanned\b|\bschedule\b|\bagenda\b/gi },
];

/** The turn asks something: a question mark, a question word, or a request to recall. */
const ASK_MARKERS: readonly RegExp[] = [
  /[?？]/u,
  /吗[\s。，,！!]*$|吗[？?]|[^没]什么(?![都也])|^什么|啥|干嘛|哪(?!怕)|几[号点月时年次回]|几天(?:了|前|以前)|多久|多少|有没有|是不是|记得|告诉我|提醒我|查一下|看看/u,
  /^(?:what|which|when|where|who|did|does|is|are|am|was|were|any)\b|\b(?:remind me|tell me|do you remember|can you (?:check|tell|remind))\b/iu,
];

export function asks(text: string): boolean {
  const t = text.normalize('NFKC').trim();
  return ASK_MARKERS.some((re) => re.test(t));
}

// ---- date arithmetic on local calendar dates (day numbers since 1970-01-01) ----

const DAY_MS = 86_400_000;
const dayNum = (y: number, m: number, d: number) => Date.UTC(y, m - 1, d) / DAY_MS;
export function isoOf(n: number): string {
  return new Date(n * DAY_MS).toISOString().slice(0, 10);
}
export function dayOf(iso: string): number {
  return Date.parse(`${iso}T00:00:00Z`) / DAY_MS;
}
const lastDay = (y: number, m: number) => new Date(Date.UTC(y, m, 0)).getUTCDate();
const monthRange = (y: number, m: number): [number, number] => {
  const yy = y + Math.floor((m - 1) / 12);
  const mm = ((m - 1) % 12 + 12) % 12 + 1;
  return [dayNum(yy, mm, 1), dayNum(yy, mm, lastDay(yy, mm))];
};
const weekdayOfDay = (n: number) => (new Date(n * DAY_MS).getUTCDay() + 6) % 7; // Mon = 0

const ZH_DIGITS: Record<string, number> = { 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 };
function number(s: string | undefined): number | null {
  if (!s) return null;
  if (/^\d+$/.test(s)) return Number(s);
  if (s === '半') return 0.5;
  const en: Record<string, number> = { a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, 'a few': 3, few: 3, several: 3, 'a couple of': 2 };
  if (s.toLowerCase() in en) return en[s.toLowerCase()]!;
  // 十二, 二十, 二十三, 十
  const m = /^([一二两三四五六七八九])?(十)?([一二三四五六七八九])?$/u.exec(s);
  if (!m || (!m[1] && !m[2])) return null;
  if (!m[2]) return ZH_DIGITS[m[1]!]!;
  return (m[1] ? ZH_DIGITS[m[1]]! : 1) * 10 + (m[3] ? ZH_DIGITS[m[3]]! : 0);
}
const EN_MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
const monthOf = (name: string | undefined) => (name ? EN_MONTHS.findIndex((m) => m.startsWith(name.toLowerCase().replace(/\.$/, '').slice(0, 3))) + 1 : 0);
const EN_WEEKDAYS = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'];
function weekdayIndex(s: string): number {
  const zh = '一二三四五六日天'.indexOf(s);
  if (zh >= 0) return zh === 7 ? 6 : zh;
  if (/^[1-7]$/.test(s)) return Number(s) - 1;
  return EN_WEEKDAYS.indexOf(s.toLowerCase());
}
function yearOffset(word: string | undefined): number {
  switch (word?.toLowerCase()) {
    case '前年': return -2;
    case '去年': case 'last': return -1;
    case '明年': case 'next': return 1;
    default: return 0;
  }
}
const SEASONS: Record<string, [number, number]> = {
  spring: [3, 5], summer: [6, 8], fall: [9, 11], autumn: [9, 11], winter: [12, 14],
  春天: [3, 5], 春季: [3, 5], 夏天: [6, 8], 夏季: [6, 8], 暑假: [7, 8], 秋天: [9, 11], 秋季: [9, 11], 冬天: [12, 14], 冬季: [12, 14], 寒假: [1, 2],
};

interface Today { n: number; y: number; m: number; d: number }

function resolveRange(rule: CueRule, g: Record<string, string | undefined>, today: Today, plans = false): [number, number] | null {
  const off = typeof rule.arg === 'number' ? rule.arg : 0;
  switch (rule.resolve) {
    case 'day': return [today.n + off, today.n + off];
    case 'week': {
      const mon = today.n - weekdayOfDay(today.n) + 7 * off;
      return [mon, mon + 6];
    }
    case 'weekend': {
      const sat = today.n - weekdayOfDay(today.n) + 5 + 7 * off;
      return [sat, sat + 1];
    }
    case 'weekdayIn': {
      const wd = weekdayIndex(g.wd ?? '');
      if (wd < 0) return null;
      if (rule.arg === 'near') {
        // "on Friday" with no this/last/next: the nearest such day either side (an 8-day window around today).
        const back = (weekdayOfDay(today.n) - wd + 7) % 7;
        return [today.n - back, today.n - back + 7];
      }
      // "this coming Friday": the next such day after today.
      if (rule.arg === 'ahead') { const ahead = today.n + ((wd - weekdayOfDay(today.n) + 7) % 7 || 7); return [ahead, ahead]; }
      const day = today.n - weekdayOfDay(today.n) + wd + 7 * off;
      return [day, day];
    }
    case 'month': return monthRange(today.y, today.m + off);
    case 'namedMonth': {
      const m = number(g.m) ?? monthOf(g.mn ?? g.mn2 ?? g.mn3);
      if (!m || m > 12) return null;
      const year = g.year ?? g.year2 ? Number(g.year ?? g.year2) : today.y + yearOffset(g.y);
      return monthRange(year, m);
    }
    case 'monthDay': {
      const m = number(g.m) ?? monthOf(g.mn ?? g.mn2);
      const d = number(g.d ?? g.d2);
      if (!m || !d || m > 12 || d > lastDay(today.y, m)) return null;
      const n = dayNum(today.y, m, d);
      return [n, n];
    }
    case 'isoDate': {
      const y = Number(g.y), m = Number(g.m), d = Number(g.d);
      if (!(y >= 1900 && y <= 2100 && m >= 1 && m <= 12 && d >= 1 && d <= lastDay(y, m))) return null;
      const n = dayNum(y, m, d);
      return [n, n];
    }
    case 'year': {
      const y = g.year ? Number(g.year) : today.y + yearOffset(g.y);
      return [dayNum(y, 1, 1), dayNum(y, 12, 31)];
    }
    case 'season': {
      const s = SEASONS[(g.s ?? '').toLowerCase()];
      if (!s) return null;
      const y = today.y + yearOffset(g.y);
      return [monthRange(y, s[0])[0], monthRange(y, s[1])[1]];
    }
    case 'dayOfMonth': {
      const d = number(g.d);
      if (!d || d > lastDay(today.y, today.m)) return null;
      const n = dayNum(today.y, today.m, d);
      return [n, n];
    }
    // "最近有什么安排" looks ahead as well as back.
    case 'lastNDays': return [today.n - off, plans ? today.n + off : today.n];
    case 'ago': {
      const n = number(g.n);
      const u = (g.u ?? '').toLowerCase();
      if (n === null) return null;
      if (u === '天' || u === 'day') return [today.n - Math.ceil(n), today.n - Math.floor(n)];
      if (/周|星期|礼拜|week/.test(u)) { const c = today.n - Math.round(n * 7); return [c - 3, c + 3]; }
      if (/月|month/.test(u)) { const c = today.n - Math.round(n * 30); return [c - 15, c + 15]; }
      if (/年|year/.test(u)) { const c = today.n - Math.round(n * 365); return [c - 182, c + 182]; }
      return null;
    }
    case 'holiday': {
      const h = holidayOf(g.h ?? g.h2 ?? '');
      if (!h) return null;
      const at = (y: number): [number, number] => {
        if (h === 'thanksgiving') { const first = dayNum(y, 11, 1); const thu = first + ((3 - weekdayOfDay(first) + 7) % 7) + 21; return [thu, thu]; }
        return [dayNum(y, h[0], h[1]), dayNum(y, h[0], h[2])];
      };
      if (g.y) return at(today.y + yearOffset(g.y));
      // No year word: the nearest occurrence, before or after today.
      const dist = ([a, b]: [number, number]) => (today.n < a ? a - today.n : today.n > b ? today.n - b : 0);
      return [at(today.y - 1), at(today.y), at(today.y + 1)].sort((x, y) => dist(x) - dist(y))[0]!;
    }
    default: return null;
  }
}

/** [month, first day, last day], or Thanksgiving (the fourth Thursday of November). */
function holidayOf(name: string): [number, number, number] | 'thanksgiving' | null {
  const n = name.toLowerCase().replace(/[’']/g, '').replace(/\s+/g, ' ');
  if (n === 'thanksgiving') return 'thanksgiving';
  if (n === '元旦' || n === 'new years' || n === 'new years day') return [1, 1, 1];
  if (n === '情人节' || n.startsWith('valentine')) return [2, 14, 14];
  if (n === '劳动节' || n === '五一') return [5, 1, 5];
  if (n.startsWith('国庆')) return [10, 1, 7];
  if (n === '万圣节' || n === 'halloween') return [10, 31, 31];
  if (n === '平安夜' || n === 'christmas eve') return [12, 24, 24];
  if (n.startsWith('圣诞') || n === 'christmas' || n === 'xmas') return [12, 25, 25];
  if (n === '跨年' || n === 'new years eve') return [12, 31, 31];
  return null;
}

/**
 * Classifies one user turn: a resolved range (a), a "when" question (b), a plans question (c), or none (d).
 * `ts` is the turn's Unix seconds; dates are local to `timezone`.
 */
/** Very long turns (a pasted log) are scanned only at the head and the tail, where a question to the assistant sits. */
export const CUE_SCAN_CHARS = 2000;

export function detectTimeCue(text: string, ts: number, timezone: string, rules: readonly CueRule[] = CUE_RULES): TimeCue {
  const t = text.normalize('NFKC');
  const windows: Array<[number, number]> = t.length <= 2 * CUE_SCAN_CHARS
    ? [[0, t.length]]
    : [[0, CUE_SCAN_CHARS], [t.length - CUE_SCAN_CHARS, t.length]];
  const asked = windows.some(([a, b]) => asks(t.slice(a, b)));
  const p = localParts(ts, timezone);
  const today: Today = { n: dayNum(p.year, p.month, p.day), y: p.year, m: p.month, d: p.day };
  const hits: { rule: CueRule; index: number; end: number; groups: Record<string, string | undefined> }[] = [];
  for (const [a, b] of windows) {
    const part = t.slice(a, b);
    for (const rule of rules) {
      for (const m of part.matchAll(rule.pattern)) hits.push({ rule, index: a + m.index, end: a + m.index + m[0].length, groups: m.groups ?? {} });
    }
  }
  // A shorter match inside a longer one of another rule ("上周" inside "上周末") is not a cue of its own. One sort and
  // one sweep: a hit is dropped when an earlier-starting (or same-start, longer) hit already reaches its end.
  hits.sort((x, y) => x.index - y.index || y.end - x.end);
  const kept: typeof hits = [];
  let reach = -1;
  let reachStart = -1;
  for (const h of hits) {
    const covered = reach > h.end || (reach === h.end && reachStart < h.index);
    if (!covered) kept.push(h);
    if (h.end > reach) { reach = h.end; reachStart = h.index; }
  }
  const plansAsked = kept.some((h) => h.rule.kind === 'plans' && (!h.rule.ask || asked));
  const counts = (h: (typeof kept)[number]) => (h.rule.kind === 'range' ? asked || plansAsked : !h.rule.ask || asked);
  const live = kept.filter(counts).sort((a, b) => a.index - b.index);
  if (!live.length) return { kind: 'none' };
  const spans = live.map((h): [number, number] => [h.index, h.end]);
  for (const h of live) {
    if (h.rule.kind !== 'range') continue;
    const r = resolveRange(h.rule, h.groups, today, plansAsked);
    if (r) return { kind: 'range', from: isoOf(r[0]), to: isoOf(r[1]), ruleId: h.rule.id, plans: plansAsked, spans };
  }
  const when = live.find((h) => h.rule.kind === 'when');
  if (when) return { kind: 'when', ruleId: when.rule.id, spans };
  const plans = live.find((h) => h.rule.kind === 'plans');
  if (plans) return { kind: 'plans', ruleId: plans.rule.id, spans };
  return { kind: 'none' };
}

/** The turn text with the cue phrases blanked out, so "什么时候" or "next month" never counts as content. */
export function withoutCues(text: string, cue: TimeCue): string {
  if (cue.kind === 'none') return text;
  const t = text.normalize('NFKC');
  let out = '';
  let at = 0;
  for (const [a, b] of [...cue.spans].sort((x, y) => x[0] - y[0])) {
    if (a < at) continue;
    out += t.slice(at, a) + ' ';
    at = b;
  }
  return out + t.slice(at);
}

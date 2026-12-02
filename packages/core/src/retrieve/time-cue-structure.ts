import { dayOf, isoOf } from './time.ts';
import { analyzeTimeExpressions, resolveTimeExpressions, type ResolvedTime } from './time-expressions.ts';

type Span = [number, number];
export type CueKind = 'range' | 'when' | 'plans';
export type TimeCue =
  | { kind: 'range'; from: string; to: string; ranges?: [string, string][]; ruleId: string; plans: boolean; spans: Span[] }
  | { kind: 'when' | 'plans'; ruleId: string; spans: Span[] }
  | { kind: 'none' };

const ZH_SCHEDULE = /安排|计划|打算|日程|行程|待办|(?:有(?:没(?:有)?)?|没(?:有)?)空|忙|有约|约了|有事|事情|要做|要办|会议|开会/u;
const EN_SCHEDULE = /\b(?:schedule[ds]?|plans?|planned|free|busy|appointments?|meetings?|calendar|due|agenda|up to|going on|on my plate|(?:have|got|anything|what(?:['’]s|\s+is))\s+on)\b/iu;

// General schedule heads are cue words. Topic nouns such as "appointment" and "开会" can retrieve a row.
const SCHEDULE_HEADS = /安排|计划|打算|日程|行程|待办|\b(?:schedule[ds]?|plans?|planned|calendar|agenda|up to|going on|on my plate|(?:have|got|anything|what(?:['’]s|\s+is))\s+on)\b/giu;
const SCHEDULE_FRAGMENT = /^(?:(?:[我你您他她它]们?)?的(?:(?:行程|日程)(?:安排|计划)?|安排|计划|打算|待办)|(?:['’]s|my|our|your|his|her|their)\s+(?:schedule|plans?|calendar|agenda|appointments?|meetings?))$/iu;

// Question particles, wh words, A-not-A and imperative request verbs. Indefinite and free-choice wh forms
// ("没什么", "什么时候都") do not make a declaration a question.
const ZH_PARTICLE = /(?:[吗呢]|(?<![什那这怎多])么)(?:\s*\p{P}*\s*)$/u;
const ZH_QUESTION = /有没|是否|(?<![没无不])(?:什么(?![都也])|啥(?![都也])|干嘛|哪(?![怕都也])|多少|怎么|谁(?![都也])|几(?:次|年))/u;
// A declarative predicate of uncertainty can take an embedded question as its complement.
const ZH_EMBEDDED = /^(?:(?:我|他|她|它)(?:们)?(?:还|也|仍|尚)?)?(?:不(?:知道|确定|清楚|记得)|没(?:有)?(?:说清楚|想好|弄清楚|确定))/u;
const ZH_ALTERNATIVE = /([\p{Script=Han}]{1,2})(?:不|没)\1/u;
const ZH_FREE_CHOICE = /[都也](?:行|好|可以|无所谓|没(?:有)?(?:问题|关系)|一样|随便)[吧啊。!\s]*$/u;
const ZH_REQUEST = /^(?:请|麻烦|能否|可以|请你|你能)?\s*(?:帮我|告诉我|提醒我|查一下|看看|说说|查查)|(?:你(?:还)?记得)/u;
const EN_AUX = "(?:am|are|is|was|were|do|does|did|have|has|had|can|could|will|would|shall|should|may|might|must)";
const EN_SUBJECT = '(?:I|we|you|he|she|they|it|there|(?:the|this|that|my|our|your|his|her|their)\\s+\\p{L}+(?=\\s+\\S))';
// Inversion needs a subject. A calendar phrase followed by "was hot" is a declaration.
const EN_INVERSION = new RegExp(`^${EN_AUX}(?:n['’]t)?\\s+${EN_SUBJECT}\\b`, 'iu');
const EN_AUX_HEAD = new RegExp(`^${EN_AUX}(?:n['’]t)?\\b`, 'iu');
const EN_QUESTION = /^(?:what|which|where|who|whose|whom|why|how|any|anything)\b/iu;
const EN_REQUEST = /^(?:please\s+)?(?:tell|remind|show|give)\s+(?:me|us)\b|^(?:please\s+)?(?:check|look\s+up|find\s+out)\b/iu;

// A schedule word needs a topic or retrieval frame. A governed object in a procedure,
// definition or generic infinitive cannot supply that frame.
const ZH_SCHEDULE_TOPIC = /(?:[我你您他她它]们?的|有(?:没(?:有)?)?|没(?:有)?|查|看|列出|告诉我)(?:什么|啥|哪些?|几个?|多少|无|一个?|别的|其他|要紧的|新的|下一项)?(?:安排|计划|打算|日程|行程|待办|约|空|事|要做|要办|会议)|(?:计划|打算|安排|约)(?:了|的是|要)?(?:什么|啥|哪些?|谁)|(?:有|没)(?:没|有)?空|忙(?:不忙|[吗呢么?？]|$)|(?:安排|计划|打算|日程|行程|待办)(?:有哪些?|是什么|了?[吗呢么]|[?？]|$)/u;
const ZH_SCHEDULE_OBJECT = /(?:怎么|如何|帮我|教我|请你|能否|可以)(?:给我|帮我|自己|先|来|去)?(?:做|制作|写|制定|拟|设计|编|画|解释|取消|改|创建|生成)(?=[\p{Script=Han}]*?(?:安排|计划|日程|行程|待办|会议))/u;
const EN_SCHEDULE_TOPIC = /\b(?:any(?:thing)?|my|our|your|his|her|their)\b|^(?:what|which)\b|^how(?:['’]s|\s+is)\b|\b(?:am|are|is|was|were)\s+(?:I|we|you|he|she|they)\s+(?:(?:still|already|currently)\s+)?(?:busy|free)\b|\b(?:do|does|did)\s+(?:I|we|you|he|she|they)\s+(?:have|need to attend)\b|\b(?:check|show|look\s+up|tell\s+(?:me|us)\s+about)\b/iu;
const EN_DEFINITION = /^what(?:['’]s|\s+is)\s+(?:a|an)\b/iu;
const EN_PROCEDURE_HEAD = `(?:(?:how|what)\\s+(?:${EN_AUX}|to)\\b|(?:can|could|will|would|should)\\s+${EN_SUBJECT}\\b|is\\s+it\\s+[\\p{L}\\s]+?\\bto\\b)`;
const EN_PROCEDURE_ACTION = '(?:make|write|create|build|explain|cancel|design|draw)';
const EN_PROCEDURE = new RegExp(`^(?:${EN_PROCEDURE_HEAD}[^?]*?\\b(?:do|${EN_PROCEDURE_ACTION})|(?:please\\s+)?(?:help\\s+(?:me|us)(?:\\s+to)?\\s+)?${EN_PROCEDURE_ACTION})\\b`, 'iu');

function isScheduleTopic(clause: string): boolean {
  const head = clause.trimStart();
  if (ZH_SCHEDULE.test(head) && (ZH_SCHEDULE_TOPIC.test(head) || SCHEDULE_FRAGMENT.test(head.trimEnd())) &&
    !ZH_SCHEDULE_OBJECT.test(head)) return true;
  const word = EN_SCHEDULE.exec(head);
  if (!word || EN_DEFINITION.test(head) || (!EN_SCHEDULE_TOPIC.test(head) && !SCHEDULE_FRAGMENT.test(head.trimEnd()))) return false;
  const governing = EN_PROCEDURE.exec(head);
  return !governing || word.index < governing[0].length;
}

// Open slots specify the missing calendar field or measure. A bare English "when" needs inversion,
// a question fragment, or a request governor. A duration slot needs a relation to a boundary.
const ZH_POINT = /(?:(?:什么|啥)时[候侯]|何时|哪(?:一个?|个)?(?:天|年|月|日)|几(?:点(?:钟)?|月份?|号|时)|(?:周|星期|礼拜)几)(?![都也钟份])/gu;
const ZH_ANAPHOR = /(?:上|最后|第一)次/gu;
const ZH_DURATION_UNIT = '(?:秒(?:钟)?|分钟|钟头|小时|天|日|周|星期|礼拜|月|年)';
const ZH_COUNT_SLOT = `(?:几|多少)个?${ZH_DURATION_UNIT}`;
const ZH_DURATION_SLOT = `(?:多久|多长(?:的)?时间|${ZH_COUNT_SLOT})`;
const ZH_DURATION = new RegExp(`(?:还有|还剩|剩下|隔了|过了|了)${ZH_DURATION_SLOT}|过(?:多久|多长时间)|${ZH_DURATION_SLOT}(?:[以之]?[前后]|没(?:有)?|了|还剩|过去)`, 'gu');
const ZH_BOUNDARY = /(?:距(?:离)?|离)(?=\p{Script=Han})/u;
const ZH_MEASURE = new RegExp(ZH_DURATION_SLOT, 'gu');
const EN_WHEN = new RegExp(`\\b(?:since\\s+)?(?:when|wen)(?:['’](?:s|d|re|ll)\\b|(?=\\s+(?:(?:exactly|roughly|approximately)\\s+)?${EN_AUX}\\b)|(?=\\s*(?:[?]|$)))`, 'giu');
const EN_EMBEDDED_WHEN = /\b(?:when|wen(?=\s+\p{L}+\s+\p{L}))\b/giu;
const EN_OPEN = /\b(?:(?:on|at|in)\s+)?(?:what|which)\s+(?:date|day|year|month|week|weekend|hour|time(?:\s+of\s+(?:day|year))?)\b|\bwhat(?:['’]s|\s+is)\s+the\s+(?:time|date)\b|\b(?:the\s+)?(?:last|first)\s+time(?=\s+(?:I|we|you|he|she|they)\b)/giu;
const EN_REQUEST_GOVERNOR = /\b(check|tell|remind|show|remember|find\s+out)\b/iu;
const EN_DURATION_UNIT = '(?:seconds?|minutes?|hours?|(?:(?:work|week)?day|night|weekend|week|fortnight|month|season|year)s?)';
const EN_COUNT_SLOT = `how\\s+many\\s+(?:(?:more|whole|business|working|calendar)\\s+)*${EN_DURATION_UNIT}`;
const EN_LENGTH_SLOT = 'how\\s+(?:long|much\\s+time)';
const EN_DURATION = new RegExp(`\\b(?:${EN_COUNT_SLOT}|${EN_LENGTH_SLOT})\\b`, 'giu');
const EN_DURATION_RELATION = /\b(?:until|till|til|since|before|after|away|off|left|ago|elapsed|pass(?:ed|es)?|remaining|remain(?:s|ed)?|to\s+go)\b/iu;
const EN_DURATION_PERFECT = /^\s+(?:has|have|had)\b/iu;
const EN_DISTANCE_OR_SOON = new RegExp(`\\bhow\\s+(?:far\\s+(?:away|off)|soon(?=\\s+(?:${EN_AUX}|before|after|until|till)\\b))\\b`, 'giu');
const EN_COUNTDOWN = /\bcountdown\b/iu;
const EN_COUNTDOWN_QUESTION = new RegExp(`^\\s*${EN_COUNT_SLOT}\\b`, 'iu');

function slots(clause: string, request: boolean): Span[] {
  const matchers = [ZH_POINT, ZH_ANAPHOR, ZH_DURATION,
    request && EN_REQUEST_GOVERNOR.test(clause) ? EN_EMBEDDED_WHEN : EN_WHEN, EN_OPEN, EN_DISTANCE_OR_SOON];
  const spans: Span[] = [];
  for (const pattern of matchers) {
    for (const hit of clause.matchAll(pattern)) {
      if (pattern === EN_WHEN && /\bwen\b/iu.test(hit[0]) && clause.slice(0, hit.index).trim()) continue;
      spans.push([hit.index, hit.index + hit[0].length]);
    }
  }
  for (const hit of clause.matchAll(EN_DURATION)) {
    const end = hit.index + hit[0].length;
    const rest = clause.slice(end);
    if (EN_DURATION_RELATION.test(rest) || EN_COUNTDOWN.test(clause) ||
      (/^how\s+long$/iu.test(hit[0]) && EN_DURATION_PERFECT.test(rest))) spans.push([hit.index, end]);
  }
  const boundary = ZH_BOUNDARY.exec(clause);
  if (boundary) {
    for (const hit of clause.matchAll(ZH_MEASURE)) {
      if (hit.index > boundary.index) spans.push([hit.index, hit.index + hit[0].length]);
    }
  }
  return spans;
}

const EN_CONTINUATION = /\s+\b(?:and|but)\s+(?=(?:(?:I|we|you|he|she|they|it)\s+(?:am|are|is|was|were|will|have|has|had|do|did)\b|(?:what|when|where|who|which|how|do|does|did|are|is|can|could|will|would|should)\b))/giu;
const ZH_CONTINUATION = /(?:但是|不过|而且|然后|可是|但(?=[我你您他她它]))/gu;
const DASH_CONTINUATION = /—\s*(?=(?:what|when|where|why|how|who|which|do|does|did|can|could|will|would|should)\b)/giu;
const PUNCTUATION = /[.!?。！？;；,，:：\r\n…]+[”’"」』）)]*/gu;
const DATE_ABBREVIATION = /\b(?:Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)$/iu;
const ADJUNCT_PREFIX = /^(?:(?:on|in|at|for|over|during|by|since|before|after|from|as of)\s+(?:the\s+)?|(?:在|到|从))?$/iu;
const ZH_METALANGUAGE = /(?:是(?:什么|啥)(?:梗|意思|含义)|是什么意思)[?!.。\s]*$/u;
const EN_CALENDAR_COUNT = new RegExp(`^${EN_COUNT_SLOT}\\s+(?:(?:(?:are|is)\\s+(?:there\\s+)?|(?:do|does)\\s+they\\s+)?(?:in|within)\\s+|(?:make\\s+up|constitute)\\s+)(?<object>.+?)\\s*[?!.]*$`, 'iu');
const EN_CALENDAR_POSSESSION = new RegExp(`^${EN_COUNT_SLOT}\\s+(?:do|does)\\s+(?<object>.+?)\\s+(?:have|contain)\\s*[?!.]*$`, 'iu');
const EN_CALENDAR_UNIT = /^(?:(?:a|an|the|one|each|every|any)\s+)?(?:(?:this|next|last|leap|common|average|typical|calendar|gregorian|solar|lunar)\s+)*(?:day|week|month|year|fortnight|quarter|season)$/iu;
const ZH_CALENDAR_COUNT = new RegExp(`^(?<object>.+?)(?:通常|一般|总共|一共)?(?:里|内)?(?:有|是|等于|包含)${ZH_COUNT_SLOT}(?:[吗呢么])?[?!.。\\s]*$`, 'u');
const ZH_CALENDAR_UNIT = /^(?:(?:每|一|这个|本|下个|上个)个?)?(?:天|日|周|星期|礼拜|月|季度|年)$/u;

function clauses(text: string): Array<{ start: number; text: string; divider: string }> {
  const parts: Array<{ start: number; text: string; divider: string }> = [];
  const boundaries = [PUNCTUATION, EN_CONTINUATION, ZH_CONTINUATION, DASH_CONTINUATION]
    .flatMap((pattern) => [...text.matchAll(pattern)]).sort((a, b) => a.index - b.index);
  let start = 0;
  for (const hit of boundaries) {
    if (hit.index < start) continue;
    const mark = hit[0];
    const end = hit.index + mark.length;
    const betweenDigits = /\d$/u.test(text.slice(0, hit.index)) && /^\d/u.test(text.slice(end));
    if ((mark === '.' || mark === ':') && betweenDigits) continue;
    if (mark === ',' && betweenDigits && /^\d{3}(?!\d)/u.test(text.slice(end))) continue;
    if (mark === '.' && DATE_ABBREVIATION.test(text.slice(0, hit.index)) && /^\s+\d/u.test(text.slice(end))) continue;
    if (mark === ',' && /^\s+\d{4}\b/u.test(text.slice(end)) && /\b\d{1,2}(?:st|nd|rd|th)?$/iu.test(text.slice(0, hit.index))) continue;
    const stop = /^[.!?。！？]/u.test(mark) ? end : hit.index;
    parts.push({ start, text: text.slice(start, stop), divider: mark });
    start = end;
  }
  parts.push({ start, text: text.slice(start), divider: '' });
  return parts;
}

export function scheduleIntent(text: string): boolean {
  return clauses(text.normalize('NFKC')).some((part) => isScheduleTopic(part.text));
}

function isCalendarCount(text: string, ts: number, timezone: string): boolean {
  const en = (EN_CALENDAR_COUNT.exec(text) ?? EN_CALENDAR_POSSESSION.exec(text))?.groups?.object;
  const zh = ZH_CALENDAR_COUNT.exec(text)?.groups?.object;
  if (!en && !zh) return false;
  if (en ? EN_CALENDAR_UNIT.test(en) : ZH_CALENDAR_UNIT.test(zh!)) return true;
  const object = en ? 'in ' + en.replace(/^the\s+/iu, '') : zh!;
  const [time] = resolveTimeExpressions(object, { ts, timezone });
  return !!time && time.span[0] === (en ? 3 : 0) && time.span[1] === object.length &&
    /^(?:day|week|weekend|month|season|year)$/u.test(time.precision);
}

function excludedQuestion(text: string): boolean {
  const head = text.trimStart();
  return ZH_METALANGUAGE.test(head) || ZH_FREE_CHOICE.test(head);
}

function form(clause: string, times: ResolvedTime[], open: Span[], request: boolean): boolean {
  const trimmed = clause.trimStart();
  const first = times[0];
  const adjunct = first && ADJUNCT_PREFIX.test(clause.slice(0, first.span[0]).trimStart());
  const afterAdjunct = adjunct ? clause.slice(first.span[1]).replace(/^[\s,，]+/u, '') : trimmed;
  const head = clause.length - afterAdjunct.length;
  const zhSlot = open.some(([start, end]) => /[\p{Script=Han}]/u.test(clause.slice(start, end)) &&
    !/^(?:上|最后|第一)次$/u.test(clause.slice(start, end)));
  const zhQuestion = ZH_PARTICLE.test(clause) ||
    (!ZH_EMBEDDED.test(trimmed) && (zhSlot || ZH_QUESTION.test(clause) || ZH_ALTERNATIVE.test(clause)));
  const enQuestion = EN_QUESTION.test(afterAdjunct) || EN_INVERSION.test(afterAdjunct) ||
    open.some(([start]) => start === head && /^[a-z]/iu.test(clause.slice(start))) ||
    (EN_COUNTDOWN.test(clause) && open.some(([start]) => EN_COUNTDOWN_QUESTION.test(clause.slice(start))));
  return clause.includes('?') || request || zhQuestion || enQuestion ||
    (adjunct && SCHEDULE_FRAGMENT.test(afterAdjunct.trimEnd())) ||
    SCHEDULE_FRAGMENT.test(trimmed.trimEnd());
}

/** Very long turns (a pasted log) are scanned at the head and tail, where a request usually sits. */
export const CUE_SCAN_CHARS = 2000;

function cueChunks(text: string): Array<{ start: number; text: string }> {
  const normalized = text.normalize('NFKC');
  return normalized.length <= 2 * CUE_SCAN_CHARS
    ? [{ start: 0, text: normalized }]
    : [{ start: 0, text: normalized.slice(0, CUE_SCAN_CHARS) },
      { start: normalized.length - CUE_SCAN_CHARS, text: normalized.slice(-CUE_SCAN_CHARS) }];
}

const MAX_TOTAL_RANGE_DAYS = 366;
const MAX_DISJOINT_RANGES = 8;

interface CueEvidence {
  first?: ResolvedTime;
  ranges: [string, string][];
  hasSlot: boolean;
  hasInvalidRange: boolean;
  hasBackgroundDate: boolean;
  plans: boolean;
  spans: Span[];
}

function evidence(): CueEvidence {
  return { ranges: [], hasSlot: false, hasInvalidRange: false, hasBackgroundDate: false, plans: false, spans: [] };
}

function addEvidence(target: CueEvidence, source: CueEvidence): void {
  target.first ??= source.first;
  for (const range of source.ranges) target.ranges.push(range);
  target.hasSlot ||= source.hasSlot;
  target.hasInvalidRange ||= source.hasInvalidRange;
  target.hasBackgroundDate ||= source.hasBackgroundDate;
  target.plans ||= source.plans;
  for (const span of source.spans) target.spans.push(span);
}

/** Merge overlapping/adjacent date windows and bound disjoint windows to prevent unbounded multi-range scans. */
function mergeRanges(raw: readonly [string, string][]): [string, string][] {
  if (!raw.length) return [];
  const sorted = raw
    .map(([from, to]): [number, number] => [dayOf(from), dayOf(to)])
    .sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged: [number, number][] = [];
  for (const [f, t] of sorted) {
    const prev = merged.at(-1);
    if (prev && f <= prev[1] + 1 && Math.max(prev[1], t) - prev[0] + 1 <= MAX_TOTAL_RANGE_DAYS) {
      prev[1] = Math.max(prev[1], t);
    } else {
      merged.push([f, t]);
    }
  }
  const out: [string, string][] = [];
  let used = 0;
  for (const [f, t] of merged) {
    if (out.length >= MAX_DISJOINT_RANGES || used >= MAX_TOTAL_RANGE_DAYS) break;
    const end = Math.min(t, f + (MAX_TOTAL_RANGE_DAYS - used) - 1);
    out.push([isoOf(f), isoOf(end)]);
    used += end - f + 1;
  }
  return out;
}

function renderCue(source: CueEvidence): TimeCue {
  const { first, hasSlot, hasInvalidRange, hasBackgroundDate, plans } = source;
  const spans = source.spans.toSorted((a, b) => a[0] - b[0] || b[1] - a[1]);
  if (first && !hasInvalidRange) {
    const merged = mergeRanges(source.ranges);
    const [from, to] = merged[0] ?? [first.from, first.to];
    return { kind: 'range', from, to, ...(merged.length > 1 && { ranges: merged }), ruleId: 'calendar', plans, spans };
  }
  const kind = plans && !hasSlot && !hasInvalidRange && !hasBackgroundDate ? 'plans' : 'when';
  return { kind, ruleId: kind === 'plans' ? 'schedule' : 'open-time', spans };
}

export function extractTimeCueStructure(text: string, ts: number, timezone: string) {
  const chunks = cueChunks(text);
  const all = evidence();
  const asking = evidence();
  const rule = evidence();
  let hasQuestion = false;
  let backgroundDate = false;
  let calendarCount = false;
  for (const chunk of chunks) {
    const parts = clauses(chunk.text);
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i]!;
      let clause = part.text;
      const next = parts[i + 1];
      if (next && /^\s*[:,—]/u.test(part.divider) && EN_COUNTDOWN.test(clause) && EN_COUNTDOWN_QUESTION.test(next.text)) {
        clause = chunk.text.slice(part.start, next.start + next.text.length);
        i++;
      }
      const count = isCalendarCount(clause.trimStart(), ts, timezone);
      calendarCount ||= count;
      let eligible = !count && !excludedQuestion(clause);
      let schedule = isScheduleTopic(clause);
      let { times, invalidRanges } = analyzeTimeExpressions(clause, { ts, timezone, schedule });
      // A detached date adjunct ("Last week, what …") belongs to the following clause.
      const last = times[0];
      if (next && /^[,，]$/u.test(part.divider) && last && ADJUNCT_PREFIX.test(clause.slice(0, last.span[0]).trimStart()) && !clause.slice(last.span[1]).trim()) {
        clause = chunk.text.slice(part.start, next.start + next.text.length);
        i++;
        const nextCount = isCalendarCount(next.text.trimStart(), ts, timezone);
        calendarCount ||= nextCount;
        eligible &&= !nextCount && !excludedQuestion(next.text);
        schedule = isScheduleTopic(next.text);
        ({ times, invalidRanges } = analyzeTimeExpressions(clause, { ts, timezone, schedule }));
      }
      const trimmed = clause.trimStart();
      const request = ZH_REQUEST.test(trimmed) || EN_REQUEST.test(trimmed) ||
        (EN_AUX_HEAD.test(trimmed) && EN_REQUEST_GOVERNOR.test(trimmed));
      const open = slots(clause, request);
      const question = form(clause, times, open, request);
      hasQuestion ||= question;
      if (!times.length && !invalidRanges.length && !open.length && !schedule) continue;
      const offset = chunk.start + part.start;
      const spans = [...times.map((time): Span => [offset + time.span[0], offset + time.span[1]]),
        ...invalidRanges.map(([a, b]): Span => [offset + a, offset + b]),
        ...open.map(([a, b]): Span => [offset + a, offset + b])];
      if (schedule) {
        for (const hit of clause.matchAll(SCHEDULE_HEADS)) spans.push([offset + hit.index, offset + hit.index + hit[0].length]);
      }
      const found = {
        first: times[0], ranges: times.map((t): [string, string] => [t.from, t.to]),
        hasSlot: open.length > 0, hasInvalidRange: invalidRanges.length > 0,
        hasBackgroundDate: question && backgroundDate, plans: schedule, spans,
      };
      addEvidence(all, found);
      if (question) {
        addEvidence(asking, found);
        if (eligible) addEvidence(rule, found);
      } else {
        backgroundDate ||= times.length > 0;
      }
    }
  }
  return { chunks, all, asking, rule, hasQuestion, calendarCount };
}

export type TimeCueStructure = ReturnType<typeof extractTimeCueStructure>;

/** Prefer ranges and spans in the asking clause so background dates stay available for lexical matching. */
export function learnedTimeCue({ all, asking, hasQuestion }: TimeCueStructure): TimeCue {
  return renderCue(hasQuestion ? asking : all);
}

export function ruleTimeCue({ rule }: TimeCueStructure): TimeCue {
  if (!rule.first && !rule.hasSlot && !rule.hasInvalidRange && !rule.plans) return { kind: 'none' };
  return renderCue(rule);
}

/** Blank out cue spans before lexical matching. Untouched text keeps its original bytes. */
export function withoutCues(text: string, cue: TimeCue): string {
  if (cue.kind === 'none') return text;
  const normalized = text.normalize('NFKC');
  let out = '';
  let at = 0;
  for (const [start, end] of cue.spans) {
    if (start >= at) out += normalized.slice(at, start) + ' ';
    at = Math.max(at, end);
  }
  return out + normalized.slice(at);
}

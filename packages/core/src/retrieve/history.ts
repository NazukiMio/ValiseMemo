import type { ItemRow } from '../store/items.ts';
import { canRead } from '../iam/policy.ts';
import { MAIN } from '../iam/builtin.ts';
import { analyze, coverage, topicMatch, type Analysis } from './tokenize.ts';

const CHANGE_BEFORE = /(?:在)?(?:改[到成为]|调整到|变成)[^，,。!?？]{1,24}?(?:之前|以前)|(?:在)?(?:(?:最近一次|上一次|这次|上次)(?:的)?)?(?:改(?:期|动)?|变更|更改|调整|修改|更新)(?:之前|以前|前)|\bbefore (?:the (?:last |latest |most recent )?(?:change|update|switch)|(?:i|we) (?:changed|switched|moved)(?: it| to (?:the )?(?:current|new) [\p{L} ]+)?)/iu;
const PAST = /(?:以前|之前|从前|原先|此前|先前|原来|上一(?:版|次变更|个|任|份)|旧版)|\b(?:previous(?:ly)?|prior|former(?:ly)?|used to)\b/iu;
const QUESTION = /(?:哪|什么|啥|怎么|怎样|多少|几[点时天日周次]|周几|星期几|礼拜几|是否|是不是|吗)|^(?:(?:please\s+)?(?:(?:(?:can|could|would) you )?(?:tell|remind) me|do you (?:remember|know))\s+)?(?:what|when|where|which|who|how|was|were|did)\b/iu;
const NONFACT_QUESTION = /你觉得|(?:有什么|给个)(?:建议|意见)|\b(?:recommend|do you think)\b/iu;
const PRESENT = /(?:现在|目前|如今|现行|今天|今日)|\b(?:current(?:ly)?|today|now)\b/iu;
const COMPARE = /分别|(?:以前|之前|原先|原来|旧版)\s*(?:和|与|及|以及)\s*(?:现在|目前|现行)|(?:现在|目前|现行)\s*(?:和|与|及|以及)\s*(?:以前|之前|原先|原来|旧版)|\b(?:previous|prior|former|current) and (?:the )?(?:previous|prior|former|current)\b/iu;
const DISQUALIFIED = [
  /如果|假如|假设|要是|倘若|\b(?:if|hypothetical(?:ly)?|suppos(?:e|ing)|would have)\b/iu,
  /不(?:是(?:在)?问|问|想(?:知道|问)|[要用必](?:问|回答|提|说|告诉))|没(?:有)?问|别(?:问|回答|提|说|告诉)|无需(?:回答|提|说|告诉)|并非(?:在)?问|(?:而非|而不是|只问现在).*(?:以前|之前|原先|旧版)|\b(?:not ask(?:ing)?|(?:do not|don['’]t|no need to) (?:tell|mention|answer)|(?:not|rather than) (?:the )?(?:previous|prior|former))\b/iu,
  /上上|前前|最初|更早|历次|所有版本|前.{0,3}(?:两|三|四|五|多|[2-9])(?:次|版)|(?:\d{2,4}\s*年|[一二三四五六七八九十\d]{1,3}\s*月|\d{4}[-/.]\d{1,2}|\d{1,2}\/\d{1,2}|上(?:个)?(?:周|星期|礼拜|月)|昨[天日]|前[天日]|去年|前年|大前年|[一二两三四五六七八九十几\d]+(?:天|周|月|年)前)/u,
  /\b(?:first|earlier than|even earlier|all (?:previous |past )?(?:versions|changes)|(?:previous|prior|last) (?:two|three|several|\d+|week|month|year|monday|tuesday|wednesday|thursday|friday|saturday|sunday)|\d+ (?:days?|weeks?|months?|years?) ago|(?:in|on) \d{4})\b/iu,
];
const WITHDRAWAL = /算了|撤回(?:刚才的)?(?:问题|提问)|(?:不[用必要]|别)(?:再)?回答|(?:不(?:是(?:在)?问|问|想知道)|并非(?:在)?问)(?:以前|之前|原先|上一版)|\b(?:never mind|scratch that|forget I asked|ignore (?:that|my) question|no need to answer)\b/iu;
const FOLLOW_UP = /^(?:我?(?:问|想问|说|指)的是|(?:是|指)?(?:大前年|前年|去年|上上|前[两三四五多\d]+次)|\bI (?:mean|meant|was asking about)\b)/iu;
const QUOTED_QUESTION = /[“「『"].*(?:以前|之前|原来|previous|prior).*[”」』"]/iu;

const WEEKDAY_QUESTION = /哪(?:一)?[天日]|(?:星期|礼拜|周)几(?!点|时)|\b(?:which|what) (?:day|weekday)\b/iu;
const CLOCK_QUESTION = /几(?:点钟?|时)|什么(?:时间|钟点)|\b(?:which|what) time\b/iu;
const QUALIFIED_QUESTION = /是否|是不是|吗|^(?:was|were|did)\b/iu;
const NAMED_ATTRIBUTE = /颜色|色值|名称|名字|姓名|称呼|地址|住址|地点|编号|号码|型号|尺寸|价格|金额|费用|容量|重量|\b(?:colou?r|name|address|location|number|model|size|price|fee|capacity|weight)\b/iu;
const ATTENDANCE = /去(?!年|除|掉|世|向)|到(?:达|场|访)|到(?=\s*[\p{L}])(?!(?:期|时|点|了|周|星期|礼拜|底))|参加|练(?:习|舞|球|跑|攀岩)|攀岩(?!馆|场|中心|店)|\b(?:go(?:es|ing)?|went|visit(?:s|ed|ing)?|attend(?:s|ed|ing)?|climb(?:s|ed)?)\b/iu;
const NEGATED_ATTENDANCE = /(?:不(?:能|会|想|再|要|用|必)?|没(?:有)?|别)\s*(?:去|到|参加|练|攀岩)|\b(?:never|not|(?:don|doesn|didn|can|couldn|won)['’]t)\s+(?:go|visit|attend|climb)\b/iu;
const ATTENDANCE_UNAVAILABLE = /(?:去|到|参加|练(?:习)?|攀岩)\s*不(?:了|成)|休馆|闭馆|停业|关门|不营业|\b(?:closed|closes|closure)\b/iu;

const RECURRING = /每\s*(?:个\s*)?(?:周|星期|礼拜|天|日)|固定|定期|通常|\b(?:weekly|daily|regularly|usually|every|each)\b/iu;
const WEEKDAY_VALUE = /(?:每\s*(?:个\s*)?)?(?:星期|礼拜|周)\s*(?:[一二三四五六天1-7]|日(?!程))(?![次个回趟\d])|\b(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday)s?\b/iu;
const PLURAL_WEEKDAY = /\b(?:mondays|tuesdays|wednesdays|thursdays|fridays|saturdays|sundays)\b/iu;
const CLOCK_VALUE = /(?:[一二两三四五六七八九十零〇]{1,3}|\d{1,2})\s*(?:点钟?|时)|\b(?:[01]?\d|2[0-3]):[0-5]\d\b|\b\d{1,2}(?::[0-5]\d)?\s*(?:am|pm)\b/iu;

// Remove conversational framing and schedule-value words before looking for the question's subject.
const TOPIC_FILLER = /(?:[请能可]?告诉我|你(?:还)?记得|帮我(?:回忆|查|看看)|我想知道|是什么|叫什么|哪(?:一)?[天日个]|周几|星期几|礼拜几|多少|什么(?:时候|时间)?|怎么|怎样|是啥|几[点时天日次]|(?:分别|当时|现在|目前|现行|如今)|每(?:个)?(?:星期|礼拜|周)|(?:星期|礼拜|周)[一二三四五六七日天1-7]|早上|上午|中午|下午|晚上|来着|用户|我的|我是|我|去|是|吗|呢|[和与及])|\b(?:please|can|could|would|tell|remind|remember|know|which|who|am|current(?:ly)?|now|respectively|each|every|weekly|days?|morning|afternoon|evening|night|go|going|went|monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/giu;

interface HistoryTopic {
  text: Analysis;
  phrases: Analysis[];
  value: 'weekday' | 'clock' | Analysis;
  attendance: boolean;
}

function isPastFrame(clause: string): boolean {
  return (CHANGE_BEFORE.exec(clause) ?? PAST.exec(clause))?.[0] === clause;
}

/** Check the raw fact for the requested value before schedule terms are stripped for topic matching. */
export function supportsHistoryValue(topic: HistoryTopic, item: ItemRow): boolean {
  const gist = item.gist.normalize('NFKC');
  if (typeof topic.value !== 'string') return coverage(topic.value, analyze(gist)) === 1;
  const value = topic.value === 'weekday' ? WEEKDAY_VALUE : CLOCK_VALUE;
  return gist.split(/[，,。；;\n]/u).some((clause) => {
    if (!value.test(clause) || !(RECURRING.test(clause) || PLURAL_WEEKDAY.test(clause))) return false;
    // Availability is local to this claim, so a separate closure note cannot veto a real schedule.
    return !topic.attendance || (ATTENDANCE.test(clause) && !NEGATED_ATTENDANCE.test(clause) && !ATTENDANCE_UNAVAILABLE.test(clause));
  });
}

/** A single explicit history question. An earlier narrative clause cannot qualify a later question. */
export function historyTopic(query: string): HistoryTopic | null {
  const normalized = query.normalize('NFKC');
  if (WITHDRAWAL.test(normalized)) return null;
  let subject: string | null = null;
  // A period inside digits can be part of a specific date.
  for (const sentence of normalized.split(/[。!！？?\n]+|(?<!\d)\.|\.(?!\d)/u)) {
    if (QUOTED_QUESTION.test(sentence)) continue;
    if (DISQUALIFIED.some((rule) => rule.test(sentence))) {
      // A disqualified follow-up can narrow an opening request to an unavailable version.
      if (subject !== null && (FOLLOW_UP.test(sentence.trim()) || (QUESTION.test(sentence.trim()) && PAST.test(sentence)))) return null;
      continue;
    }
    const clauses = sentence.split(/[，,；;]/u).map((part) => part.trim());
    for (const [i, clause] of clauses.entries()) {
      if (!QUESTION.test(clause) || NONFACT_QUESTION.test(clause)) continue;
      const past = CHANGE_BEFORE.exec(clause) ?? PAST.exec(clause);
      if (!past && !isPastFrame(clauses[i - 1] ?? '') && !isPastFrame(clauses[i + 1] ?? '')) continue;
      const focused = past ? `${clause.slice(0, past.index)} ${clause.slice(past.index + past[0].length)}` : clause;
      const present = PRESENT.exec(focused);
      // A past mention followed by a present-only question does not request a past value.
      if (present && !COMPARE.test(clause) && (
        !past || past.index > present.index || !QUESTION.test(focused.slice(0, present.index))
      )) continue;
      // A second history question does not identify one requested past value.
      if (subject !== null) return null;
      subject = focused;
    }
  }
  if (subject === null) return null;
  const qualified = QUALIFIED_QUESTION.test(subject);
  const weekday = WEEKDAY_QUESTION.test(subject) || (qualified && WEEKDAY_VALUE.test(subject));
  const clock = CLOCK_QUESTION.test(subject) || (qualified && CLOCK_VALUE.test(subject));
  if (weekday && clock) return null;
  const named = NAMED_ATTRIBUTE.exec(subject)?.[0];
  const value = weekday ? 'weekday' : clock ? 'clock' : named ? analyze(named) : null;
  if (!value) return null; // A venue or name alone cannot identify what changed.
  const attendance = typeof value === 'string' && ATTENDANCE.test(subject);
  if (weekday) subject = subject.replace(WEEKDAY_QUESTION, ' ').replace(WEEKDAY_VALUE, ' ');
  if (clock) subject = subject.replace(CLOCK_QUESTION, ' ').replace(CLOCK_VALUE, ' ');
  subject = subject.replace(TOPIC_FILLER, ' ');
  const text = analyze(subject);
  const phrases = [...subject.matchAll(/[\p{Script=Han}]+|[\p{L}\p{N}]+/gu)]
    .map((part) => analyze(part[0])).filter((analysis) => analysis.terms.length > 0);
  return text.terms.length ? { text, phrases, value, attendance } : null;
}

/** Only a uniquely matching current public fact can identify a predecessor. */
export function historyAnchor(rows: ItemRow[], topic: HistoryTopic, threshold: number, now: number,
  readable: (item: ItemRow) => boolean = (item) => canRead(MAIN, item, { surface: 'history' })): ItemRow | null {
  let match: ItemRow | null = null;
  for (const item of rows) {
    if (item.kind !== 'fact' || item.suppressed || item.parent_id !== null || !readable(item)) continue;
    if (item.valid_from_ts !== null && item.valid_from_ts > now) continue;
    if (!supportsHistoryValue(topic, item)) continue;
    const text = analyze(item.gist.replace(TOPIC_FILLER, ' '));
    // Ground each phrase in this fact, so a shared venue cannot hide an unrelated requested detail.
    if (!topic.phrases.every((phrase) => coverage(phrase, text) >= 0.75)) continue;
    // A short, exact topic such as 攀岩 is enough
    // only when it identifies one fact across the whole set, including facts with no version link.
    if (!(topicMatch(topic.text, text, threshold) || (topic.text.terms.length === 1 && coverage(topic.text, text) === 1))) continue;
    if (match) return null;
    match = item;
  }
  return match;
}

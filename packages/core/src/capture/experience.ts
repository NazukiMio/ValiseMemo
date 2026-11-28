import { redact } from './redact.ts';
import type { Db } from '../store/db.ts';
import type { RecordRow } from '../store/records.ts';

/** The old database requires a partition even though experience memory uses one shared stream. */
export const EXPERIENCE_PARTITION = 'user';

const TEMPORARY = /下(?:周|星期|礼拜|个(?:星期|月|任务|项目))|明(?:天|晚)|后天|(?:周|星期|礼拜)末这次|(?<!\d)\d{1,2}月\d{1,2}[日号]|\b(?:next (?:week|month|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday|Monday)|tomorrow)\b|仅限(?:本次|这次|本周|下周|这周|今天|本月|本任务|此刻)|仅这|只(?:在|限|有)?(?:这次|这回|今天|本次|本周|这周|这个(?:任务|项目))|这(?:次|回|一回|周|个月|一单|一趟|一场|个(?:任务|项目))|本(?:次|周|月|任务|项目)|今(?:天|晚)|临时|暂时|例外|(?:仅|只)此一次|\b(?:this (?:time|week|month|task|project|trip|one)|today|tonight|temporar(?:y|ily)|one[- ]off|just this|for now|only this|an exception)\b/iu;
const ENDURING = /以后|今后|往后|从今|从现在|之后(?:都|每|就)|一直|长期|永久|平时|通常|每(?:天|次|周|个星期|星期|个月)|固定|(?:周[一二三四五六日天]|星期[一二三四五六日天])都|\b(?:from now on|going forward|always|every|regular(?:ly)?|permanent(?:ly)?|henceforth|no longer|onwards)\b/iu;
const CHANGE = /不对|错了|记错|记岔|弄错|搞错|说错|^不是|更正|纠正|改(?:成|到|为|期|用)|换(?:成|到|用)|更新|挪到|变成|搬到|不再|别再|不要再|\b(?:actually|correction|wrong|instead|changed? (?:it )?to|switch(?:ed)? to|moved? to|replace|stop|no longer)\b/iu;
const FORGET = /(?:忘(?:掉|记|了)|(?:删(?:掉|除)|清(?:除|掉|空)|抹掉).{0,20}(?:记忆|记录|存的)|(?:记忆|记录).{0,8}(?:删(?:掉|除)|清除|抹掉)|不要再记|不用再记)|\b(?:forget|(?:delete|remove|erase|clear).{0,30}(?:memory|record)|stop remembering)\b/iu;
const NON_REQUEST = /(?:能|可以|可不可以|能不能)否?$|^(?:如果|假设|假如|要是|倘若|想象|设想|举例|请问|你说的是|我没说|我没有说|别忘|不要忘)|\b(?:if I (?:asked|said)|I didn['’]t (?:ask|say)|(?:do not|don['’]t|never) forget|what if)\b/iu;
const FORGET_OPENER = /(?:(?:[哎哦]?对了|顺便|另外|那个)[，,\s]*)*/u;
const FORGET_COMMAND = new RegExp(
  `^(?:${FORGET_OPENER.source})(?:(?:请|麻烦|能不能|可不可以|可以|我(?:想|希望)(?:请|让)?你)\\s*)*(?:你|帮我|替我)?\\s*(?:忘(?:掉|记(?!了))|忘了(?:这|那)个?记忆|(?:把|将).{1,120}?(?:忘(?:掉|记|了)|彻底删除|永久删除|物理删除|删掉|删除|清除)|(?:(?:彻底|永久|物理)\\s*)?(?:删(?:掉|除)|清(?:除|掉|空)|抹掉)|(?:别|不要|不用)再记)` +
  `|^(?:${FORGET_OPENER.source})(?:之前|刚才|以前).{1,80}?(?:可以|能)?\\s*(?:忘(?:掉|记(?!了))|删(?:掉|除)|清除)` +
  `|^(?:(?:please|can you|could you|would you|I (?:want|need|would like) you to)\\s+)*(?:forget|delete|remove|erase|clear|stop remembering)\\b`,
  'iu',
);
const REPORTED_FORGET = /(?<![帮让要请替给])我(?:自己)?忘记|(?<![帮让要请替给])(?:我|他|她|他们)(?:刚才|已经|早就)?忘掉|(?:说|问|写|举例|引用|翻译).{0,8}[“「『"]|^[“「『"]|\b(?:I|he|she|they|we) (?:would |might )?forget\b/iu;
const DURABLE_START = /(?:从|自)?(?:下周|下星期|下个(?:月|星期)|明天|后天)(?:起|开始)|\b(?:starting|from) (?:next week|next month|tomorrow)\b/i;
const BOUNDED_START = /为期|仅限|只(?:持续|限)|(?:only|for)\s+(?:one|two|three|\d+) (?:day|week|month)/iu;
const BARE_CORRECTION = /^\s*(?:不对|错了|记错了|记岔了|你(?:记|说|弄|搞)错了|不是(?:这样|这个)?|no\b|actually\b|that['’]s wrong\b)/iu;
const NEGATIVE_CORRECTION = /不是|不(?:在|是)那|不再|没有|记(?:错|岔)|不要(?:再)?(?:按|用|照)|别(?:再)?(?:按|用|照)|\b(?:not|never|wrong|no longer)\b/iu;
const REMEMBER_VERB = /(?:记住(?!了)|记下(?!了)|记一下|记得留着|记在记忆里|(?:please\s+)?remember\b(?:\s+(?:that|to)\b)?|(?:please\s+)?save (?:this|the following))/iu;
const REMEMBER_COMMAND = new RegExp(
  `^\\s*(?:(?:[哎哦]?对了|顺便|另外)[，,\\s]*)*(?:(?:请|麻烦|你|帮我|替我)\\s*)*(?:(?:长期|以后|今后|一直(?:都)?)\\s*)*${REMEMBER_VERB.source}\\s*[，,:：\\s]*([^。！？!?\\n]+)[。！!]?\\s*$`,
  'iu',
);
const REMEMBER_CLAUSE = new RegExp(
  `(?:^|[，,;；\\s])((?:(?:[哎哦]?对了|顺便|另外|还有|而且|然后)[，,\\s]*)*(?:(?:请|麻烦|你|帮我|替我)\\s*)*(?:(?:长期|以后|今后|一直(?:都)?)\\s*)*${REMEMBER_VERB.source}\\s*[，,:：\\s]*([^。！？!?\\n]+))[。！!]?\\s*$`,
  'iu',
);
const REMEMBER_OWN_TASK = /^(?:只|仅)(?:在|当)我(?:自己)?(?:问起|询问|主动提起|提到)(?:我)?(?:自己(?:的事)?|本人的事)(?:时|的时候)(?:才|再)?(?:用|提|使用|提起|引用)[，,:：\s]+/u;
const PHYSICAL_FORGET = /物理删除|永久删除|彻底删除|删除(?:原始|原文|原始记录)|删掉(?:原始|原文)|删掉.{0,8}(?:原始记录|原始对话|聊天原文)|\b(?:permanently (?:delete|erase)|(?:delete|erase) (?:the )?(?:original|raw) (?:record|conversation))\b/iu;
/** C5: the user's message asks to delete (删掉, delete, remove), not only to forget: the Claude Code forget tool then previews a deletion. */
export const DELETE_ASKED = /删(?:掉|除)|清除|抹掉|\b(?:delete|remove|erase)\b/iu;
const PHYSICAL_CONFIRM = /^\s*(?:我\s*)?(?:确认|同意)[，,:：\s]*(?:按(?:上面|刚才)(?:的)?(?:预览|范围))?(?:永久|物理|彻底)?删除(?:这些(?:原始)?记录)?[。！!\s]*$|^\s*(?:I )?confirm (?:permanent |physical )?deletion[.!\s]*$/iu;
const UNCERTAIN = /可能|也许|不确定|说不准|还没决定|大概|或许|是不是|\b(?:maybe|perhaps|might|not sure|undecided|possibly)\b/iu;

export function durationOf(text: string): 'temporary' | 'enduring' | 'unknown' {
  const temporary = TEMPORARY.test(text);
  const enduring = ENDURING.test(text);
  if (temporary && DURABLE_START.test(text) && !BOUNDED_START.test(text)) return 'enduring';
  if (temporary && !enduring) return 'temporary';
  if (enduring && !temporary) return 'enduring';
  return 'unknown';
}

/** Resolve the selected span in its clause when the turn contains both enduring and temporary intent. */
export function evidenceDuration(content: string, quote: string, index = content.indexOf(quote)): 'temporary' | 'enduring' | 'unknown' {
  const end = index + quote.length;
  const boundary = /[。！？!?\n]|\.(?!\d)/gu;
  const before = [...content.slice(0, index).matchAll(boundary)].at(-1);
  const after = boundary.exec(content.slice(end));
  const sentence = content.slice(before ? before.index + before[0].length : 0,
    /[。！？!?\n.]$/u.test(quote) ? end : after ? end + after.index : undefined);
  const duration = durationOf(sentence);
  if (duration !== 'unknown') return duration;
  if (!(TEMPORARY.test(sentence) && ENDURING.test(sentence))) return 'unknown';
  const clauses = sentence.split(/[，,；;]/u).filter((part) => part.includes(quote));
  return clauses.length === 1 ? durationOf(clauses[0]!) : durationOf(quote);
}

export function correctionDuration(content: string, evidence: string): 'temporary' | 'enduring' | 'unknown' {
  if (NON_REQUEST.test(content.trim()) || UNCERTAIN.test(content) || /[？?]\s*$/.test(content)) return 'unknown';
  const duration = evidenceDuration(content, evidence);
  if (duration !== 'unknown') return duration;
  if (TEMPORARY.test(content) || !CHANGE.test(content)) return 'unknown';
  return 'enduring';
}

export function shortCorrectionRequested(content: string): boolean {
  return BARE_CORRECTION.test(content) && !NON_REQUEST.test(content.trim()) && !UNCERTAIN.test(content) && !/[？?]\s*$/u.test(content);
}

export function negativeCorrectionRequested(content: string, evidence: string): boolean {
  const clauses = content.split(/[，,。！？!?；;\n]/u).map((part) => part.trim()).filter((part) => part && !/^(?:不对|错了|记岔了|记错了)$/u.test(part));
  return clauses.length === 1 && correctionDuration(content, evidence) === 'enduring' && NEGATIVE_CORRECTION.test(evidence) &&
    !/(?:而是|改(?:成|到|为)|应该是|以后(?:是|改)|[，,；;]\s*是|\b(?:instead|rather|but it['’]s)\b)/iu.test(content);
}

/** A standalone or conversational-clause explicit owner request. The same check is used for the model-facing tool. */
export function detectExperienceRemember(text: string): { evidence: string; memory: string; private?: true } | null {
  const full = redact(text.trim()).text;
  if (NON_REQUEST.test(full) || UNCERTAIN.test(full) || /[？?]$/u.test(full)) return null;
  const direct = REMEMBER_COMMAND.exec(full);
  const clause = direct ? null : REMEMBER_CLAUSE.exec(full);
  const evidence = direct ? full : clause?.[1]?.replace(/^[，,;；\s]+/u, '').trim();
  const body = (direct?.[1] ?? clause?.[2])?.trim();
  const privateUsage = body && REMEMBER_OWN_TASK.test(body);
  const memory = body?.replace(REMEMBER_OWN_TASK, '').trim().replace(/[,，;；:\s]+$/u, '');
  if (!evidence || !memory || !evidence.includes(memory)) return null;
  if (evidenceDuration(evidence, memory) === 'temporary') return null;
  return { evidence, memory, ...(privateUsage && { private: true as const }) };
}

export function physicalForgetRequested(content: string, evidence: string): boolean {
  return forgetRequested(content, evidence) && PHYSICAL_FORGET.test(content) && PHYSICAL_FORGET.test(evidence);
}

export function physicalForgetConfirmed(content: string, evidence: string): boolean {
  return PHYSICAL_CONFIRM.test(content) && PHYSICAL_CONFIRM.test(evidence);
}

export function forgetRequested(content: string, evidence: string): boolean {
  const text = content.trim();
  return FORGET_COMMAND.test(text) && !NON_REQUEST.test(text) && !REPORTED_FORGET.test(text) && !UNCERTAIN.test(text) &&
    FORGET.test(text) && FORGET.test(evidence) && !/(?:我|我们|他|她)忘了|(?:并非|不是|没(?:有)?)要你忘(?:掉|记)|(?:别|不要)忘(?:掉|记)|\b(?:I forgot|not asking you to forget)\b/iu.test(text);
}

/** The full source span is in the redacted ledger. Re-redact caller text before comparing. */
export function exactQuote(content: string, input: unknown, max = 1200): string | null {
  if (typeof input !== 'string' || input.length > max * 4) return null;
  const quote = redact(input.trim()).text;
  return quote && [...quote].length <= max && content.includes(quote) ? quote : null;
}

export interface ExperienceSpan {
  start: number;
  end: number;
}

type ExperienceControl = 'remembered' | 'corrected' | 'temporary' | 'forget' | 'scheduled';

type ControlledRecord = Pick<RecordRow, 'record_id' | 'content' | 'meta'>;

export function experienceControl(row: Pick<RecordRow, 'meta'>): { kind: ExperienceControl; spans: ExperienceSpan[] } | null {
  const meta = JSON.parse(row.meta ?? '{}') as { experience_control?: unknown; experience_control_spans?: ExperienceSpan[] };
  const kind = meta.experience_control;
  if (kind !== 'remembered' && kind !== 'corrected' && kind !== 'temporary' && kind !== 'forget' && kind !== 'scheduled') return null;
  return { kind, spans: meta.experience_control_spans ?? [] };
}

function quoteStarts(content: string, quote: string): number[] {
  const starts: number[] = [];
  if (!quote) return starts;
  for (let from = content.indexOf(quote); from !== -1; from = content.indexOf(quote, from + quote.length)) starts.push(from);
  return starts;
}

/** Exact copied source text may only count in an unhandled clause. Offsets use JSON's UTF-16 indices. */
export function unhandledQuoteStart(content: string, quote: string, spans: readonly ExperienceSpan[]): number | undefined {
  return quoteStarts(content, quote).find((start) => spans.every((s) => start + quote.length <= s.start || start >= s.end));
}

export function affectedExperienceClauses(content: string, quote: string): ExperienceSpan[] {
  // Include the clause around the selected words so a citation cannot omit a handled phrase by clipping it.
  const boundaries = [...content.matchAll(/[，,。！？!?；;\n]|\.(?!\d)/gu)].map((m) => m.index);
  return quoteStarts(content, quote).map((start) => ({
    start: (boundaries.findLast((point) => point < start) ?? -1) + 1,
    end: boundaries.find((point) => point >= start + quote.length - 1) ?? content.length,
  }));
}

/** Persist metadata only. The redacted source can still contribute independent statements to the batch. */
export function markExperienceControl(db: Db, record: ControlledRecord, control: ExperienceControl, quote: string): void {
  const previous = experienceControl(record);
  const kind = control === 'forget' || previous?.kind === 'forget' ? 'forget' : previous?.kind === 'corrected' ? 'corrected' : control;
  const spans = [...previous?.spans ?? []];
  for (const span of affectedExperienceClauses(record.content, quote)) {
    if (!spans.some((prior) => prior.start === span.start && prior.end === span.end)) spans.push(span);
  }
  db.prepare(`UPDATE records SET meta = json_set(coalesce(meta, '{}'), '$.experience_control', ?, '$.experience_control_spans', json(?))
    WHERE record_id = ?`).run(kind, JSON.stringify(spans), record.record_id);
  db.prepare('UPDATE staging SET compiled = 1 WHERE record_id = ?').run(record.record_id);
}

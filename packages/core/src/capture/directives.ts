// Explicit directive detection (05 §5.1), rule-based in M1.
// Same discipline as redaction: English rules are the base, every Chinese rule ships with paired
// should-match / should-not-match tests (test/capture/directives-rollover.test.ts), and a rule that also fires on ordinary
// sentences stays out until it stops doing that (M1-3 tightened yihou / jizhu / biezai / buyao / from-now-on /
// remember / dont after a probe of ordinary chat; see handoff/reports/M1-3.md). A small-model fallback can plug in later; M1 makes no calls.

import { redact } from './redact.ts';
import { clipGist, GIST_MAX_CHARS, GIST_MAX_RAW_CHARS, gistFits } from '../store/items.ts';

export interface Directive {
  /** The clause that carries the instruction, redacted, at most 120 characters. */
  directive: string;
  /** Rule name, for logs and tests. */
  rule: string;
}

/** Fallback for messages the rules are unsure about (M2+). Not called in M1. */
export type DirectiveClassifier = (text: string) => Directive | null;

interface DirectiveRule {
  name: string;
  re: RegExp;
  /** The rule does not fire when the message also matches this (M-final F9: questions, wishes, advice). */
  not?: RegExp;
}

const CLAUSE_START = String.raw`(?:^|[，,。.！!？?；;：:\s])`;
// Chinese prohibition / "from now on" rules must be about how the assistant acts, not feelings or advice:
// "不要用表情包" yes, "不要哭了" / "你别再难过了" / "你以后别熬夜" no. The verb list is that boundary.
const ACT = String.raw`(?:用(?!不着|不上|不了|完)|使用|叫|称呼|提|说(?!了)|发|问|回答|回复|推荐|提醒|加|写|带|打扰|给我|跟我|列|讲|解释|翻译|安排|改|删|总结|喊)`;

/** A question back to the assistant is not an instruction ("你觉得呢", "…吗？"). */
const QUESTION = /你觉得呢|你说呢|[吗呢][？?]?\s*$|[？?]\s*$/;
/** What may stand right before 以后: a clause start, 你 / 请 / 那, or a polite question frame. */
const YIHOU_LEAD = String.raw`${CLAUSE_START}|你|请|那|能不能|可不可以|可以`;

const RULES: DirectiveRule[] = [
  // English: imperatives addressed to the assistant. Questions and idioms are excluded.
  { name: 'from-now-on', re: /\b(?:from now on|going forward),?\s+(?:please\s+|you\s+|always\s+|never\s+|don't\s+|do not\s+)?(?:call|answer|reply|respond|use|speak|write|remind|tell|keep|start|address|talk|be)\b/i },
  { name: 'remember', re: /^\s*(?:please\s+)?remember (?:that|to)\b(?![^?]*\?\s*$)/i },
  { name: 'dont', re: /^\s*(?:please\s+)?(?:don't|do not|never)\s+(?:ever\s+)?(?:call|use|mention|say|send|remind|bring up|ask)\s+(?!it\b)\w/i },
  { name: 'always', re: /^\s*(?:please\s+)?always\s+(?:reply|answer|respond|use|call|write|start|keep)\b/i },
  { name: 'prefer', re: /\bI(?:'d| would)? prefer\b/i, not: /\bprefer\s+(?:it\s+)?if\b/i },
  { name: 'stop', re: /^\s*(?:please\s+)?stop\s+(?:calling|using|saying|sending|mentioning|asking)\b/i },
  // Chinese
  // A few words may sit between the negation and the verb ("以后别在早上提醒我"), and 少/多 limit an action.
  { name: 'yihou', re: new RegExp(String.raw`(?:${YIHOU_LEAD})以后(?:你)?(?:请|都|每次|记得|先)?(?:(?:别|不要|不用)(?:再)?[^，,。！？!?]{0,6}?|少|多)?(?:${ACT}|叫我|回答|回复|说话)|(?:${YIHOU_LEAD})以后(?:你)?(?:请)?(?:每次)?(?:都)?先(?:说|给|讲|列|写|回答|告诉)`) },
  { name: 'jizhu', re: new RegExp(String.raw`(?:${CLAUSE_START}|你|请)记住(?:[，,：:]|我)`), not: QUESTION },
  { name: 'biezai', re: new RegExp(String.raw`(?:${CLAUSE_START}|你|请)别再${ACT}`) },
  // Advice about things ("不要用那个牌子的洗发水，它掉色") is not about how the assistant acts.
  { name: 'buyao', re: new RegExp(String.raw`(?:${CLAUSE_START}|你|请|回答|回复)不要(?:再)?${ACT}|(?:回答|回复|说话|消息)(?:不要|别)(?:太|那么)`), not: /牌子|品牌|它/ },
  { name: 'gengxihuan', re: /我更(?:喜欢|偏好|习惯)/, not: QUESTION },
  { name: 'correction', re: /^\s*(?:不对|错了|不是这样)(?:[，,。.！!\s]|$)/ },
];

const SENTENCE_SPLIT = /[。！？!?\n]+|(?<=[.])\s+/;

/** Returns the first directive found, or null. Only call this for source = user text. */
export function detectDirective(text: string): Directive | null {
  for (const rule of RULES) {
    if (!rule.re.test(text) || rule.not?.test(text)) continue;
    const clause = text.split(SENTENCE_SPLIT).map((s) => s.trim()).find((s) => s && rule.re.test(s)) ?? text.trim();
    return { directive: [...redact(clause).text].slice(0, 120).join(''), rule: rule.name };
  }
  return null;
}

const NEW_SESSION = [
  /^\s*(?:let'?s\s+)?(?:start over|start a new (?:chat|conversation)|change (?:the )?(?:topic|subject))\b/i,
  /^\s*new (?:topic|conversation|chat)\b/i,
  // At the start of the message only (after an optional 我们 / 咱们 / 那 / 好了，): "不想换个话题" and
  // "他总是换个话题回避我" are not requests (M-final F9c).
  /^\s*(?:(?:我们|咱们|那|好了|算了)[，,\s]*)?(?:换个话题|换一个话题|开(?:个|一个)?新(?:对话|会话|话题)|重新开始聊)/,
];

/** The user asks for a fresh conversation (05 §5.11 "明确" trigger). */
export function detectNewSessionRequest(text: string): boolean {
  return NEW_SESSION.some((re) => re.test(text));
}

// ---- the deterministic item for a staged directive the compile did not cover (moved from the v1 compile.ts) ----

const PROHIBITION_RULES = new Set(['dont', 'stop', 'biezai', 'buyao']);

/** Directive vs boundary, by the same rule that staged it: a prohibition is a boundary. */
export function directiveKind(text: string): 'directive' | 'boundary' {
  const d = detectDirective(text);
  if (!d) return 'directive';
  if (PROHIBITION_RULES.has(d.rule)) return 'boundary';
  if (d.rule === 'yihou' && /以后(?:你)?(?:请|都|每次|记得|先)?(?:别|不要|不用)/.test(text)) return 'boundary';
  if (d.rule === 'from-now-on' && /\b(?:never|don't|do not)\b/i.test(text)) return 'boundary';
  return 'directive';
}

/** Cuts to `max` raw chars at the last clause boundary inside the limit; hard cut with an ellipsis if there is none. */
export function clipAtClause(text: string, max = GIST_MAX_CHARS): string {
  const chars = [...text];
  if (chars.length <= max) return text;
  const head = chars.slice(0, max);
  for (let i = head.length - 1; i >= Math.floor(max / 3); i--) {
    if (/[，。；！？、,.;!?：:]/.test(head[i]!)) return head.slice(0, i).join('').trim();
  }
  return `${chars.slice(0, max - 1).join('')}…`;
}

/** Clip a directive fallback gist within the script-aware `120` CJK / `240` Latin unit limit. */
export function clipDirectiveGist(text: string): string {
  const first = clipAtClause(text, GIST_MAX_RAW_CHARS);
  if (gistFits(first)) return first;
  const bounded = clipGist(first);
  const chars = [...bounded];
  for (let i = chars.length - 1; i >= Math.floor(chars.length / 3); i--) {
    if (/[，。；！？、,.;!?：:]/.test(chars[i]!)) return chars.slice(0, i).join('').trim();
  }
  return `${clipGist(text, GIST_MAX_CHARS - 0.5)}…`;
}

// Explicit directive detection (05 §5.1), rule-based in M1.
// Same discipline as redaction: English rules are the base, every Chinese rule ships with paired
// should-match / should-not-match tests (test/capture-m13.test.ts), and a rule that also fires on ordinary
// sentences stays out until it stops doing that (M1-3 tightened yihou / jizhu / biezai / buyao / from-now-on /
// remember / dont after a probe of ordinary chat; see handoff/reports/M1-3.md). A small-model fallback can plug in later; M1 makes no calls.

import { redact } from './redact.ts';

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
}

const CLAUSE_START = String.raw`(?:^|[，,。.！!？?；;：:\s])`;
// Chinese prohibition / "from now on" rules must be about how the assistant acts, not feelings or advice:
// "不要用表情包" yes, "不要哭了" / "你别再难过了" / "你以后别熬夜" no. The verb list is that boundary.
const ACT = String.raw`(?:用|使用|叫|称呼|提|说(?!了)|发|问|回答|回复|推荐|提醒|加|写|带|打扰|给我|跟我|列|讲|解释|翻译|安排|改|删|总结|喊)`;

const RULES: DirectiveRule[] = [
  // English: imperatives addressed to the assistant. Questions and idioms are excluded.
  { name: 'from-now-on', re: /\b(?:from now on|going forward),?\s+(?:please\s+|you\s+|always\s+|never\s+|don't\s+|do not\s+)?(?:call|answer|reply|respond|use|speak|write|remind|tell|keep|start|address|talk|be)\b/i },
  { name: 'remember', re: /^\s*(?:please\s+)?remember (?:that|to)\b(?![^?]*\?\s*$)/i },
  { name: 'dont', re: /^\s*(?:please\s+)?(?:don't|do not|never)\s+(?:ever\s+)?(?:call|use|mention|say|send|remind|bring up|ask)\s+(?!it\b)\w/i },
  { name: 'always', re: /^\s*(?:please\s+)?always\s+(?:reply|answer|respond|use|call|write|start|keep)\b/i },
  { name: 'prefer', re: /\bI(?:'d| would)? prefer\b/i },
  { name: 'stop', re: /^\s*(?:please\s+)?stop\s+(?:calling|using|saying|sending|mentioning|asking)\b/i },
  // Chinese
  { name: 'yihou', re: new RegExp(String.raw`(?:${CLAUSE_START}|你|请|那)以后(?:你)?(?:请|都|每次|记得|先)?(?:(?:别|不要)(?:再)?)?(?:${ACT}|叫我|回答|回复|说话)|(?:${CLAUSE_START}|你|请|那)以后(?:你)?(?:每次)?(?:都)?先(?:说|给|讲|列|写|回答|告诉)`) },
  { name: 'jizhu', re: new RegExp(String.raw`(?:${CLAUSE_START}|你|请)记住(?:[，,：:]|我)`) },
  { name: 'biezai', re: new RegExp(String.raw`(?:${CLAUSE_START}|你|请)别再${ACT}`) },
  { name: 'buyao', re: new RegExp(String.raw`(?:${CLAUSE_START}|你|请|回答|回复)不要(?:再)?${ACT}|(?:回答|回复|说话|消息)不要(?:太|那么)`) },
  { name: 'gengxihuan', re: /我更(?:喜欢|偏好|习惯)/ },
  { name: 'correction', re: /^\s*(?:不对|错了|不是这样)(?:[，,。.！!\s]|$)/ },
];

const SENTENCE_SPLIT = /[。！？!?\n]+|(?<=[.])\s+/;

/** Returns the first directive found, or null. Only call this for source = user text. */
export function detectDirective(text: string): Directive | null {
  for (const rule of RULES) {
    if (!rule.re.test(text)) continue;
    const clause = text.split(SENTENCE_SPLIT).map((s) => s.trim()).find((s) => s && rule.re.test(s)) ?? text.trim();
    return { directive: [...redact(clause).text].slice(0, 120).join(''), rule: rule.name };
  }
  return null;
}

const NEW_SESSION = [
  /^\s*(?:let'?s\s+)?(?:start over|start a new (?:chat|conversation)|change (?:the )?(?:topic|subject))\b/i,
  /^\s*new (?:topic|conversation|chat)\b/i,
  /换个话题|换一个话题|开(?:个|一个)?新(?:对话|会话|话题)|重新开始聊/,
];

/** The user asks for a fresh conversation (05 §5.11 "明确" trigger). */
export function detectNewSessionRequest(text: string): boolean {
  return NEW_SESSION.some((re) => re.test(text));
}

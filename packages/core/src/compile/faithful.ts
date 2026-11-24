// Faithfulness checks on extracted text (M-fix-11, T-smoke-1 run 2: "sister" became 姐姐 twice).
// Narrow and deterministic, like redaction: each rule ships with paired keep / fix tests on real sentences.

import { contentKeys, lookupQuery, SHARED_MIN } from './content-keys.ts';

// Elder / younger sibling terms in a gist, and what a cited user record must contain to license them.
// 姐妹 and 兄弟 are neutral, so their 妹 / 弟 / 姐 do not count as a marker.
const ELDER_MARK = /姐(?!妹)|哥|\b(?:older|elder|big)\s+(?:sister|brother|sis|bro)\b/i;
const YOUNGER_MARK = /(?<!姐)妹|(?<!兄)弟|\b(?:younger|little|baby|kid)\s+(?:sister|brother|sis|bro)\b/i;

const RULES: { re: RegExp; elder: boolean; to: (m: string) => string }[] = [
  { re: /姐姐/g, elder: true, to: () => '姐妹' },
  { re: /哥哥/g, elder: true, to: () => '兄弟' },
  { re: /妹妹/g, elder: false, to: () => '姐妹' },
  { re: /弟弟/g, elder: false, to: () => '兄弟' },
  { re: /\b(?:older|elder|big)\s+(sister|brother|sis|bro)\b/gi, elder: true, to: (m) => m.replace(/^\S+\s+/, '') },
  { re: /\b(?:younger|little|baby|kid)\s+(sister|brother|sis|bro)\b/gi, elder: false, to: (m) => m.replace(/^\S+\s+/, '') },
];

/**
 * Replaces an elder/younger sibling term with a neutral one (姐姐 → 姐妹, "older sister" → "sister") unless
 * a cited user record says which: 姐 / 哥 / "older sister" license the elder terms, 妹 / 弟 / "little sister"
 * the younger ones. Only the user's own words count. Returns the text and how many terms were replaced.
 */
export function neutralizeKinship(text: string, userTexts: string[]): { text: string; count: number } {
  const elderOk = userTexts.some((t) => ELDER_MARK.test(t));
  const youngerOk = userTexts.some((t) => YOUNGER_MARK.test(t));
  let count = 0;
  let out = text;
  for (const r of RULES) {
    if (r.elder ? elderOk : youngerOk) continue;
    out = out.replace(r.re, (m) => {
      count++;
      return r.to(m);
    });
  }
  return { text: out, count };
}

// ---- the assistant's advice is not the user's memory (M-fix-16, T-smoke-1 run 6) ----

/** A clause is dropped only if less than this share of its content keys is in the cited user records (M-fix-18). */
export const ADVICE_SUPPORT_MAX = 0.45;

// Clause boundaries: CJK punctuation always; Latin , ; . ! ? only before a space or the end (so 4.5 stays whole).
const CLAUSE = /([，；。！？]|[,;.!?](?=\s|$))/;

/**
 * Drops clauses of a user_stated text that were copied from the assistant's own words. A clause's novel keys are
 * its content keys (subject marker removed, as in `sharesContent`) that no cited user record has; the clause is
 * dropped when less than ADVICE_SUPPORT_MAX of its keys are the user's AND at least SHARED_MIN of its novel keys
 * appear in one assistant record. Paraphrase that matches neither side
 * stays (not caught by design). If every clause would go, nothing is dropped and `allDropped` is set: the caller
 * then treats the candidate as the assistant's inference. `dropped` lists the matching assistant record per
 * dropped clause (ids only).
 */
export function dropAssistantClauses(
  text: string,
  userTexts: string[],
  assistants: { id: string; text: string }[],
): { text: string; dropped: string[]; allDropped: boolean } {
  const keep = { text, dropped: [] as string[], allDropped: false };
  if (!assistants.length) return keep;
  const parts = text.split(CLAUSE);
  // parts: clause, delimiter, clause, delimiter, …, clause (the last may be empty after a final delimiter).
  const clauses: { body: string; delim: string }[] = [];
  for (let i = 0; i < parts.length; i += 2) clauses.push({ body: parts[i]!, delim: parts[i + 1] ?? '' });
  const userKeys = new Set(userTexts.flatMap((t) => [...contentKeys(lookupQuery(t))]));
  const assistantKeys = assistants.map((a) => ({ id: a.id, keys: contentKeys(lookupQuery(a.text)) }));
  const fromAssistant = (body: string): string | null => {
    if (!body.trim()) return null;
    const all = [...contentKeys(lookupQuery(body))];
    const novel = all.filter((k) => !userKeys.has(k));
    if (novel.length < SHARED_MIN) return null;
    // Keep when in doubt (M-fix-18): a clause mostly supported by the user's own words is the user's fact, even
    // when the model used the assistant's echo of it (改到 for the user's 改成). Run 8: echoes 0.57-0.70, advice ≤ 0.38.
    if ((all.length - novel.length) / all.length >= ADVICE_SUPPORT_MAX) return null;
    for (const a of assistantKeys) if (novel.filter((k) => a.keys.has(k)).length >= SHARED_MIN) return a.id;
    return null;
  };
  const verdicts = clauses.map((c) => fromAssistant(c.body));
  const dropped = verdicts.filter((v): v is string => v !== null);
  if (!dropped.length) return keep;
  const kept = clauses.filter((c, i) => verdicts[i] === null && c.body.trim());
  if (!kept.length) return { text, dropped: [], allDropped: true };
  // Kept clauses keep the delimiter that followed them; the last one keeps the text's final delimiter, if any.
  const last = clauses.at(-1)!;
  const endsWithDelim = !last.body.trim();
  const out = kept.map((c, i) => (i < kept.length - 1 ? c.body + c.delim : c.body)).join('').trimEnd();
  const finalDelim = endsWithDelim ? clauses.at(-2)?.delim ?? '' : '';
  return { text: out + finalDelim, dropped, allDropped: false };
}

// ---- an explicit secrecy request (M-fix-17, T-smoke-1 run 7) ----

// Explicit requests to keep something between the user and the assistant. Narrow on purpose: each pattern has
// paired match / no-match tests. Left out: a bare 保密 / 要保密 (cannot be told apart from a fact about secrecy,
// e.g. 这份工作要求保密) and a named person (别告诉Mira: 别告诉她答案 is too often not secrecy).
const WHO_ZH = '(?:任何人|别人|其他人|外人|他人|大家)';
const SECRECY: RegExp[] = [
  new RegExp(`(?:先|千万|可)?(?:别|不要|不许|不能)(?:告诉|跟|和|对|向)${WHO_ZH}`),
  /(?:帮我|替我|给我)保密/,
  new RegExp(`(?:对|向)${WHO_ZH}保密`),
  /先保密|保个密/,
  /\b(?:don'?t|do not)\s+tell\s+(?:anyone|anybody|others|other people|a soul)\b/i,
  /\bkeep\s+(?:this|it|that)\s+(?:between us|between you and me|(?:a\s+)?secret|to yourself)\b/i,
  /\bbetween you and me\b/i,
];

/**
 * Did the user explicitly ask to keep something private? Checked on the cited user records, sentence by sentence;
 * a question (ending in ? / ？, or with 吗) is skipped: "你能保密吗？" asks, it does not request.
 */
export function secrecyRequested(userTexts: string[]): boolean {
  for (const t of userTexts) {
    for (const sentence of t.match(/[^。！？!?\n]+[。！？!?]?/g) ?? []) {
      if (/[?？]\s*$/.test(sentence) || sentence.includes('吗')) continue;
      if (SECRECY.some((re) => re.test(sentence))) return true;
    }
  }
  return false;
}

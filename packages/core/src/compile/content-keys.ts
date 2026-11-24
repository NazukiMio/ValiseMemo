// Content-key overlap rules (ARCH-1, moved from compile.ts): does a record say what an item says, and did an
// item's text copy words from a record. Shared by evidence linking (compile/experience.ts), faithfulness
// (compile/faithful.ts), forget (control/experience-forget.ts) and the v1 compile.

/** The text fields compared; Candidate (v1 compile/schema.ts) and the batch changes both fit. */
export type ContentFields = { gist: string; detail?: string | null; condition?: string | null };

/**
 * Cheap check that a user record actually says what a candidate says: shared CJK character bigrams and
 * latin words (2+ chars) between the record and the candidate's gist + detail + condition. The third-person
 * subject ("用户", "user") does not count. Threshold: SHARED_MIN keys, or every key when the candidate has
 * fewer. Cross-language candidates (English line, Chinese gist) fail it and stay tentative; the extract
 * prompt asks the model to keep the user's language.
 */
export const SHARED_MIN = 2;
const SUBJECT = new Set(['用户', 'user', 'the', 'and']);

export function contentKeys(text: string): Set<string> {
  const keys = new Set<string>();
  const t = text.toLowerCase();
  for (const run of t.match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]+/gu) ?? []) {
    const ch = [...run];
    if (ch.length === 1) keys.add(ch[0]!);
    for (let i = 0; i + 1 < ch.length; i++) keys.add(ch[i]! + ch[i + 1]!);
  }
  for (const w of t.match(/[a-z0-9]{2,}/g) ?? []) keys.add(w);
  for (const k of SUBJECT) keys.delete(k);
  return keys;
}

export function sharesContent(recordText: string, c: ContentFields): boolean {
  const want = contentKeys([c.gist, c.detail, c.condition].filter(Boolean).join(' '));
  const have = contentKeys(recordText);
  let shared = 0;
  for (const k of want) if (have.has(k)) shared++;
  return shared >= Math.min(SHARED_MIN, want.size);
}

/**
 * The merge lookup's query (M-perf-2): the candidate's gist without the subject marker. Every gist names its
 * subject (用户…, "The user …"), so on its own the marker matched every item and caused a merge call each time.
 * Removed as a substring (用户) and as whole words (user, users, user's), which also drops the bigrams across its
 * edges (户每, 户的). Recall for injection and the items' index text keep it.
 */
export function lookupQuery(gist: string): string {
  return gist.replace(/用户/g, ' ').replace(/\buser(?:s|['’]s)?\b/gi, ' ');
}

// What does not count as copying (M-fix-9): high-frequency function characters / words, and generic phrases
// that turned up as spurious links in the M-fix-8 probe. Everything else errs towards linking: a missed copy
// is a leak, a spurious link only costs a tombstone and a rewrite call.
const FUNCTION_CHARS = new Set([...'的了是在我你他她它这那有也就都和与及吗呢吧么啊着过个们']);
const FUNCTION_WORDS = new Set(['the', 'and', 'you', 'was', 'are', 'for', 'not', 'but', 'have', 'with', 'that', 'this', 'from', 'user', 'is', 'it', 'to', 'a', 'i']);
const GENERIC_PHRASES = ['觉得这个', '一起去', '知道了', 'is fine', 'really like'];
const MASK = '\u0000';

function maskGeneric(text: string): string {
  let t = text.toLowerCase();
  for (const p of GENERIC_PHRASES) t = t.split(p).join(MASK);
  return t;
}

const isCjkContent = (ch: string) => /[^\x00-\x7f]/.test(ch) && !FUNCTION_CHARS.has(ch) && !/[\p{P}\p{S}\s\u0000]/u.test(ch);
const words = (t: string) => t.match(/[a-z0-9]+/g) ?? [];

/**
 * Did an item's text copy words from a record the model was shown? (context lineage, 04 §4.6; M-fix-9)
 * - CJK / mixed: a shared 4-character window (whitespace removed) with at least one character outside the
 *   function set and punctuation;
 * - ASCII, on words: a shared run of consecutive words of ≥ 8 letters holding a non-function word; a shared
 *   token of ≥ 4 characters with a digit (plates, ids); or a shared capitalised / mixed-case token of ≥ 5
 *   letters (names: Tomasz, OnePlus), compared case-sensitively on the original text;
 * - keywords: `sharesContent` on the masked texts, ignoring keys made only of function characters / words.
 * Generic phrases are masked first in both texts. Paraphrase without any of these is not caught (documented).
 */
export function copiedFrom(source: string, c: ContentFields): boolean {
  const raw = [c.gist, c.detail, c.condition].filter(Boolean).join(' ');
  const src = maskGeneric(source);
  const txt = maskGeneric(raw);

  // CJK / mixed windows
  const s0 = src.replace(/\s+/g, '');
  const t0 = [...txt.replace(/\s+/g, '')];
  for (let i = 0; i + 4 <= t0.length; i++) {
    const w = t0.slice(i, i + 4);
    if (w.some((ch) => /[^\x00-\x7f]/.test(ch)) && w.some(isCjkContent) && !w.includes(MASK) && s0.includes(w.join(''))) return true;
  }

  // ASCII words
  const sw = words(src);
  const tw = words(txt);
  const sSeq = ` ${sw.join(' ')} `;
  for (let i = 0; i < tw.length; i++) {
    for (let j = i + 1; j <= tw.length; j++) {
      const run = tw.slice(i, j);
      if (run.join('').length < 8) continue;
      if (!run.some((w) => !FUNCTION_WORDS.has(w))) continue;
      if (sSeq.includes(` ${run.join(' ')} `)) return true;
      break; // longer runs from i cannot match if this one does not
    }
  }
  const sSet = new Set(sw);
  if (tw.some((w) => w.length >= 4 && /\d/.test(w) && sSet.has(w))) return true;
  const caps = (t: string) => new Set(t.match(/[A-Za-z]*[A-Z][A-Za-z]*/g)?.filter((w) => w.length >= 5 && /[A-Z]/.test(w) && !FUNCTION_WORDS.has(w.toLowerCase())) ?? []);
  const srcCaps = caps(source);
  for (const w of caps(raw)) if (srcCaps.has(w)) return true;

  // keywords, without function-only keys
  const content = (k: string) => [...k].some((ch) => /[a-z0-9]/.test(ch) || isCjkContent(ch)) && !FUNCTION_WORDS.has(k);
  const want = [...contentKeys(txt)].filter((k) => content(k) && !k.includes(MASK));
  if (!want.length) return false;
  const have = contentKeys(src);
  let shared = 0;
  for (const k of want) if (have.has(k)) shared++;
  return shared >= Math.min(SHARED_MIN, want.length);
}

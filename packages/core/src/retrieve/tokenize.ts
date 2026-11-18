// Tokenization for FTS over mixed Chinese / English text. See the M1-2 report for the
// comparison with SQLite's `trigram` tokenizer.
//
// Index side: every CJK character becomes its own token (spaces inserted around it); Latin words
// and numbers are left to FTS5's unicode61 tokenizer.
// Query side: consecutive CJK characters become adjacent-pair phrases ("咖 啡"); Latin words are
// single terms. A lone CJK character is kept only when nothing else is available.

const CJK_SRC = '[\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\p{Script=Hangul}]';
const CJK = new RegExp(CJK_SRC, 'u');
const CJK_G = new RegExp(CJK_SRC, 'gu');
const WORD = /[\p{L}\p{N}]+/gu;

// Function characters / words carry no topic. They get weight 0 in the relevance overlap and a bigram made
// only of them is not a term, so "我想喝点咖啡" is judged on 喝 咖 啡, not on 我想.
const STOP_CHARS = new Set([...'的了是我你他她它们在有和与就也都吗呢吧啊么什这那个一不没要会能可把被给对从到点想请下上嘛哦呀啦还又很太最更啥怎如何为以及或而但并等']);
const STOP_WORDS = new Set([
  'a', 'an', 'the', 'to', 'of', 'in', 'on', 'at', 'is', 'are', 'be', 'was', 'were', 'and', 'or', 'for', 'with', 'it', 'its',
  'i', 'me', 'my', 'you', 'your', 'we', 'do', 'does', 'did', 'what', 'when', 'how', 'that', 'this', 'as', 'by', 'if', 'so',
]);

export function isCjk(ch: string): boolean {
  return CJK.test(ch);
}

/** Text as it is stored in the index: CJK characters separated by spaces. */
export function segmentForIndex(text: string): string {
  return text.replace(CJK_G, (c) => ` ${c} `);
}

export interface Analysis {
  /** Weight of each atom: a CJK character weighs 1, a Latin word its length (capped at 6), a stop character or word 0. */
  atomWeights: number[];
  /** Terms (CJK bigrams, Latin words) with the atoms each one covers. */
  terms: { term: string; atoms: number[] }[];
}

/** Splits a text into atoms and the terms made of them. Used for the FTS query and for the relevance overlap. */
export function analyze(text: string): Analysis {
  const atomWeights: number[] = [];
  const terms: { term: string; atoms: number[] }[] = [];
  const singles: { term: string; atoms: number[] }[] = [];
  for (const m of text.normalize('NFKC').toLowerCase().matchAll(WORD)) {
    let run: string[] = [];
    let runIsCjk = false;
    const flush = () => {
      if (run.length === 0) return;
      if (runIsCjk) {
        const base = atomWeights.length;
        for (const ch of run) atomWeights.push(STOP_CHARS.has(ch) ? 0 : 1);
        if (run.length === 1 && !STOP_CHARS.has(run[0]!)) singles.push({ term: run[0]!, atoms: [base] });
        for (let i = 0; i + 1 < run.length; i++) {
          if (STOP_CHARS.has(run[i]!) && STOP_CHARS.has(run[i + 1]!)) continue;
          terms.push({ term: run[i]! + run[i + 1]!, atoms: [base + i, base + i + 1] });
        }
      } else {
        const word = run.join('');
        if (STOP_WORDS.has(word)) {
          atomWeights.push(0);
        } else if (word.length >= 2 || /\d/.test(word)) {
          terms.push({ term: word, atoms: [atomWeights.length] });
          atomWeights.push(Math.min(word.length, 6));
        }
      }
      run = [];
    };
    for (const ch of m[0]) {
      const c = isCjk(ch);
      if (run.length > 0 && c !== runIsCjk) flush();
      runIsCjk = c;
      run.push(ch);
      // CJK characters stay together in one run; Latin letters / digits accumulate into a word.
    }
    flush();
  }
  return { atomWeights, terms: terms.length > 0 ? terms : singles };
}

export function termsOf(text: string): string[] {
  return analyze(text).terms.map((t) => t.term);
}

/** FTS5 MATCH expression (OR of phrases) for a query text; empty string when there is nothing to match. */
export function ftsQueryFor(text: string): string {
  const terms = [...new Set(termsOf(text))];
  return terms.map((t) => `"${segmentForIndex(t).trim().replace(/\s+/g, ' ')}"`).join(' OR ');
}

/** Share (0..1) of a text's weight that is covered by terms also present in `other`. */
export function coverage(text: Analysis, other: Analysis): number {
  const total = text.atomWeights.reduce((s, w) => s + w, 0);
  if (total === 0) return 0;
  const otherTerms = new Set(other.terms.map((t) => t.term));
  const covered = new Set<number>();
  for (const t of text.terms) if (otherTerms.has(t.term)) for (const a of t.atoms) covered.add(a);
  let w = 0;
  for (const a of covered) w += text.atomWeights[a]!;
  return w / total;
}

/**
 * Relevance of an item text to a query text, 0..1: the larger of how much of the item is covered by the
 * query and how much of the query is covered by the item (so a long message that mentions a short fact,
 * and a short query that hits part of a long item, both score high).
 */
export function relevanceOf(query: Analysis, item: Analysis): number {
  return Math.max(coverage(item, query), coverage(query, item));
}

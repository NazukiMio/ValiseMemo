import { isCjk } from './tokenize.ts';

/**
 * Cheap token estimate: one token per CJK character, one per four other characters (rounded up).
 * It over-counts a little for English prose and is close for Chinese; good enough for a budget cut.
 */
export function estimateTokens(text: string): number {
  let cjk = 0;
  let other = 0;
  for (const ch of text) {
    if (isCjk(ch)) cjk++;
    else other++;
  }
  return cjk + Math.ceil(other / 4);
}

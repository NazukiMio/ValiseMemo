// Faithfulness checks on extracted text (M-fix-11, T-smoke-1 run 2: "sister" became 姐姐 twice).
// Narrow and deterministic, like redaction: each rule ships with paired keep / fix tests on real sentences.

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

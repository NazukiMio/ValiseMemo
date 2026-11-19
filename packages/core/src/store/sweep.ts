import type { Db } from './db.ts';
import { PENDING_REWRITE, aliasesOf } from './items.ts';

// Forget-time sweep (04 §4.6 "遗忘时再扫一遍", M-final-4 H1). Compile-time context links miss short verbatim
// copies (a two-character name, an acronym, a full-width or space-split form). At forget time we can compare
// exact text on both sides instead: cut the forgotten records into short units, tombstone matching
// current items, and remove matching copies from stored history.

export type SweepUnitKind = 'cjk' | 'word' | 'digits';

/** One item the sweep queued. The unit itself is never reported, only its length and kind. */
export interface SweepHit {
  item_id: string;
  unit_len: number;
  unit_kind: SweepUnitKind;
}

export interface SweepResult {
  hits: SweepHit[];
  /** Units of the forgotten records skipped because a surviving record still holds them (a count only). */
  unitsSupported: number;
}

/** A unit is ignored if it appears in more than this share of the other documents (records + items) … */
export const DEFAULT_SWEEP_DF_MAX = 0.3;
/** … and in at least this many of them, so a small store never filters a real name. */
const DF_MIN_DOCS = 5;

const FUNCTION_CHARS = new Set([...'的了是在我你他她它这那有也就都和与及吗呢吧么啊着过个们']);
const FUNCTION_WORDS = new Set([
  'the', 'and', 'you', 'was', 'are', 'for', 'not', 'but', 'have', 'with', 'that', 'this', 'from', 'user', 'is', 'it', 'to',
  'my', 'me', 'so', 'of', 'in', 'on', 'at', 'we', 'he', 'an', 'or', 'if', 'as', 'by', 'be', 'do', 'no', 'up', 'us', 'am',
  'ok', 'its', 'our', 'his', 'her', 'she', 'they', 'them', 'your', 'has', 'had', 'were', 'will', 'can', 'just', 'too',
]);

const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const SKIP = /[\s\p{P}\p{S}]/u;
const TOKEN = /[\p{Script=Latin}\p{N}]+/gu;

const normalize = (t: string) => t.normalize('NFKC').toLowerCase();

interface Unit {
  text: string;
  kind: SweepUnitKind;
}

/** Overlapping CJK 2-grams (whitespace and punctuation inside a run are skipped), Latin words, digit tokens. */
export function sweepUnits(text: string): Unit[] {
  const t = normalize(text);
  const out = new Map<string, Unit>();
  let run = '';
  const flush = () => {
    const cs = [...run];
    for (let i = 0; i + 1 < cs.length; i++) {
      const u = cs[i]! + cs[i + 1]!;
      if (FUNCTION_CHARS.has(cs[i]!) && FUNCTION_CHARS.has(cs[i + 1]!)) continue;
      out.set(u, { text: u, kind: 'cjk' });
    }
    run = '';
  };
  for (const ch of t) {
    if (CJK.test(ch)) run += ch;
    else if (!SKIP.test(ch)) flush();
  }
  flush();
  for (const tok of t.match(TOKEN) ?? []) {
    const len = [...tok].length;
    if (/\p{N}/u.test(tok)) {
      if (len >= 2) out.set(tok, { text: tok, kind: 'digits' });
    } else if (len >= 2 && !FUNCTION_WORDS.has(tok)) out.set(tok, { text: tok, kind: 'word' });
  }
  return [...out.values()];
}

interface Doc {
  squashed: string;
  tokens: Set<string>;
}

function doc(text: string): Doc {
  const t = normalize(text);
  return { squashed: [...t].filter((ch) => !SKIP.test(ch)).join(''), tokens: new Set(t.match(TOKEN) ?? []) };
}

const contains = (d: Doc, u: Unit) => (u.kind === 'cjk' ? d.squashed.includes(u.text) : d.tokens.has(u.text));

/**
 * Items (other than `skip`) whose gist, detail or condition contains a unit of the given records. Run before
 * the records are deleted. Units in more than dfMax of ≥ DF_MIN_DOCS other documents are dropped as generic.
 */
export function sweepItems(db: Db, recordIds: string[], skip: Set<string>, dfMax = DEFAULT_SWEEP_DF_MAX): SweepResult {
  const { hits, unitsSupported } = prepareForgetSweep(db, recordIds, skip, dfMax);
  return { hits, unitsSupported };
}

/** The same filtered units also match historical text. Copies in history do not count toward DF. */
export function prepareForgetSweep(
  db: Db, recordIds: string[], skip: Set<string>, dfMax: number,
): SweepResult & { matchesText?: (text: string) => boolean } {
  if (!recordIds.length) return { hits: [], unitsSupported: 0 };
  const forgotten = new Set(recordIds);
  const records = db.prepare('SELECT record_id, content FROM records').all() as { record_id: string; content: string }[];
  const units = new Map<string, Unit>();
  for (const r of records) if (forgotten.has(r.record_id)) for (const u of sweepUnits(r.content)) units.set(u.text, u);
  if (!units.size) return { hits: [], unitsSupported: 0 };

  const items = (db.prepare('SELECT item_id, gist, detail, condition, aliases FROM items').all() as {
    item_id: string;
    gist: string;
    detail: string | null;
    condition: string | null;
    aliases: string;
  }[]).map((i) => ({ id: i.item_id, gist: i.gist, d: doc([i.gist, i.detail ?? '', i.condition ?? '', ...aliasesOf(i)].join('\n')) }));
  const surviving = records.filter((r) => !forgotten.has(r.record_id)).map((r) => doc(r.content));
  const docs = [...surviving, ...items.map((i) => i.d)];

  // Residue is content whose only support was the forgotten records (M-fix-13). A unit that a surviving record
  // (any role) still holds is not residue: an item copying it may come from that record, which is still stored
  // and can be forgotten on its own (then this sweep catches the item). Accepted cost: if the user forgets one of
  // two records that both name a thing, an uncited item copying it stays until the other is forgotten too.
  let unitsSupported = 0;
  const unsupported = [...units.values()].filter((u) => {
    const held = surviving.some((d) => contains(d, u));
    if (held) unitsSupported++;
    return !held;
  });

  const used = unsupported.filter((u) => {
    const n = docs.reduce((a, d) => a + (contains(d, u) ? 1 : 0), 0);
    return !(n >= DF_MIN_DOCS && n / docs.length > dfMax);
  });
  // Longest unit first, so the report shows the most specific match.
  used.sort((a, b) => [...b.text].length - [...a.text].length);

  const hits: SweepHit[] = [];
  for (const it of items) {
    if (skip.has(it.id) || it.gist === PENDING_REWRITE) continue;
    const u = used.find((x) => contains(it.d, x));
    if (u) hits.push({ item_id: it.id, unit_len: [...u.text].length, unit_kind: u.kind });
  }
  const matchesText = used.length ? (text: string) => {
    const d = doc(text);
    return used.some((u) => contains(d, u));
  } : undefined;
  return { hits, unitsSupported, matchesText };
}

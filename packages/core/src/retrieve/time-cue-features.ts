import { createHash } from 'node:crypto';
import { CUE_SCAN_CHARS, type TimeCueStructure } from './time-cue-structure.ts';

const HASH_OFFSET = 0x811c9dc5;
const HASH_PRIME = 0x01000193;
const HASH_MASK = (1 << 16) - 1;
const STRUCTURE = ['range', 'question', 'schedule', 'calendar-count', 'asking-range', 'asking-schedule', 'asking-slot'] as const;
const HAN = /\p{Script=Han}+/gu;
const ENGLISH = /[\p{Script=Latin}0-9]+(?:'[\p{Script=Latin}0-9]+)*(?:\s+[\p{Script=Latin}0-9]+(?:'[\p{Script=Latin}0-9]+)*)*/gu;
const HAN_GRAMS = [1, 3] as const;
const ENGLISH_GRAMS = [3, 5] as const;
const ENGLISH_CHAR_VALUE = 0.4;
const BUCKETS_PER_FAMILY = HASH_MASK + 1;

export const TIME_CUE_FEATURE_VERSION = 1;
export const TIME_CUE_FEATURE_COUNT = STRUCTURE.length + 3 * BUCKETS_PER_FAMILY;
export const TIME_CUE_FEATURE_HASH = createHash('sha256').update(JSON.stringify({
  scan: CUE_SCAN_CHARS,
  normalize: "NFKC; lowercase; curly apostrophe to straight; ASCII digit runs to 0",
  hash: [HASH_OFFSET, HASH_PRIME, HASH_MASK, 'FNV-1a Unicode code points; binary buckets per family'],
  han: [HAN.source, HAN_GRAMS, 1],
  englishWords: [ENGLISH.source, [1, 2], 2, 'space-joined'],
  englishChars: [ENGLISH_GRAMS, 3, 'spaces within runs; ^ and $ boundaries', ENGLISH_CHAR_VALUE],
  structure: [STRUCTURE, 1],
})).digest('hex');

function step(hash: number, point: number): number {
  return Math.imul(hash ^ point, HASH_PRIME);
}

function hashText(hash: number, text: string): number {
  for (const char of text) hash = step(hash, char.codePointAt(0)!);
  return hash;
}

function bucket(hash: number, family: number): number {
  // Fold high bits in before masking to avoid relying on FNV's low bits alone.
  return STRUCTURE.length + family * BUCKETS_PER_FAMILY + ((hash ^ (hash >>> 16)) & HASH_MASK);
}

function grams(ids: Set<number>, text: string, family: number, [min, max]: readonly [number, number]): void {
  const points = Array.from(text, (char) => char.codePointAt(0)!);
  for (let start = 0; start < points.length; start++) {
    let hash = step(HASH_OFFSET, family + 1);
    for (let size = 1; size <= max && start + size <= points.length; size++) {
      hash = step(hash, points[start + size - 1]!);
      if (size >= min) ids.add(bucket(hash, family));
    }
  }
}

export function timeCueFeatureValue(id: number): number {
  return id >= STRUCTURE.length + 2 * BUCKETS_PER_FAMILY ? ENGLISH_CHAR_VALUE : 1;
}

/** Features use the same normalized head/tail chunks as the structural extractor. */
export function timeCueFeatureIds({ chunks, all, asking, hasQuestion, calendarCount }: TimeCueStructure): Set<number> {
  const ids = new Set<number>();
  if (all.first) ids.add(0);
  if (hasQuestion) ids.add(1);
  if (all.plans) ids.add(2);
  if (calendarCount) ids.add(3);
  if (asking.first) ids.add(4);
  if (asking.plans) ids.add(5);
  if (asking.hasSlot) ids.add(6);

  for (const { text } of chunks) {
    const folded = text.toLowerCase().replace(/’/gu, "'").replace(/[0-9]+/gu, '0');
    for (const run of folded.matchAll(HAN)) {
      grams(ids, run[0], 0, HAN_GRAMS);
    }
    for (const run of folded.matchAll(ENGLISH)) {
      const words = run[0].split(/\s+/u);
      let previousHash: number | undefined;
      for (const word of words) {
        const hash = hashText(step(HASH_OFFSET, 2), word);
        ids.add(bucket(hash, 1));
        if (previousHash !== undefined) ids.add(bucket(hashText(step(previousHash, 32), word), 1));
        previousHash = hash;
      }
      grams(ids, '^' + words.join(' ') + '$', 2, ENGLISH_GRAMS);
    }
  }
  return ids;
}

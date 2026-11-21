// Seeded stratified sampling. Pure: no I/O, same inputs -> same ids.
import { createHash } from 'node:crypto';
import { GROUPS, IE_SUBTYPES, groupOf } from './dataset.mjs';

export function rngFromSeed(seed) {
  let a = createHash('sha256').update(String(seed)).digest().readUInt32LE(0);
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffled(ids, rng) {
  const a = [...ids].sort();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

/** Largest-remainder split of `n` over pools, proportional to pool size, capped by pool size. */
export function allocate(n, sizes) {
  const total = Object.values(sizes).reduce((s, v) => s + v, 0);
  const keys = Object.keys(sizes).sort();
  const out = Object.fromEntries(keys.map((k) => [k, Math.min(sizes[k], Math.floor((n * sizes[k]) / total))]));
  let left = n - Object.values(out).reduce((s, v) => s + v, 0);
  const order = keys.slice().sort((x, y) => (n * sizes[y]) / total % 1 - (n * sizes[x]) / total % 1 || (x < y ? -1 : 1));
  while (left > 0) {
    const k = order.find((key) => out[key] < sizes[key]);
    if (!k) break;
    out[k]++;
    left--;
  }
  return out;
}

export class InsufficientUnused extends Error {
  name = 'InsufficientUnused';
}

/**
 * questions: dataset questions; isUnused(id) -> boolean. Returns { ids, groups: {group: [ids]}, subtypes }.
 * Throws InsufficientUnused naming the group when a group has fewer than perGroup unused ids.
 */
export function drawSample(questions, isUnused, seed, perGroup = 12) {
  const rng = rngFromSeed(seed);
  const pools = Object.fromEntries(GROUPS.map((g) => [g, []]));
  for (const q of questions) if (isUnused(q.question_id)) pools[groupOf(q)].push(q);
  const groups = {};
  const subtypes = {};
  for (const g of GROUPS) {
    const pool = pools[g];
    if (pool.length < perGroup) {
      throw new InsufficientUnused(`Not enough unused questions in group ${g}: need ${perGroup}, have ${pool.length}. Switch suites (docs/07 §7.8 rule 3).`);
    }
    if (g === 'information_extraction') {
      const by = Object.fromEntries(IE_SUBTYPES.map((t) => [t, pool.filter((q) => q.question_type === t).map((q) => q.question_id)]));
      const alloc = allocate(perGroup, Object.fromEntries(IE_SUBTYPES.map((t) => [t, by[t].length])));
      groups[g] = [];
      for (const t of IE_SUBTYPES) {
        const picked = shuffled(by[t], rng).slice(0, alloc[t]);
        subtypes[t] = picked.sort();
        groups[g].push(...picked);
      }
    } else {
      groups[g] = shuffled(pool.map((q) => q.question_id), rng).slice(0, perGroup);
    }
    groups[g].sort();
  }
  return { ids: GROUPS.flatMap((g) => groups[g]), groups, subtypes };
}

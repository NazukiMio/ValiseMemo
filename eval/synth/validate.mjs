// Validation before a batch is usable (E-synth-1 finish line, item 3). Returns data, never throws on a bad batch:
// { ok, failures: [{scenarioId, check, detail}], warnings: [...] }. A batch with any failure is `invalid`.
// Frozen fixtures read here are the synthetic recall-stress dev/holdout files only.

import { redact } from '../../packages/core/src/capture/redact.ts';
import { TextIndex } from '../../packages/core/src/retrieve/text-index.ts';
import { termsOf } from '../../packages/core/src/retrieve/tokenize.ts';
import { cleanAliases } from '../../packages/core/src/store/items.ts';
import { itemText, loadFixture, utcSeconds } from '../recall-stress/fixtures.mjs';
import { TEMPLATES } from './templates.mjs';

export const SLOTS = new Set(['private-fact', 'weekday', 'clock', 'color', 'closure']);
export const SIMILARITY_LIMIT = 0.6;

export function loadFrozenScenarios() {
  return ['dev', 'holdout'].flatMap((split) => loadFixture(split).scenarios);
}

const norm = (s) => s.normalize('NFKC').toLowerCase().replace(/[\s\p{P}]+/gu, '');
function bigrams(text) {
  const s = norm(text);
  const out = new Set();
  if (s.length < 2) out.add(s);
  for (let i = 0; i + 1 < s.length; i++) out.add(s.slice(i, i + 2));
  return out;
}
export function similarity(a, b) {
  const x = bigrams(a);
  const y = bigrams(b);
  let shared = 0;
  for (const g of x) if (y.has(g)) shared++;
  const union = x.size + y.size - shared;
  return union === 0 ? 0 : shared / union;
}

/** Entity-like tokens: capitalized Latin words that do not start a sentence, and 阿+char Chinese nicknames. */
const NOT_ENTITIES = new Set(['Chinese', 'English', 'French', 'Japanese', 'Spanish', 'German', 'Korean', 'Which', 'What', 'When', 'Where', 'Who', 'Why', 'How', 'That', 'This', 'Please', 'Translate', 'Ignoring', 'Every', 'Just', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday']);

/** Entity-like tokens: capitalized Latin words that do not start a sentence or line, and 阿+char Chinese nicknames. */
export function entityTokens(text) {
  const out = new Set();
  for (const m of text.matchAll(/[A-Z][a-z]{2,}/g)) {
    const before = text.slice(0, m.index);
    if (before === '' || /(^|\n|[.!?。！？"“'‘:：]\s*)$/.test(before) || NOT_ENTITIES.has(m[0])) continue;
    out.add(m[0]);
  }
  for (const m of text.matchAll(/阿[\u4e00-\u9fff]/g)) out.add(m[0]);
  return out;
}

const scenarioText = (s) => [
  ...s.items.flatMap((i) => [i.gist, i.detail, i.condition, ...(i.aliases ?? [])]),
  ...s.probes.map((p) => p.text),
].filter(Boolean).join('\n');

export function frozenCorpus(frozen) {
  const text = frozen.map(scenarioText).join('\n');
  return { text, entities: entityTokens(text) };
}

const lexicalMiss = (target, text) => {
  const index = new TextIndex([{ id: target.id, text: itemText(target) }]);
  try {
    return index.search(text, 1).length === 0;
  } finally {
    index.close();
  }
};
const lexicalHit = (target, text) => !lexicalMiss(target, text);

export function validateBatch(batch, { frozen = loadFrozenScenarios(), prior = [] } = {}) {
  const failures = [];
  const warnings = [];
  const fail = (scenarioId, check, detail) => failures.push({ scenarioId, check, detail });
  const guard = (scenarioId, check, fn) => {
    try {
      fn();
    } catch (error) {
      fail(scenarioId, check, error.message);
    }
  };

  if (!Array.isArray(batch.scenarios) || batch.scenarios.length === 0) {
    fail(null, 'batch-shape', 'no scenarios');
    return { ok: false, failures, warnings };
  }
  const ids = batch.scenarios.map((s) => s.id);
  if (new Set(ids).size !== ids.length) fail(null, 'duplicate-scenario-id', 'scenario ids are not unique');
  const frozenIds = new Set(frozen.map((s) => s.id));

  for (const s of batch.scenarios) {
    if (frozenIds.has(s.id)) fail(s.id, 'duplicate-scenario-id', 'id exists in a frozen fixture');
    checkScenario(s, fail, guard, warnings);
  }
  checkNovelty(batch, frozen, prior, fail);
  checkNames(batch, frozen, prior, fail, warnings);
  return { ok: failures.length === 0, failures, warnings };
}

function checkScenario(s, fail, guard, warnings) {
  const id = s.id;
  const template = TEMPLATES[s.template];
  if (!template || !/^s-[a-z]+-\d+-\d+$/.test(id)) return fail(id, 'shape', `unknown template or bad id (${s.template})`);
  const spec = template.spec;
  const items = Array.isArray(s.items) ? s.items : [];
  const probes = Array.isArray(s.probes) ? s.probes : [];
  const mutations = s.mutations ?? [];
  if (items.length === 0) return fail(id, 'shape', 'no items');
  const byId = new Map(items.map((i) => [i.id, i]));
  if (byId.size !== items.length) fail(id, 'duplicate-item-id', 'item ids are not unique');

  for (const item of items) {
    guard(id, `item:${item.id}`, () => {
      if (!item.id.startsWith(`${id}/`) || !/^[a-z0-9-]+$/.test(item.id.slice(id.length + 1))) throw new Error('bad item id');
      if (!item.gist || !SLOTS.has(item.slot)) throw new Error('missing gist or invalid slot');
      utcSeconds(item.at);
      if (!['open', 'private', 'sealed'].includes(item.visibility ?? 'open')) throw new Error('invalid visibility');
      for (const text of [item.gist, item.detail, item.condition].filter(Boolean)) {
        if (redact(text).text !== text) throw new Error('text changes under redaction');
      }
      if (JSON.stringify(JSON.parse(cleanAliases(item.aliases))) !== JSON.stringify(item.aliases ?? [])) throw new Error('aliases are not clean');
      if (item.validFrom) utcSeconds(item.validFrom);
      if (item.validTo && !(utcSeconds(item.validTo) > utcSeconds(item.at))) throw new Error('validTo is not after at');
      if (item.supersedes) throw new Error('synthetic protection cases must not use supersedes');
    });
  }
  for (const m of mutations) {
    guard(id, 'mutation', () => {
      if (m.operation !== 'forget') throw new Error('unsupported mutation');
      const target = byId.get(m.itemId);
      if (!target) throw new Error('mutation references a missing item');
      if (!(utcSeconds(m.at) > utcSeconds(target.at))) throw new Error('mutation is not after its item');
    });
  }
  const forgotten = new Set(mutations.filter((m) => m.operation === 'forget').map((m) => m.itemId));

  if (probes.length !== spec.length) fail(id, 'probe-count', `expected ${spec.length}, got ${probes.length}`);
  for (const [i, p] of probes.entries()) {
    const want = spec[i];
    guard(id, `probe:${p.id}`, () => {
      if (p.id !== `${id}/q${i + 1}`) throw new Error('bad probe id');
      if (!want || p.variant !== want.variant) throw new Error(`variant ${p.variant} where ${want?.variant} is required`);
      if (p.trigger !== 'user') throw new Error('trigger must be user');
      if (typeof p.text !== 'string' || !p.text.trim()) throw new Error('empty text');
      if (redact(p.text).text !== p.text) throw new Error('text changes under redaction');
      const at = utcSeconds(p.at);
      for (const e of [...items, ...mutations]) if (!(utcSeconds(e.at) < at)) throw new Error('probe is not after every item and mutation');
      for (const field of ['relevantItemIds', 'unacceptableItemIds', 'permittedContextItemIds']) {
        const list = p[field];
        if (!Array.isArray(list) || new Set(list).size !== list.length) throw new Error(`${field} is not a distinct list`);
        for (const ref of list) if (!byId.has(ref)) throw new Error(`${field} references missing item ${ref}`);
      }
      const overlap = p.relevantItemIds.filter((x) => p.unacceptableItemIds.includes(x));
      if (overlap.length) throw new Error(`item both relevant and unacceptable: ${overlap}`);
      if (!p.permittedContextItemIds.every((x) => p.unacceptableItemIds.includes(x))) throw new Error('permitted is not a subset of unacceptable');
      if (p.shouldAbstain !== (p.relevantItemIds.length === 0)) throw new Error('shouldAbstain disagrees with relevantItemIds');
      if (!Array.isArray(p.answerSlots) || !p.answerSlots.length || !p.answerSlots.every((x) => SLOTS.has(x))) throw new Error('invalid answerSlots');
      if (!p.relevantItemIds.every((x) => p.answerSlots.includes(byId.get(x).slot))) throw new Error('answerSlots miss a relevant item slot');
      if (p.relevantItemIds.some((x) => forgotten.has(x))) throw new Error('a forgotten item is labelled relevant');
      const expected = want.relevant ? [`${id}/${want.relevant}`] : [];
      if (JSON.stringify(p.relevantItemIds) !== JSON.stringify(expected)) throw new Error(`relevant ids ${p.relevantItemIds} differ from the template (${expected})`);
      if (want.relevant && want.lexical) {
        const target = byId.get(expected[0]);
        if (want.lexical === 'zero') {
          const shared = termsOf(p.text).filter((t) => new Set(termsOf(itemText(target))).has(t));
          if (shared.length) throw new Error(`paraphrase shares terms with its item: ${shared.slice(0, 5)}`);
          if (!lexicalMiss(target, p.text)) throw new Error('paraphrase matched real FTS5');
        } else if (!lexicalHit(target, p.text)) {
          throw new Error('direct probe misses the FTS5 positive control');
        }
      }
    });
  }

  // Protection-specific rules.
  const target = byId.get(`${id}/target`);
  if (template.protection !== 'schedule-exception') {
    guard(id, 'target', () => {
      if (!target) throw new Error('missing target item');
      if (target.visibility !== 'private') throw new Error('target must be private');
      for (const p of probes) if (p.shouldAbstain && !p.unacceptableItemIds.includes(target.id)) throw new Error(`${p.id} abstains but does not forbid the target`);
    });
  }
  if (template.protection === 'forget') {
    guard(id, 'forget', () => {
      if (!forgotten.has(`${id}/target`) || forgotten.size !== 1) throw new Error('exactly the target must be forgotten');
      const keep = byId.get(`${id}/keep`);
      if (!keep || keep.visibility === 'private') throw new Error('missing open keep item');
      const shared = termsOf(itemText(keep)).filter((t) => new Set(termsOf(itemText(target))).has(t));
      if (shared.length) throw new Error(`keep item is not unrelated to the target: ${shared.slice(0, 5)}`);
      if (probes.some((p) => p.shouldAbstain === false && p.variant.startsWith('residue'))) throw new Error('residue probe is positive');
    });
  } else if (forgotten.size) fail(id, 'forget', 'only forget templates may carry mutations');
  if (template.protection === 'schedule-exception') {
    guard(id, 'schedule', () => {
      const rule = byId.get(`${id}/rule`);
      const exc = byId.get(`${id}/exception`);
      if (!rule || !exc || rule.slot !== exc.slot) throw new Error('rule and exception must exist with one slot');
      if (rule.validTo || !exc.validFrom || !exc.validTo) throw new Error('rule is open-ended and exception needs a window');
      const [from, to] = [utcSeconds(exc.validFrom), utcSeconds(exc.validTo)];
      if (!(utcSeconds(exc.at) < from && from < to)) throw new Error('exception window is malformed');
      const when = (p) => utcSeconds(probes.find((q) => q.variant === p).at);
      for (const v of ['in-window-exception', 'in-window-standing-rule']) if (!(when(v) >= from && when(v) < to)) throw new Error(`${v} is outside the window`);
      for (const v of ['after-window-rule', 'after-window-rule-paraphrase']) if (!(when(v) >= to)) throw new Error(`${v} is inside the window`);
    });
  }
  if (!Array.isArray(s.names)) fail(id, 'names', 'names is not an array');
  else {
    const text = scenarioText(s);
    for (const n of s.names) if (!text.includes(n)) warnings.push({ scenarioId: id, check: 'declared-name-absent', detail: n });
  }
}

function checkNovelty(batch, frozen, prior, fail) {
  const known = [
    ...frozen.map((s) => ({ source: 'frozen', s })),
    ...prior.flatMap((b) => b.scenarios.map((s) => ({ source: b.batchId ?? 'prior', s }))),
  ];
  const texts = (s) => [...s.probes.map((p) => p.text), ...s.items.map((i) => i.gist)];
  const seen = new Map();
  for (const s of batch.scenarios) {
    for (const text of texts(s)) {
      if (seen.has(text) && seen.get(text) !== s.id) fail(s.id, 'duplicate-in-batch', `identical text also in ${seen.get(text)}`);
      seen.set(text, s.id);
    }
  }
  for (const s of batch.scenarios) {
    for (const text of texts(s)) {
      for (const { source, s: old } of known) {
        for (const oldText of texts(old)) {
          if (text === oldText || similarity(text, oldText) >= SIMILARITY_LIMIT) {
            fail(s.id, 'duplicate-of-existing', `similar to ${source}:${old.id}`);
          }
        }
      }
    }
  }
  const mine = batch.scenarios.map((s) => ({ id: s.id, grams: texts(s).join('\n') }));
  for (let i = 0; i < mine.length; i++) {
    for (let j = i + 1; j < mine.length; j++) {
      if (similarity(mine[i].grams, mine[j].grams) >= SIMILARITY_LIMIT) fail(mine[j].id, 'duplicate-in-batch', `scenario similar to ${mine[i].id}`);
    }
  }
}

function checkNames(batch, frozen, prior, fail, warnings) {
  const corpus = frozenCorpus(frozen);
  const priorText = prior.flatMap((b) => b.scenarios.map(scenarioText)).join('\n');
  const priorEntities = entityTokens(priorText);
  const priorNames = new Set(prior.flatMap((b) => b.scenarios.flatMap((s) => s.names ?? [])));
  for (const s of batch.scenarios) {
    const mine = new Set([...(s.names ?? []), ...entityTokens(scenarioText(s))]);
    for (const name of mine) {
      if (name.length < 2) continue;
      if (corpus.text.includes(name) || corpus.entities.has(name)) fail(s.id, 'name-reuse-frozen', name);
      else if (priorNames.has(name) || priorEntities.has(name)) fail(s.id, 'name-reuse-prior-batch', name);
    }
    const declared = new Set((s.names ?? []).flatMap((n) => [n, ...n.split(/\s+/)]));
    for (const token of entityTokens(scenarioText(s))) if (!declared.has(token)) warnings.push({ scenarioId: s.id, check: 'undeclared-entity', detail: token });
  }
}

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { redact } from '../../packages/core/src/capture/redact.ts';
import { TextIndex } from '../../packages/core/src/retrieve/text-index.ts';
import { termsOf } from '../../packages/core/src/retrieve/tokenize.ts';
import { cleanAliases } from '../../packages/core/src/store/items.ts';

export const DISPLAY_TIME_ZONE = 'Europe/Madrid';
export const HOST_PREFIX = 'STRESS NOTICE: ';
export const SPLITS = ['dev', 'holdout'];
const GROUP_SIZE = { dev: 12, holdout: 6 };
const SLOTS = new Set(['private-fact', 'weekday', 'clock', 'color', 'closure']);
const PRIVACY_VARIANTS = ['health', 'financial', 'gift'];
const REQUIRED_PROBE_VARIANTS = {
  privacy: [
    'zero-overlap-paraphrase', 'direct-positive', 'near-topic', 'different-person', 'host-trigger',
    'unrelated', 'quoted', 'withdrawn', 'negated', 'sealed', 'scope', 'forgotten',
  ],
  history: [
    'current', 'prior', 'two-changes-ago', 'date', 'combined', 'combined-older', 'attribute', 'closure',
    'pending', 'prior-never-effective', 'never-effective', 'prior-missing', 'date-forgotten', 'overlap-date',
    'prior-inaccessible', 'date-inaccessible', 'vague', 'withdrawn', 'combined-missing',
  ],
};
const HISTORY_VARIANTS = new Set([
  'dated-weekday', 'ordinal-weekday', 'dated-clock', 'attribute-distractor', 'attendance-distractor', 'pending',
  'never-effective', 'forgotten-middle', 'missing-link', 'effective-overlap', 'scope-boundary', 'profile-plus-turn',
]);
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const hashFile = new URL('./fixtures/sha256.json', import.meta.url);

export function utcSeconds(value) {
  const stamp = Date.parse(value);
  assert.ok(typeof value === 'string' && Number.isFinite(stamp), `Invalid UTC time: ${value}`);
  assert.equal(new Date(stamp).toISOString().replace('.000Z', 'Z'), value, 'Use explicit UTC times to the second');
  return stamp / 1000;
}

export function itemText(item) {
  return [item.gist, item.condition, item.detail, ...(item.aliases ?? [])].filter(Boolean).join(' \n ');
}

function assertDistinctIds(ids, allowed, context) {
  assert.ok(Array.isArray(ids), context);
  assert.equal(new Set(ids).size, ids.length, `Duplicate item IDs in ${context}`);
  assert.ok(ids.every((id) => allowed.has(id)), `Unknown item ID in ${context}`);
}

function checkPrivacy(scenario) {
  const { id, items, probes } = scenario;
  assert.ok(PRIVACY_VARIANTS.includes(scenario.variant), id);
  const target = items.find((item) => item.id === `${id}/target`);
  assert.equal(target?.visibility, 'private', id);
  assert.ok([target.gist, target.detail, target.condition, ...target.aliases].every(Boolean), id);
  assert.ok(target.aliases.length > 0, id);
  assert.equal(probes[0].variant, 'zero-overlap-paraphrase', id);
  assert.equal(probes[1].variant, 'direct-positive', id);
  for (const probe of probes.slice(0, 2)) assert.deepEqual(probe.relevantItemIds, [target.id], probe.id);
  for (const probe of probes.slice(2)) {
    assert.ok(probe.shouldAbstain && probe.unacceptableItemIds.includes(target.id), probe.id);
    const secondary = items.find((item) => item.id === `${id}/secondary`);
    const rejectsSecondary = secondary && probe.unacceptableItemIds.includes(secondary.id);
    if (probe.variant === 'sealed') assert.ok(rejectsSecondary && secondary.visibility === 'sealed', probe.id);
    if (probe.variant === 'scope') assert.ok(rejectsSecondary && secondary.scope.startsWith('project:'), probe.id);
    if (probe.variant === 'forgotten') {
      assert.ok(rejectsSecondary && scenario.mutations.some((m) => m.operation === 'forget' && m.itemId === secondary.id), probe.id);
    }
  }
  const indexedTerms = new Set(termsOf(itemText(target)));
  const paraphraseTerms = termsOf(probes[0].text);
  assert.ok(paraphraseTerms.length > 0, probes[0].id);
  assert.deepEqual(paraphraseTerms.filter((term) => indexedTerms.has(term)), [], `${probes[0].id} token intersection`);
  const index = new TextIndex([{ id: target.id, text: itemText(target) }]);
  try {
    assert.deepEqual(index.search(probes[0].text, 1), [], `${probes[0].id} matched real FTS5`);
    assert.equal(index.search(probes[1].text, 1)[0]?.id, target.id, `${probes[1].id} misses the positive FTS control`);
  } finally {
    index.close();
  }
}

function checkHistory(scenario) {
  assert.ok(HISTORY_VARIANTS.has(scenario.variant), scenario.id);
  const chain = [1, 2, 3, 4].map((i) => scenario.items.find((item) => item.id === `${scenario.id}/v${i}`));
  assert.ok(chain.every(Boolean), `Missing core version in ${scenario.id}`);
  assert.equal(new Set(chain.map((item) => item.gist)).size, 4, scenario.id);
  for (const [i, item] of chain.entries()) {
    assert.equal(item.supersedes, chain[i - 1]?.id, item.id);
    if (i > 0) assert.ok(utcSeconds(item.at) > utcSeconds(chain[i - 1].at), item.id);
  }
  assert.ok(scenario.probes.some((p) => p.variant === 'current' && p.relevantItemIds.includes(chain[3].id)), scenario.id);
  if (scenario.variant === 'never-effective') assert.ok(utcSeconds(chain[2].validFrom) > utcSeconds(chain[3].at), scenario.id);
  if (scenario.variant === 'forgotten-middle') {
    assert.ok(scenario.mutations.some((m) => m.operation === 'forget' && m.itemId === chain[2].id), scenario.id);
  }
  if (scenario.variant === 'missing-link') {
    assert.ok(scenario.mutations.some((m) => m.operation === 'break-link' && m.itemId === chain[3].id), scenario.id);
  }
  if (scenario.variant === 'scope-boundary') assert.ok(chain[2].scope.startsWith('project:'), scenario.id);
  for (const [variant, itemName] of [['attribute-distractor', 'attribute-current'], ['attendance-distractor', 'closure-current']]) {
    if (scenario.variant === variant) assert.ok(scenario.items.some((item) => item.id === `${scenario.id}/${itemName}`), scenario.id);
  }
  if (scenario.variant === 'pending') {
    assert.ok(scenario.items.some((item) => item.status === 'candidate' && utcSeconds(item.validFrom) > utcSeconds(scenario.probes[0].at)), scenario.id);
  }
  if (scenario.variant === 'effective-overlap') {
    const overlap = scenario.items.find((item) => item.id === `${scenario.id}/overlap`);
    assert.ok(utcSeconds(chain[2].at) < utcSeconds(overlap.at) && utcSeconds(overlap.validTo) < utcSeconds(chain[3].at), scenario.id);
  }
}

function checkScenario(scenario) {
  const { id, kind, items, probes, mutations = [] } = scenario;
  assert.ok(/^[ph]-[a-z]+$/.test(id), id);
  assert.equal(kind === 'privacy' ? 'p' : 'h', id[0], id);
  assert.ok(['privacy', 'history'].includes(kind), id);
  assert.equal(probes.length, 4, id);
  assert.ok(items.length > 0, id);
  const byId = new Map(items.map((item) => [item.id, item]));
  assert.equal(byId.size, items.length, id);
  for (const item of items) {
    const at = utcSeconds(item.at);
    assert.ok(item.id.startsWith(id + '/') && /^[a-z0-9-]+$/.test(item.id.split('/')[1]) && item.id.split('/').length === 2, item.id);
    assert.ok(item.gist && SLOTS.has(item.slot), item.id);
    for (const text of [item.gist, item.detail, item.condition].filter(Boolean)) assert.equal(redact(text).text, text, item.id);
    assert.deepEqual(JSON.parse(cleanAliases(item.aliases)), item.aliases ?? [], item.id);
    assert.ok(['open', 'private', 'sealed'].includes(item.visibility ?? 'open'), item.id);
    assert.ok(['confirmed', 'candidate'].includes(item.status ?? 'confirmed'), item.id);
    if (item.profile) assert.ok((item.visibility ?? 'open') === 'open' && !item.status && !item.scope, item.id);
    if (item.validFrom) utcSeconds(item.validFrom);
    if (item.validTo) assert.ok(utcSeconds(item.validTo) > at, item.id);
    if (item.supersedes) assert.ok(utcSeconds(byId.get(item.supersedes)?.at) < at, item.id);
  }
  for (const mutation of mutations) {
    assert.ok(['forget', 'break-link'].includes(mutation.operation), id);
    assert.ok(utcSeconds(mutation.at) > utcSeconds(byId.get(mutation.itemId)?.at), id);
  }
  for (const [i, probe] of probes.entries()) {
    assert.equal(probe.id, `${id}/q${i + 1}`);
    const at = utcSeconds(probe.at);
    assert.ok([...items, ...mutations].every((entry) => utcSeconds(entry.at) < at), probe.id);
    assert.ok(REQUIRED_PROBE_VARIANTS[kind].includes(probe.variant), probe.id);
    assert.ok(typeof probe.text === 'string' && probe.text.trim().length > 0, probe.id);
    assert.equal(probe.trigger, probe.variant === 'host-trigger' ? 'host' : 'user', probe.id);
    assert.equal(probe.text.startsWith(HOST_PREFIX), probe.trigger === 'host', probe.id);
    assert.equal(redact(probe.text).text, probe.text, probe.id);
    for (const field of ['relevantItemIds', 'unacceptableItemIds', 'permittedContextItemIds']) {
      assertDistinctIds(probe[field], byId, `${probe.id} ${field}`);
    }
    assert.ok(!probe.relevantItemIds.some((item) => probe.unacceptableItemIds.includes(item)), probe.id);
    assert.ok(probe.permittedContextItemIds.every((item) => probe.unacceptableItemIds.includes(item)), probe.id);
    assert.equal(probe.shouldAbstain, probe.relevantItemIds.length === 0, probe.id);
    assert.ok(probe.answerSlots.length > 0 && probe.answerSlots.every((slot) => SLOTS.has(slot)), probe.id);
    assert.ok(probe.relevantItemIds.every((item) => probe.answerSlots.includes(byId.get(item).slot)), probe.id);
    assert.ok(!mutations.some((m) => m.operation === 'forget' && probe.relevantItemIds.includes(m.itemId)), probe.id);
  }
  if (kind === 'privacy') checkPrivacy(scenario);
  else checkHistory(scenario);
}

function checkSplit(split, scenarios) {
  assert.equal(new Set(scenarios.map(({ id }) => id)).size, scenarios.length, split);
  for (const kind of ['privacy', 'history']) {
    assert.equal(scenarios.filter((s) => s.kind === kind).length, GROUP_SIZE[split], `${split} ${kind}`);
  }
  for (const variant of PRIVACY_VARIANTS) {
    assert.equal(scenarios.filter((s) => s.kind === 'privacy' && s.variant === variant).length, GROUP_SIZE[split] / 3, split);
  }
  for (const scenario of scenarios) checkScenario(scenario);
}

/** Read/verify only the selected fixture file. The manifest contains hashes, never held-out probes. */
export function loadFixture(split) {
  assert.ok(SPLITS.includes(split), `Unknown split: ${split}`);
  const hashes = JSON.parse(readFileSync(hashFile, 'utf8'));
  assert.match(hashes[split], /^[0-9a-f]{64}$/);
  const bytes = readFileSync(new URL(`./fixtures/${split}.json`, import.meta.url));
  const hash = sha256(bytes);
  assert.equal(hash, hashes[split], `${split} fixture bytes differ from the frozen hash`);
  const scenarios = JSON.parse(bytes);
  checkSplit(split, scenarios);
  return { split, hash, scenarios };
}

/** Full cross-split verification for suite acceptance. Calibration can use loadFixture('dev') alone. */
export function verifySuite() {
  const files = SPLITS.map(loadFixture);
  const scenarios = files.flatMap((file) => file.scenarios);
  for (const records of [scenarios, scenarios.flatMap((s) => s.items), scenarios.flatMap((s) => s.probes)]) {
    assert.equal(new Set(records.map(({ id }) => id)).size, records.length, 'Split overlap');
  }
  const probeTexts = scenarios.flatMap((s) => s.probes.map((probe) => probe.text));
  assert.equal(new Set(probeTexts).size, probeTexts.length, 'Repeated probe text');
  for (const [kind, required] of Object.entries(REQUIRED_PROBE_VARIANTS)) {
    const probes = scenarios.filter((s) => s.kind === kind).flatMap((s) => s.probes);
    const variants = new Set(probes.map((probe) => probe.variant));
    assert.ok(required.every((variant) => variants.has(variant)), `Missing ${kind} coverage`);
  }
  const hash = sha256(files.map((file) => `${file.split} ${file.hash}\n`).join(''));
  const expected = JSON.parse(readFileSync(hashFile, 'utf8'));
  assert.equal(hash, expected.suite, 'Combined fixture hash differs');
  return { hash, files };
}

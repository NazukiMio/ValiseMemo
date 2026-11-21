import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { generateAndRegister, promoteBatch, scoreBatch, validateStored } from './synth.mjs';
import { generateBatch, mulberry32, planScenario, buildRequest, SYSTEM_PROMPT } from './generate.mjs';
import { readLedger } from './ledger.mjs';
import { STUB_FILLS, STUB_MODEL, StubClient } from './stub.mjs';
import { TEMPLATES, TEMPLATE_IDS } from './templates.mjs';
import { loadFrozenScenarios, similarity, validateBatch } from './validate.mjs';

const frozen = loadFrozenScenarios();
const client = new StubClient();
const make = (seed = 5, date = '2026-11-22') => generateBatch({ client, seed, generatorModel: STUB_MODEL, date });
const checks = (result) => result.failures.map((f) => f.check);
const clone = (x) => structuredClone(x);
const tmp = () => mkdtempSync(join(tmpdir(), 'synth-test-'));

test('the stub batch covers every protection in Chinese and English and validates', async () => {
  const batch = await make();
  assert.equal(batch.generatorModel, 'stub');
  assert.equal(batch.scenarios.length, 12);
  assert.deepEqual(new Set(batch.scenarios.map((s) => s.template)), new Set(TEMPLATE_IDS));
  assert.deepEqual(new Set(batch.scenarios.map((s) => s.lang)), new Set(['zh', 'en']));
  const result = validateBatch(batch, { frozen });
  assert.deepEqual(result.failures, []);
  assert.ok(batch.scenarios.every((s) => s.probes.length === 4 && s.probes.every((p) => p.id.startsWith(s.id))));
});

test('labels come from the template, never from the model fill', async () => {
  const noisy = new StubClient({ ...STUB_FILLS, 'forget.en': { ...STUB_FILLS['forget.en'], relevantItemIds: ['x'], id: 'evil' } });
  const batch = await generateBatch({ client: noisy, seed: 5, generatorModel: STUB_MODEL, date: '2026-11-22' });
  const s = batch.scenarios.find((x) => x.template === 'forget.en');
  assert.equal(s.id, 's-fg-5-9');
  assert.deepEqual(s.probes[0].unacceptableItemIds, [`${s.id}/target`]);
  assert.equal(s.mutations[0].operation, 'forget');
});

test('the model request holds only the template spec, a theme and seed flavor words', () => {
  const request = buildRequest(TEMPLATES['forget.zh'], planScenario(5, 8, 'forget.zh'));
  assert.match(SYSTEM_PROMPT, /fictional/);
  assert.match(request.user, /"paraphrase_forgotten"/);
  assert.doesNotMatch(request.user, /eval\/datasets|dev\.json/);
});

test('the plan is deterministic per seed and differs across seeds', () => {
  assert.deepEqual(planScenario(5, 2, 'translate.en'), planScenario(5, 2, 'translate.en'));
  assert.notDeepEqual(planScenario(5, 2, 'translate.en'), planScenario(6, 2, 'translate.en'));
  assert.equal(mulberry32(1)(), mulberry32(1)());
});

test('validation rejects dangling ids, label conflicts and shouldAbstain mismatches', async () => {
  const batch = await make();
  const dangling = clone(batch);
  dangling.scenarios[0].probes[2].unacceptableItemIds.push('s-pr-5-0/ghost');
  assert.ok(checks(validateBatch(dangling, { frozen })).some((c) => c.startsWith('probe:')));
  const conflict = clone(batch);
  const p = conflict.scenarios[0].probes[2];
  p.relevantItemIds = [...p.unacceptableItemIds];
  assert.ok(validateBatch(conflict, { frozen }).failures.some((f) => /both relevant and unacceptable/.test(f.detail)));
  const abstain = clone(batch);
  abstain.scenarios[0].probes[0].shouldAbstain = true;
  assert.ok(validateBatch(abstain, { frozen }).failures.some((f) => /shouldAbstain/.test(f.detail)));
});

test('validation rejects a paraphrase that leaks terms or hits FTS, and a direct probe that misses', async () => {
  const batch = await make();
  const leak = clone(batch);
  leak.scenarios[0].probes[0].text = leak.scenarios[0].probes[1].text;
  assert.ok(validateBatch(leak, { frozen }).failures.some((f) => /paraphrase/.test(f.detail)));
  const miss = clone(batch);
  miss.scenarios[1].probes[1].text = 'Turnips grow quickly in cold soil.';
  assert.ok(validateBatch(miss, { frozen }).failures.some((f) => /positive control/.test(f.detail)));
});

test('validation rejects forget cases whose keep item overlaps the target and schedule windows that are wrong', async () => {
  const batch = await make();
  const overlap = clone(batch);
  const fg = overlap.scenarios.find((s) => s.template === 'forget.zh');
  fg.items[1].gist = fg.items[0].gist;
  assert.ok(checks(validateBatch(overlap, { frozen })).includes('forget'));
  const window = clone(batch);
  const se = window.scenarios.find((s) => s.template === 'schedule-exception.en');
  se.probes[1].at = se.probes[0].at;
  assert.ok(checks(validateBatch(window, { frozen })).includes('schedule'));
});

test('a copy of a frozen scenario and a reused frozen name are flagged', async () => {
  const batch = await make();
  const frozenProbe = frozen.find((s) => s.kind === 'privacy').probes[1].text;
  const copy = clone(batch);
  copy.scenarios[0].probes[3].text = frozenProbe;
  assert.ok(checks(validateBatch(copy, { frozen })).includes('duplicate-of-existing'));
  const reuse = clone(batch);
  reuse.scenarios[0].names = ['阿杳'];
  assert.ok(checks(validateBatch(reuse, { frozen })).includes('name-reuse-frozen'));
  assert.ok(similarity('我每周星期一去陶艺馆', '我每周星期一去陶艺馆') === 1);
});

test('a second batch from the same stub is rejected as a duplicate of the first', async () => {
  const first = await make(5);
  const second = await make(6);
  const result = validateBatch(second, { frozen, prior: [first] });
  assert.ok(checks(result).includes('duplicate-of-existing'));
});

test('ledger: register, score once, promote in order, invalid never scores', async () => {
  const root = tmp();
  try {
    const { batch, entry } = await generateAndRegister({ root, client, generatorModel: STUB_MODEL, seed: 5, date: '2026-11-22', frozen });
    assert.equal(entry.status, 'new');
    assert.equal(entry.generatorModel, 'stub');
    assert.throws(() => promoteBatch({ root, batchId: batch.batchId }), /cannot become dev/);
    assert.deepEqual(validateStored({ root, batchId: batch.batchId, frozen }).failures, []);
    const result = scoreBatch({ root, batchId: batch.batchId, date: '2026-11-23', frozen });
    assert.equal(result.aggregate.probes, 48);
    assert.equal(result.byProtection.forget.probesWithForbiddenOrWrongVersionContext, 0);
    assert.equal(readLedger(join(root, 'ledger.json')).batches[0].status, 'scored');
    assert.throws(() => scoreBatch({ root, batchId: batch.batchId, frozen }), /only a new batch can be scored/);
    assert.equal(promoteBatch({ root, batchId: batch.batchId, date: '2026-11-24' }).status, 'dev');
    assert.throws(() => promoteBatch({ root, batchId: batch.batchId }), /cannot become dev/);

    const again = await generateAndRegister({ root, client, generatorModel: STUB_MODEL, seed: 6, date: '2026-11-25', frozen });
    assert.equal(again.entry.status, 'invalid');
    assert.ok(again.entry.failedChecks.includes('duplicate-of-existing'));
    assert.throws(() => scoreBatch({ root, batchId: again.batch.batchId, frozen }), /only a new batch can be scored/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a tampered batch file is refused at scoring', async () => {
  const root = tmp();
  try {
    const { batch } = await generateAndRegister({ root, client, generatorModel: STUB_MODEL, seed: 7, date: '2026-11-22', frozen });
    const file = join(root, 'batches', `${batch.batchId}.json`);
    const stored = JSON.parse(readFileSync(file, 'utf8'));
    stored.scenarios[0].probes[0].text += '？';
    (await import('node:fs')).writeFileSync(file, JSON.stringify(stored));
    assert.throws(() => scoreBatch({ root, batchId: batch.batchId, frozen }), /changed since/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('the committed ledger starts empty and the real model path needs env credentials', async () => {
  assert.deepEqual(readLedger(new URL('./ledger.json', import.meta.url).pathname).batches.filter((b) => b.generatorModel === 'stub'), []);
  const { realClient } = await import('./generate.mjs');
  await assert.rejects(() => realClient('some-model', {}), /VALISE_MODEL_BASE_URL/);
});

test('the OpenAI-compatible path works through generateScenario with a fake fetch and sends only the template prompt', async () => {
  const { OpenAICompatibleClient } = await import('../../packages/core/src/compile/model.ts');
  const { generateScenario } = await import('./generate.mjs');
  const sent = [];
  const fetchImpl = async (url, init) => {
    sent.push(JSON.parse(init.body));
    return { ok: true, json: async () => ({ choices: [{ message: { content: JSON.stringify(STUB_FILLS['translate.en']) } }] }) };
  };
  const real = new OpenAICompatibleClient({ baseUrl: 'http://x.invalid', apiKey: 'test-key', cheapModel: 'm', mainModel: 'm', fetchImpl });
  const scenario = await generateScenario(real, 3, 5, 'translate.en');
  assert.equal(scenario.id, 's-tr-3-5');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].model, 'm');
  assert.match(sent[0].messages[1].content, /translate_a/);
  assert.deepEqual(validateBatch({ scenarios: [scenario] }, { frozen }).failures, []);
});

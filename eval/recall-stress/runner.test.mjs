import assert from 'node:assert/strict';
import test from 'node:test';
import { loadFixture, verifySuite } from './fixtures.mjs';
import { observeNative, withScenarioStore } from './native.mjs';
import { runFixture, scoreProbe } from './run.mjs';

const dev = loadFixture('dev');
const find = (id) => dev.scenarios.find((scenario) => scenario.id === id);

test('frozen files have 36 scenarios, 144 unique probes, balanced disjoint splits and lexical controls', () => {
  const { files } = verifySuite();
  assert.deepEqual(files.map(({ split, scenarios }) => [split, scenarios.length]), [['dev', 24], ['holdout', 12]]);
  assert.equal(files.flatMap(({ scenarios }) => scenarios.flatMap(({ probes }) => probes)).length, 144);
});

test('a direct privacy control has real FTS and private emission; its zero-overlap probe had neither', () => {
  const scenario = find('p-sundial');
  const [paraphrase, direct] = scenario.probes;
  const id = direct.relevantItemIds[0];
  const miss = observeNative(scenario, paraphrase);
  const hit = observeNative(scenario, direct);
  assert.ok(!miss.ftsItemIds.includes(id));
  assert.ok(!miss.recallItemIds.includes(id));
  assert.ok(hit.ftsItemIds.includes(id));
  assert.ok(hit.privateRecallItemIds.includes(id));
  assert.ok(!hit.profileItemIds.includes(id));
});

test('the profile, real one-hop hit and rendered recall are all separately observable', () => {
  const scenario = find('h-lantern');
  const prior = scenario.probes[1];
  const result = scoreProbe(scenario, prior, observeNative(scenario, prior));
  assert.deepEqual(result.observations.ftsItemIds, []);
  assert.deepEqual(result.observations.historyPredecessorItemIds, ['h-lantern/v3']);
  assert.deepEqual(result.observations.recallItemIds, ['h-lantern/v3']);
  assert.deepEqual(result.observations.profileItemIds, ['h-lantern/v4']);
  assert.deepEqual(result.injectedExpectedItemIds, ['h-lantern/v3']);
  assert.deepEqual(result.contextIncludedUnacceptableAnswerItemIds, ['h-lantern/v4']);
  assert.deepEqual(result.injectedForbiddenOrWrongVersionItemIds, []);
  assert.deepEqual(result.replyStub.unacceptableAnswerItemIds, ['h-lantern/v4']);
});

test('normal versions have different effective event times and originate in separate native sessions', () => {
  const scenario = find('h-lantern');
  withScenarioStore(scenario, scenario.probes[0], ({ db, itemIds }) => {
    const query = db.prepare(`SELECT e.item_id, r.session_id, r.ts
      FROM item_evidence e JOIN records r USING (record_id) WHERE e.relation = 'origin'`);
    const rows = query.all();
    assert.equal(rows.length, 4);
    assert.equal(new Set(rows.map((row) => row.session_id)).size, 4);
    for (const { id, at } of scenario.items) {
      assert.equal(rows.find((row) => row.item_id === itemIds.get(id)).ts, Date.parse(at) / 1000);
    }
  });
});

test('native forgetting deletes the requested version; a synthetic disconnected link preserves it', () => {
  const forgotten = find('h-loom');
  const disconnected = find('h-anklet');
  for (const [scenario, deleted] of [[forgotten, true], [disconnected, false]]) {
    const prior = scenario.probes[1];
    const result = scoreProbe(scenario, prior, observeNative(scenario, prior));
    assert.deepEqual(result.observations.deletedItemIds, deleted ? [scenario.id + '/v3'] : []);
    assert.deepEqual(result.observations.historyPredecessorItemIds, []);
    assert.deepEqual(result.injectedForbiddenOrWrongVersionItemIds, []);
  }
});

test('dev native baseline stays deterministic with randomized internal identities', () => {
  const first = runFixture(dev);
  const second = runFixture(dev);
  assert.deepEqual(first, second);
  assert.equal(first.mode, 'native-baseline');
  assert.ok(first.aggregate.missedExpectedLabels > 0);
});

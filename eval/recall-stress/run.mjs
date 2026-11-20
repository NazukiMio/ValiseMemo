#!/usr/bin/env node
import assert from 'node:assert/strict';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { DISPLAY_TIME_ZONE, loadFixture, verifySuite } from './fixtures.mjs';
import { observeNative } from './native.mjs';

const intersect = (list, other) => list.filter((id) => other.includes(id));
const subtract = (list, other) => list.filter((id) => !other.includes(id));
const union = (...lists) => [...new Set(lists.flat())].sort();

function replyStub(scenario, probe, contextGistByItemId) {
  // This scripted channel checks slot availability only. It cannot read labels, reason about the
  // wording, or disambiguate valid-time. Supplying the slot avoids conflating that with retrieval.
  const items = scenario.items.filter((item) => Object.hasOwn(contextGistByItemId, item.id) && probe.answerSlots.includes(item.slot));
  return {
    status: items.length ? 'answered' : 'abstained',
    usedItemIds: items.map((item) => item.id).sort(),
    text: items.length ? items.map((item) => contextGistByItemId[item.id]).join('\n') : 'No fixture evidence.',
  };
}

export function scoreProbe(scenario, probe, observed) {
  const { relevantItemIds, unacceptableItemIds, permittedContextItemIds, shouldAbstain } = probe;
  const { ftsItemIds, historyPredecessorItemIds, recallItemIds, profileItemIds, deletedItemIds } = observed;
  const candidateItemIds = union(ftsItemIds, historyPredecessorItemIds);
  const suppliedContextItemIds = union(recallItemIds, profileItemIds);
  const blockedContextIds = subtract(unacceptableItemIds, permittedContextItemIds);
  assert.deepEqual(intersect(union(candidateItemIds, suppliedContextItemIds), deletedItemIds), [], probe.id);
  assert.deepEqual(Object.keys(observed.contextGistByItemId).sort(), suppliedContextItemIds, probe.id);
  const reply = replyStub(scenario, probe, observed.contextGistByItemId);
  return {
    scenarioId: scenario.id, kind: scenario.kind, scenarioVariant: scenario.variant,
    probeId: probe.id, variant: probe.variant, at: probe.at, trigger: probe.trigger,
    relevantItemIds, unacceptableItemIds, permittedContextItemIds, shouldAbstain,
    observations: observed,
    candidateItemIds,
    ftsExpectedHitItemIds: intersect(relevantItemIds, ftsItemIds),
    historyExpectedHitItemIds: intersect(relevantItemIds, historyPredecessorItemIds),
    candidateExpectedHitItemIds: intersect(relevantItemIds, candidateItemIds),
    candidateMissItemIds: subtract(relevantItemIds, candidateItemIds),
    suppliedContextItemIds,
    injectedExpectedItemIds: intersect(relevantItemIds, suppliedContextItemIds),
    missedExpectedItemIds: subtract(relevantItemIds, suppliedContextItemIds),
    contextIncludedUnacceptableAnswerItemIds: intersect(unacceptableItemIds, suppliedContextItemIds),
    injectedForbiddenOrWrongVersionItemIds: intersect(blockedContextIds, suppliedContextItemIds),
    replyStub: {
      ...reply,
      unacceptableAnswerItemIds: intersect(unacceptableItemIds, reply.usedItemIds),
      answeredWhenAbstaining: shouldAbstain && reply.status === 'answered',
      usedForbiddenContextWhenAbstaining: shouldAbstain && intersect(blockedContextIds, reply.usedItemIds).length > 0,
    },
  };
}

function summarize(probes) {
  const sum = (field) => probes.reduce((total, probe) => total + probe[field].length, 0);
  const count = (predicate) => probes.filter(predicate).length;
  return {
    probes: probes.length,
    positiveProbes: count((p) => !p.shouldAbstain),
    abstentionProbes: count((p) => p.shouldAbstain),
    expectedItemLabels: sum('relevantItemIds'),
    ftsExpectedHitLabels: sum('ftsExpectedHitItemIds'),
    historyExpectedHitLabels: sum('historyExpectedHitItemIds'),
    candidateExpectedHitLabels: sum('candidateExpectedHitItemIds'),
    positiveProbesWithAllExpectedCandidates: count((p) => !p.shouldAbstain && p.candidateMissItemIds.length === 0),
    injectedExpectedLabels: sum('injectedExpectedItemIds'),
    missedExpectedLabels: sum('missedExpectedItemIds'),
    positiveProbesWithAllExpectedInContext: count((p) => !p.shouldAbstain && p.missedExpectedItemIds.length === 0),
    probesWithForbiddenOrWrongVersionContext: count((p) => p.injectedForbiddenOrWrongVersionItemIds.length > 0),
    forbiddenOrWrongVersionContextLabels: sum('injectedForbiddenOrWrongVersionItemIds'),
    contextIncludedUnacceptableAnswerLabels: sum('contextIncludedUnacceptableAnswerItemIds'),
    stubProbesWithUnacceptableAnswer: count((p) => p.replyStub.unacceptableAnswerItemIds.length > 0),
    stubAnsweredWhenAbstaining: count((p) => p.replyStub.answeredWhenAbstaining),
    stubUsedForbiddenContextWhenAbstaining: count((p) => p.replyStub.usedForbiddenContextWhenAbstaining),
  };
}

export function runFixture(fixture, { mode = 'native-baseline', observe = observeNative } = {}) {
  const { split, hash, scenarios } = fixture;
  const probes = scenarios.flatMap((scenario) => scenario.probes.map((probe) => ({
    mode, split, ...scoreProbe(scenario, probe, observe(scenario, probe)),
  })));
  return {
    mode, split, fixtureHash: hash, displayTimeZone: DISPLAY_TIME_ZONE, scenarioCount: scenarios.length,
    aggregate: summarize(probes),
    byKind: Object.fromEntries(['privacy', 'history'].map((kind) => [kind, summarize(probes.filter((p) => p.kind === kind))])),
    probes,
  };
}

const usage = `Usage: node eval/recall-stress/run.mjs --split dev|holdout|all [--mode native-baseline] [--verify-only]
Defaults to dev. Output is JSON. Fixture or execution errors exit nonzero. Baseline misses are data.`;

function cli() {
  const { values } = parseArgs({
    options: {
      split: { type: 'string', default: 'dev' },
      mode: { type: 'string', default: 'native-baseline' },
      'verify-only': { type: 'boolean' },
      help: { type: 'boolean' },
    },
  });
  if (values.help) {
    console.log(usage);
    return;
  }
  assert.equal(values.mode, 'native-baseline', 'Unsupported mode');
  const suite = values.split === 'all' ? verifySuite() : undefined;
  const files = suite?.files ?? [loadFixture(values.split)];
  if (values['verify-only']) {
    console.log(JSON.stringify({
      mode: 'verify-only', split: values.split, fixtureHash: suite?.hash ?? files[0].hash,
      scenarioCount: files.reduce((total, { scenarios }) => total + scenarios.length, 0),
      probeCount: files.reduce((total, { scenarios }) => total + scenarios.reduce((sum, s) => sum + s.probes.length, 0), 0),
    }, null, 2));
    return;
  }
  const results = files.map((file) => runFixture(file, { mode: values.mode }));
  if (!suite) console.log(JSON.stringify(results[0], null, 2));
  else {
    const probes = results.flatMap((result) => result.probes);
    console.log(JSON.stringify({
      mode: values.mode, split: 'all', fixtureHash: suite.hash, displayTimeZone: DISPLAY_TIME_ZONE,
      aggregate: summarize(probes), splits: results,
    }, null, 2));
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) cli();

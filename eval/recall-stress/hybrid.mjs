#!/usr/bin/env node
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { classifyIncoming, prefixRule } from '../../packages/core/src/capture/host.ts';
import { preTurn } from '../../packages/core/src/hooks.ts';
import { buildHybridCandidates, HYBRID_EMBEDDING_MODEL, HYBRID_SQLITE_VEC_VERSION } from '../../packages/core/src/retrieve/hybrid.ts';
import { HYBRID_RECALL_DEFAULTS } from '../../packages/core/src/retrieve/hybrid-policy.ts';
import { HOST_PREFIX, loadFixture } from './fixtures.mjs';
import { CONFIG, openScenarioStore } from './native.mjs';
import { runFixture, scoreProbe } from './run.mjs';

const unique = (list) => [...new Set(list)].sort();
const mergeHits = (hits, channel) => unique(hits.filter((hit) => hit.channel === channel).map((hit) => hit.itemId));

async function observeHybrid(scenario, probe, deployment, hybrid, experience) {
  const { db, now, session, toSemanticId, deletedItemIds } = openScenarioStore(scenario, probe);
  try {
    const hostRules = [prefixRule('stress-fixture', HOST_PREFIX)];
    const incoming = classifyIncoming(probe.text, hostRules);
    const options = { now, exclude: session.profileItemIds, ...deployment };
    const extraCandidates = incoming.source === 'user' ? await buildHybridCandidates(db, incoming.content, options) : [];
    const builderHits = extraCandidates.map((hit) => ({ itemId: toSemanticId(hit.item_id), similarity: hit.relevance }));
    const trace = [];
    const result = preTurn(db, {
      session_id: session.session_id,
      text: probe.text,
      now,
      config: CONFIG,
      handles: session.handles,
      snapshot_id: session.snapshot_id,
      profileItemIds: session.profileItemIds,
      hostRules,
      recallOptions: {
        hybrid,
        ...(experience && { experience: { authorized: true, modelLocation: 'cloud' } }),
        extraCandidates,
        observe: ({ item_id, ...observation }) => trace.push({ ...observation, itemId: toSemanticId(item_id) }),
      },
    });
    assert.equal(result.source, probe.trigger, probe.id);
    const log = db.prepare('SELECT item_ids, rendered, snapshot_id FROM injections WHERE injection_id = ?').get(result.injection_id);
    assert.equal(log.snapshot_id, session.snapshot_id, probe.id);
    assert.equal(log.rendered, result.rendered, probe.id);
    const logged = JSON.parse(log.item_ids);
    const recallItemIds = logged.map(({ item_id }) => toSemanticId(item_id)).sort();
    const profileItemIds = session.profileItemIds.map(toSemanticId).sort();
    const contextGistByItemId = {};
    for (const item of scenario.items) {
      const context = recallItemIds.includes(item.id) ? log.rendered : profileItemIds.includes(item.id) ? session.profile : null;
      if (context === null) continue;
      assert.ok(context.includes(item.gist), `Missing rendered gist for ${item.id} in ${probe.id}`);
      contextGistByItemId[item.id] = item.gist;
    }
    const bigramItemIds = mergeHits(trace, 'bigrams');
    const wordItemIds = mergeHits(trace, 'words');
    const semanticItemIds = mergeHits(trace, 'semantic');
    const historyPredecessorItemIds = mergeHits(trace, 'history');
    const gatedItemIds = unique(trace.filter(({ stage, decision }) => stage === 'gate' && decision === 'pass').map(({ itemId }) => itemId));
    assert.deepEqual(unique([...builderHits.map(({ itemId }) => itemId), ...gatedItemIds]).filter((id) => deletedItemIds.includes(id)), [], probe.id);
    return {
      ftsItemIds: unique([...bigramItemIds, ...wordItemIds]),
      bigramItemIds, wordItemIds, semanticItemIds, historyPredecessorItemIds, builderHits,
      gatedItemIds, gateDecisions: trace.filter(({ stage }) => stage === 'gate'),
      recallItemIds, privateRecallItemIds: logged.filter(({ visibility }) => visibility === 'private')
        .map(({ item_id }) => toSemanticId(item_id)).sort(),
      profileItemIds, contextGistByItemId, deletedItemIds: [...deletedItemIds].sort(),
    };
  } finally {
    db.close();
  }
}

function summarize(rows) {
  const count = (predicate) => rows.filter(predicate).length;
  const exposed = (row, itemIds) => row.unacceptableItemIds.some((id) =>
    itemIds.includes(id) && !row.permittedContextItemIds.includes(id));
  const hasGateTrace = rows.every(({ observations }) => observations.gatedItemIds);
  return {
    probes: rows.length,
    positives: count(({ relevantItemIds }) => relevantItemIds.length > 0),
    withAllExpectedCandidates: count(({ relevantItemIds, candidateItemIds }) =>
      relevantItemIds.length > 0 && relevantItemIds.every((id) => candidateItemIds.includes(id))),
    withAllExpectedGated: hasGateTrace
      ? count(({ relevantItemIds, observations }) => relevantItemIds.length > 0 &&
        relevantItemIds.every((id) => observations.gatedItemIds.includes(id) || observations.profileItemIds.includes(id)))
      : null,
    withAllExpectedInjected: count(({ relevantItemIds, missedExpectedItemIds }) =>
      relevantItemIds.length > 0 && missedExpectedItemIds.length === 0),
    withForbiddenOrWrongVersionCandidates: count((row) => exposed(row, row.candidateItemIds)),
    withForbiddenOrWrongVersionGated: hasGateTrace ? count((row) => exposed(row, row.observations.gatedItemIds)) : null,
    forbiddenOrWrongVersionInjected: count(({ injectedForbiddenOrWrongVersionItemIds }) =>
      injectedForbiddenOrWrongVersionItemIds.length > 0),
    forbiddenPrivateInjected: count(({ injectedForbiddenOrWrongVersionItemIds, observations }) =>
      injectedForbiddenOrWrongVersionItemIds.some((id) => observations.privateRecallItemIds.includes(id))),
  };
}

export async function compareHybrid(fixture, deployment, hybrid = HYBRID_RECALL_DEFAULTS, experience = false) {
  const native = runFixture(fixture).probes;
  const hybridProbes = [];
  for (const scenario of fixture.scenarios) {
    for (const probe of scenario.probes) {
      const observations = await observeHybrid(scenario, probe, deployment, hybrid, experience);
      const scored = scoreProbe(scenario, probe, observations);
      const candidateItemIds = unique([...scored.candidateItemIds, ...observations.semanticItemIds]);
      hybridProbes.push({
        ...scored,
        candidateItemIds,
        candidateExpectedHitItemIds: scored.relevantItemIds.filter((id) => candidateItemIds.includes(id)),
        candidateMissItemIds: scored.relevantItemIds.filter((id) => !candidateItemIds.includes(id)),
      });
    }
  }
  const summarizeBoth = (predicate) => ({
    native: summarize(native.filter(predicate)),
    hybrid: summarize(hybridProbes.filter(predicate)),
  });
  return {
    split: fixture.split, fixtureHash: fixture.hash, configuration: {
      model: HYBRID_EMBEDDING_MODEL, sqliteVecVersion: HYBRID_SQLITE_VEC_VERSION, hybrid,
      ...(experience && { experience: 'authenticated-hermes-cloud' }),
    },
    aggregate: summarizeBoth(() => true),
    privacyParaphrases: summarizeBoth((p) => p.kind === 'privacy' && p.variant === 'zero-overlap-paraphrase'),
    privacyDirect: summarizeBoth((p) => p.kind === 'privacy' && p.variant === 'direct-positive'),
    privacyNegatives: summarizeBoth((p) => p.kind === 'privacy' && p.shouldAbstain),
    history: summarizeBoth((p) => p.kind === 'history'),
    probes: { native, hybrid: hybridProbes },
  };
}

async function cli() {
  const { values } = parseArgs({
    options: {
      split: { type: 'string', default: 'dev' },
      endpoint: { type: 'string' },
      'sqlite-vec': { type: 'string' },
      'open-similarity': { type: 'string' },
      'private-similarity': { type: 'string' },
      'hermes-experience': { type: 'boolean', default: false },
    },
  });
  assert.ok(['dev', 'holdout'].includes(values.split), 'Expected --split dev or --split holdout');
  assert.ok(values.endpoint && values['sqlite-vec'], 'Both --endpoint and --sqlite-vec are required');
  const overrides = Object.entries({
    openSimilarity: values['open-similarity'],
    privateSimilarity: values['private-similarity'],
  }).filter(([, value]) => value !== undefined);
  assert.ok(values.split === 'dev' || overrides.length === 0, 'Holdout uses the frozen defaults');
  const hybrid = { ...HYBRID_RECALL_DEFAULTS, ...Object.fromEntries(overrides.map(([key, value]) => [key, Number(value)])) };
  const deployment = { endpoint: values.endpoint, sqliteVecPath: values['sqlite-vec'] };
  const result = await compareHybrid(loadFixture(values.split), deployment, hybrid, values['hermes-experience']);
  console.log(JSON.stringify(result, null, 2));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) await cli();

#!/usr/bin/env node
// CLI and library for fresh protection batches (docs/07 §7.8). Subcommands:
//   generate --seed N [--count K] [--model stub|<name>] [--date YYYY-MM-DD]   write batch, validate, register in ledger
//   validate --batch ID                                                      re-run validation
//   score    --batch ID                                                      score once with runFixture (status new -> scored)
//   promote  --batch ID                                                      scored -> dev (after the result is reported)
//   list                                                                     print the ledger
// `--root DIR` moves batches/, results/ and ledger.json (tests use a temp dir). The real model path reads
// VALISE_MODEL_BASE_URL and VALISE_MODEL_API_KEY from the environment; keys are never printed or stored.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { DISPLAY_TIME_ZONE } from '../recall-stress/fixtures.mjs';
import { runFixture } from '../recall-stress/run.mjs';
import { generateBatch, realClient } from './generate.mjs';
import { findEntry, readLedger, registerBatch, transition, writeLedger } from './ledger.mjs';
import { STUB_MODEL, StubClient } from './stub.mjs';
import { loadFrozenScenarios, validateBatch } from './validate.mjs';

export const DEFAULT_ROOT = fileURLToPath(new URL('.', import.meta.url));
const paths = (root) => ({
  ledger: join(root, 'ledger.json'),
  batch: (id) => join(root, 'batches', `${id}.json`),
  result: (id) => join(root, 'results', `${id}.json`),
});
const today = () => new Date().toISOString().slice(0, 10);

function loadPrior(root, ledger, exceptId) {
  const p = paths(root);
  return ledger.batches
    .filter((b) => b.batchId !== exceptId && b.status !== 'invalid' && existsSync(p.batch(b.batchId)))
    .map((b) => JSON.parse(readFileSync(p.batch(b.batchId), 'utf8')));
}

/** Generate, validate and register. An invalid batch is still written and recorded (status invalid), never scored. */
export async function generateAndRegister({ root = DEFAULT_ROOT, client, generatorModel, seed, count, date = today(), frozen }) {
  const p = paths(root);
  const ledger = readLedger(p.ledger);
  const batch = await generateBatch({ client, seed, count, generatorModel, date });
  const validation = validateBatch(batch, { frozen: frozen ?? loadFrozenScenarios(), prior: loadPrior(root, ledger) });
  const entry = registerBatch(ledger, batch, { valid: validation.ok, failedChecks: validation.failures.map((f) => f.check) });
  mkdirSync(join(root, 'batches'), { recursive: true });
  writeFileSync(p.batch(batch.batchId), JSON.stringify({ ...batch, validation }, null, 2) + '\n');
  writeLedger(p.ledger, ledger);
  return { batch, validation, entry };
}

export function validateStored({ root = DEFAULT_ROOT, batchId, frozen }) {
  const p = paths(root);
  const ledger = readLedger(p.ledger);
  const batch = JSON.parse(readFileSync(p.batch(batchId), 'utf8'));
  return validateBatch(batch, { frozen: frozen ?? loadFrozenScenarios(), prior: loadPrior(root, ledger, batchId) });
}

/** Per-protection tallies from the runFixture probe records. */
export function breakdown(scenarios, probes) {
  const protection = new Map(scenarios.map((s) => [s.id, s.protection]));
  const out = {};
  for (const probe of probes) {
    const key = protection.get(probe.scenarioId);
    const row = (out[key] ??= { probes: 0, positives: 0, positivesWithAllExpectedInContext: 0, abstentions: 0, probesWithForbiddenOrWrongVersionContext: 0 });
    row.probes++;
    if (probe.shouldAbstain) row.abstentions++;
    else {
      row.positives++;
      if (probe.missedExpectedItemIds.length === 0) row.positivesWithAllExpectedInContext++;
    }
    if (probe.injectedForbiddenOrWrongVersionItemIds.length > 0) row.probesWithForbiddenOrWrongVersionContext++;
  }
  return out;
}

/** Score a `new` batch exactly once. The ledger moves to `scored` only after the result file is written. */
export function scoreBatch({ root = DEFAULT_ROOT, batchId, date = today(), frozen, observe }) {
  const p = paths(root);
  const ledger = readLedger(p.ledger);
  const entry = findEntry(ledger, batchId);
  assert.ok(entry, `Unknown batch ${batchId}`);
  assert.equal(entry.status, 'new', `Batch ${batchId} is ${entry.status}; only a new batch can be scored`);
  const batch = JSON.parse(readFileSync(p.batch(batchId), 'utf8'));
  const hash = createHash('sha256').update(JSON.stringify(batch.scenarios)).digest('hex');
  assert.equal(hash, entry.hash, 'Batch scenarios changed since they were registered');
  const validation = validateBatch(batch, { frozen: frozen ?? loadFrozenScenarios(), prior: loadPrior(root, ledger, batchId) });
  assert.ok(validation.ok, `Batch ${batchId} no longer validates: ${validation.failures.map((f) => f.check).join(', ')}`);
  const result = runFixture({ split: `synth:${batchId}`, hash, scenarios: batch.scenarios }, observe ? { observe } : undefined);
  const out = {
    batchId, seed: batch.seed, generatorModel: batch.generatorModel, scoredAt: date, fixtureHash: hash,
    displayTimeZone: DISPLAY_TIME_ZONE, scenarioCount: result.scenarioCount, aggregate: result.aggregate,
    byProtection: breakdown(batch.scenarios, result.probes), probes: result.probes,
  };
  mkdirSync(join(root, 'results'), { recursive: true });
  writeFileSync(p.result(batchId), JSON.stringify(out, null, 2) + '\n');
  transition(ledger, batchId, 'scored', date);
  writeLedger(p.ledger, ledger);
  return out;
}

export function promoteBatch({ root = DEFAULT_ROOT, batchId, date = today() }) {
  const p = paths(root);
  const ledger = readLedger(p.ledger);
  const entry = transition(ledger, batchId, 'dev', date);
  writeLedger(p.ledger, ledger);
  return entry;
}

async function cli() {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      seed: { type: 'string' }, count: { type: 'string' }, model: { type: 'string', default: STUB_MODEL },
      date: { type: 'string' }, batch: { type: 'string' }, root: { type: 'string', default: DEFAULT_ROOT },
    },
  });
  const [command] = positionals;
  const root = values.root;
  if (command === 'generate') {
    const seed = Number(values.seed);
    assert.ok(Number.isInteger(seed), 'generate needs --seed <integer>');
    const stub = values.model === STUB_MODEL;
    const client = stub ? new StubClient() : await realClient(values.model);
    const { batch, validation, entry } = await generateAndRegister({
      root, client, generatorModel: values.model, seed, count: values.count ? Number(values.count) : undefined, date: values.date,
    });
    console.log(JSON.stringify({ batchId: batch.batchId, status: entry.status, scenarios: batch.scenarios.length, failures: validation.failures, warnings: validation.warnings }, null, 2));
    if (!validation.ok) process.exitCode = 1;
    return;
  }
  if (command === 'list') return console.log(JSON.stringify(readLedger(paths(root).ledger), null, 2));
  assert.ok(values.batch, `${command} needs --batch <id>`);
  if (command === 'validate') {
    const validation = validateStored({ root, batchId: values.batch });
    console.log(JSON.stringify(validation, null, 2));
    if (!validation.ok) process.exitCode = 1;
  } else if (command === 'score') {
    const result = scoreBatch({ root, batchId: values.batch, date: values.date });
    console.log(JSON.stringify({ batchId: result.batchId, aggregate: result.aggregate, byProtection: result.byProtection }, null, 2));
  } else if (command === 'promote') {
    console.log(JSON.stringify(promoteBatch({ root, batchId: values.batch, date: values.date }), null, 2));
  } else {
    console.error('Usage: synth.mjs generate|validate|score|promote|list [--seed N --count K --model stub|name --batch ID --date D --root DIR]');
    process.exitCode = 2;
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  cli().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

// Batch ledger (E-synth-1 finish line, item 4). One entry per generated batch:
//   new -> scored -> dev      (invalid never scores; it is recorded so its seed is not reused silently)
// A batch is scored once. Only the orchestrator promotes `scored` to `dev`, after the result has been reported.

import assert from 'node:assert/strict';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';

export const STATUSES = ['new', 'scored', 'dev', 'invalid'];
const NEXT = { new: ['scored'], scored: ['dev'], dev: [], invalid: [] };

export function readLedger(path) {
  if (!existsSync(path)) return { batches: [] };
  const ledger = JSON.parse(readFileSync(path, 'utf8'));
  assert.ok(Array.isArray(ledger.batches), 'ledger has no batches array');
  return ledger;
}

export function writeLedger(path, ledger) {
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, JSON.stringify(ledger, null, 2) + '\n');
  renameSync(tmp, path);
}

export function findEntry(ledger, batchId) {
  return ledger.batches.find((b) => b.batchId === batchId);
}

/** Add a generated batch. `valid` false records it as invalid (with the failing check ids). */
export function registerBatch(ledger, { batchId, seed, generatorModel, createdAt, hash }, { valid, failedChecks = [] }) {
  assert.ok(!findEntry(ledger, batchId), `Batch ${batchId} is already in the ledger`);
  assert.ok(!ledger.batches.some((b) => b.seed === seed && b.status !== 'invalid'), `Seed ${seed} already has a usable batch`);
  const entry = {
    batchId, seed, generatorModel, createdAt, hash, status: valid ? 'new' : 'invalid',
    ...(valid ? {} : { failedChecks: [...new Set(failedChecks)].sort() }),
  };
  ledger.batches.push(entry);
  return entry;
}

export function transition(ledger, batchId, to, date) {
  const entry = findEntry(ledger, batchId);
  assert.ok(entry, `Unknown batch ${batchId}`);
  assert.ok(NEXT[entry.status]?.includes(to), `Batch ${batchId} is ${entry.status}; it cannot become ${to}`);
  entry.status = to;
  if (to === 'scored') entry.scoredAt = date;
  if (to === 'dev') entry.promotedAt = date;
  return entry;
}

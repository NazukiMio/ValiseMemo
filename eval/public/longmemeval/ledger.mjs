// Question-id ledger (docs/07 §7.8 rule 2): ids and status only, never dataset content.
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { drawSample } from './sample.mjs';

export const DEFAULT_LEDGER = join(dirname(fileURLToPath(import.meta.url)), 'ledger.json');
export const STATUSES = ['unused', 'scored', 'dev'];

export function emptyLedger(suite = 'longmemeval') {
  return { schemaVersion: 1, suite, entries: {}, runs: [] };
}
export function loadLedger(path = DEFAULT_LEDGER) {
  return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : emptyLedger();
}
export function saveLedger(ledger, path = DEFAULT_LEDGER) {
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, JSON.stringify(ledger, null, 2) + '\n');
  renameSync(tmp, path);
}

/** Add ids from the dataset that the ledger has not seen, as unused. */
export function register(ledger, questions) {
  for (const q of questions) ledger.entries[q.question_id] ??= { status: 'unused' };
  return ledger;
}
export const isUnused = (ledger) => (id) => ledger.entries[id]?.status === 'unused';
export const counts = (ledger) => {
  const out = { unused: 0, scored: 0, dev: 0 };
  for (const e of Object.values(ledger.entries)) out[e.status]++;
  return out;
};

/** Draw only unused ids. Does not mutate the ledger: ids are marked after the record is written. */
export function draw(ledger, questions, seed, perGroup = 12) {
  register(ledger, questions);
  return drawSample(questions, isUnused(ledger), seed, perGroup);
}

export function markScored(ledger, { runId, seed, date, ids }) {
  for (const id of ids) {
    const e = ledger.entries[id];
    if (!e || e.status !== 'unused') throw new Error(`Cannot mark ${id} scored: status is ${e?.status ?? 'missing'}.`);
  }
  for (const id of ids) ledger.entries[id] = { status: 'scored', runId, seed: String(seed), date };
  ledger.runs.push({ runId, seed: String(seed), date, ids: [...ids].sort(), promoted: false });
  return ledger;
}

/** After the run is reported to the user, its ids become the development pool. */
export function promote(ledger, runId) {
  const run = ledger.runs.find((r) => r.runId === runId);
  if (!run) throw new Error(`Unknown run ${runId}.`);
  for (const id of run.ids) if (ledger.entries[id]?.status === 'scored') ledger.entries[id].status = 'dev';
  run.promoted = true;
  return ledger;
}

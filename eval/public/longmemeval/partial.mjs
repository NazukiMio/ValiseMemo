#!/usr/bin/env node
// Build record.json from a run directory, also for a stopped run: node eval/public/longmemeval/partial.mjs <runDir>
// Marks complete:false until every sampled question (and the oracle pass, if on) is finished. Never touches the ledger.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FILES, buildRecord } from './progress.mjs';
import { summarize } from './run.mjs';

export function writePartialRecord(dir) {
  const target = join(dir, FILES.record);
  if (existsSync(target) && JSON.parse(readFileSync(target, 'utf8')).complete === true) throw new Error(`${target} is already a complete record; not overwriting.`);
  const record = buildRecord(dir, summarize);
  writeFileSync(target, JSON.stringify(record, null, 2) + '\n');
  return record;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const dir = process.argv[2];
  if (!dir) {
    console.error('Usage: node eval/public/longmemeval/partial.mjs <runDir>');
    process.exitCode = 2;
  } else {
    try {
      const r = writePartialRecord(resolve(dir));
      console.log(JSON.stringify({ complete: r.complete, finished: r.finished, total: r.scores.total, calls: r.models.totalCalls }, null, 2));
    } catch (e) {
      console.error(e.message);
      process.exitCode = 1;
    }
  }
}

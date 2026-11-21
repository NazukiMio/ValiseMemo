#!/usr/bin/env node
// Downloads LongMemEval into the cache OUTSIDE the repo, verifying pinned sha256. Never run by tests; the
// orchestrator asks the user before the first download. Refuses while any pin is still TODO-pin.
import { createHash } from 'node:crypto';
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { datasetPath } from './dataset.mjs';

export const PINS = {
  revision: 'TODO-pin',
  files: {
    s: { url: 'TODO-pin', sha256: 'TODO-pin' },
    oracle: { url: 'TODO-pin', sha256: 'TODO-pin' },
    judge_source: { url: 'TODO-pin', sha256: 'TODO-pin' },
  },
};

export function unpinned(pins = PINS) {
  return [pins.revision, ...Object.values(pins.files).flatMap((f) => [f.url, f.sha256])].some((v) => String(v).startsWith('TODO-pin'));
}

export async function fetchAll({ pins = PINS, fetchImpl = fetch, env = process.env, only } = {}) {
  if (unpinned(pins)) throw new Error('fetch refused: pins in fetch.mjs / SOURCE.md are still TODO-pin.');
  const done = [];
  for (const [name, pin] of Object.entries(pins.files)) {
    if (only && !only.includes(name)) continue;
    const target = name === 'judge_source' ? datasetPath('judge_source', env).replace(/\.json$/, '.py') : datasetPath(name, env);
    const res = await fetchImpl(pin.url);
    if (!res.ok) throw new Error(`fetch ${name}: HTTP ${res.status}`);
    const buf = Buffer.from(await res.arrayBuffer());
    const sum = createHash('sha256').update(buf).digest('hex');
    if (sum !== pin.sha256) throw new Error(`fetch ${name}: sha256 mismatch (got ${sum}); nothing written.`);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(`${target}.part`, buf);
    renameSync(`${target}.part`, target);
    done.push({ name, target, bytes: buf.length, sha256: sum });
  }
  return done;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  fetchAll().then((d) => console.log(JSON.stringify(d, null, 2)), (e) => { console.error(e.message); process.exitCode = 1; });
}

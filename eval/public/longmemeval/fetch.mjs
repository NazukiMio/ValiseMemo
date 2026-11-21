#!/usr/bin/env node
// Downloads LongMemEval into the cache OUTSIDE the repo, verifying pinned sha256. Never run by tests; the
// orchestrator asks the user before the first download. Refuses while any pin is still TODO-pin.
import { createHash } from 'node:crypto';
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cachePath } from './dataset.mjs';

// Pinned 2026-11-21. URLs are built from the repo and revision; the files were fetched and hash-checked by the orchestrator.
const HF = 'https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned/resolve/98d7416c24c778c2fee6e6f3006e7a073259d48f';
const GH = 'https://raw.githubusercontent.com/xiaowu0162/LongMemEval/9e0b455f4ef0e2ab8f2e582289761153549043fc';
export const PINS = {
  revision: { huggingface: '98d7416c24c778c2fee6e6f3006e7a073259d48f', github: '9e0b455f4ef0e2ab8f2e582289761153549043fc' },
  license: 'MIT',
  files: {
    s: { file: 'longmemeval_s_cleaned.json', url: `${HF}/longmemeval_s_cleaned.json`, bytes: 277383467, sha256: 'd6f21ea9d60a0d56f34a05b609c79c88a451d2ae03597821ea3d5a9678c3a442' },
    oracle: { file: 'longmemeval_oracle.json', url: `${HF}/longmemeval_oracle.json`, bytes: 15388478, sha256: '821a2034d219ab45846873dd14c14f12cfe7776e73527a483f9dac095d38620c' },
    judge_source: { file: 'evaluate_qa.py', url: `${GH}/src/evaluation/evaluate_qa.py`, bytes: 7436, sha256: 'ecce9c4c79dc89d99534ac17b383a5cbb5b9f0c69ee98adaf0684742e3d95251' },
    license: { file: 'LICENSE.upstream', url: `${GH}/LICENSE`, bytes: 1062, sha256: 'd3c4b9aa54759df6ded337978a6f3b55b75615e5e4525c3b82d7e2627d4b9732' },
  },
};

export function unpinned(pins = PINS) {
  return [...Object.values(pins.revision), ...Object.values(pins.files).flatMap((f) => [f.url, f.sha256])].some((v) => String(v).startsWith('TODO-pin'));
}

export async function fetchAll({ pins = PINS, fetchImpl = fetch, env = process.env, only } = {}) {
  if (unpinned(pins)) throw new Error('fetch refused: pins in fetch.mjs / SOURCE.md are still TODO-pin.');
  const done = [];
  for (const [name, pin] of Object.entries(pins.files)) {
    if (only && !only.includes(name)) continue;
    const target = cachePath(pin.file ?? `${name}.bin`, env);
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

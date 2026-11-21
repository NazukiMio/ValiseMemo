#!/usr/bin/env node
// Regenerates judge_prompts.json from the pinned upstream evaluate_qa.py (exact string copies, no paraphrase).
// Checks the source sha256 first. Output: <cache>/longmemeval/judge_prompts.json (override with --out).
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { cachePath } from './dataset.mjs';
import { PINS } from './fetch.mjs';
import { OFFICIAL_PROMPTS_FILE } from './judge.mjs';

/**
 * Parses get_anscheck_prompt: every `template = "<literal>"` is attributed to the branch condition above it
 * (`task in [...]`, `task == '...'`) and the final `else:` template is the abstention one.
 * Python string literals here use only \n escapes, so they are valid JSON strings.
 */
export function extractTemplates(source) {
  const lines = source.split('\n');
  const start = lines.findIndex((l) => l.startsWith('def get_anscheck_prompt'));
  if (start < 0) throw new Error('get_anscheck_prompt not found');
  const templates = {};
  let keys = null;
  for (let i = start + 1; i < lines.length; i++) {
    const l = lines[i];
    if (/^\S/.test(l)) break; // end of function
    const inList = /^\s+(?:el)?if task in \[(.*)\]:/.exec(l);
    const eq = /^\s+(?:el)?if task == '([^']+)':/.exec(l);
    if (inList) keys = [...inList[1].matchAll(/'([^']+)'/g)].map((m) => m[1]);
    else if (eq) keys = [eq[1]];
    else if (/^    else:/.test(l)) keys = ['abstention']; // the outer else (abstention)
    const t = /^\s+template = (".*")\s*$/.exec(l);
    if (t) {
      if (!keys) throw new Error(`template without a condition at line ${i + 1}`);
      const text = JSON.parse(t[1]);
      for (const k of keys) templates[k] = text;
    }
  }
  return templates;
}

const EXPECTED = ['abstention', 'knowledge-update', 'multi-session', 'single-session-assistant', 'single-session-preference', 'single-session-user', 'temporal-reasoning'];

export function build(sourcePath, { pin = PINS.files.judge_source } = {}) {
  const buf = readFileSync(sourcePath);
  const sum = createHash('sha256').update(buf).digest('hex');
  if (sum !== pin.sha256) throw new Error(`evaluate_qa.py sha256 mismatch (got ${sum}); refusing to extract.`);
  const templates = extractTemplates(buf.toString('utf8'));
  const got = Object.keys(templates).sort();
  if (JSON.stringify(got) !== JSON.stringify(EXPECTED)) throw new Error(`unexpected template keys: ${got.join(', ')}`);
  for (const [k, t] of Object.entries(templates)) if ((t.match(/\{\}/g) ?? []).length !== 3) throw new Error(`${k}: expected 3 {} slots`);
  return {
    source: { file: 'src/evaluation/evaluate_qa.py', sha256: sum, revision: PINS.revision.github },
    judge_model_upstream: 'gpt-4o-2024-08-06 (script default "gpt-4o"; also gpt-4o-mini-2024-07-18 and llama-3.1-70b-instruct), temperature 0, max_tokens 10, single user message',
    templates,
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const { values } = parseArgs({ options: { source: { type: 'string' }, out: { type: 'string' } } });
  const out = values.out ?? cachePath(OFFICIAL_PROMPTS_FILE);
  const data = build(values.source ?? cachePath(PINS.files.judge_source.file));
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, JSON.stringify(data, null, 2) + '\n');
  console.log(JSON.stringify({ out, source_sha256: data.source.sha256, templates: Object.keys(data.templates) }, null, 2));
}

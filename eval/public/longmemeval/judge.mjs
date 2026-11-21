// Judge. The official LongMemEval per-type judge prompts are NOT reproduced here (orchestrator decision): a real
// run loads them from the pinned upstream file after the approved fetch. Until then only the stub prompt exists.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { cacheRoot, isAbstention } from './dataset.mjs';

export const OFFICIAL_PROMPTS_FILE = 'judge_prompts.json';

/**
 * Loads `<cache>/longmemeval/judge_prompts.json`, produced by extract-judge.mjs from the pinned upstream
 * evaluate_qa.py: { source: {file, sha256, revision}, judge_model_upstream, templates: { <type|abstention>: "...{}...{}...{}" } }.
 * Templates are exact copies with upstream's positional `{}` slots (question, answer-or-rubric-or-explanation, response).
 */
export function loadOfficialPrompts(env = process.env) {
  const path = join(cacheRoot(env), 'longmemeval', OFFICIAL_PROMPTS_FILE);
  if (!existsSync(path)) {
    throw new Error(`Official judge prompts not available (${path}). Run extract-judge.mjs (it verifies the pinned source hash); prompts are never written from memory.`);
  }
  const data = JSON.parse(readFileSync(path, 'utf8'));
  if (!data.source || !data.templates) throw new Error('judge_prompts.json needs "source" and "templates".');
  return data;
}

export function stubPrompt(q, response) {
  return { system: 'stub judge', user: `Gold: ${q.answer}\nAbstain: ${isAbstention(q)}\nResponse: ${response}` };
}

/** Python str.format with three positional `{}` slots, filled in order. */
function fill(template, values) {
  let i = 0;
  return template.replace(/\{\}/g, () => values[i++]);
}

/** @returns {{ correct: boolean, raw: string }} */
export async function judgeAnswer(chain, prompts, q, response) {
  let prompt;
  if (prompts === null) prompt = stubPrompt(q, response);
  else {
    const key = isAbstention(q) ? 'abstention' : q.question_type;
    const t = prompts.templates[key];
    if (!t) throw new Error(`No official judge template for ${key}.`);
    // Upstream sends the filled template as the only (user) message.
    prompt = { system: '', user: fill(t, [q.question, String(q.answer), response]) };
  }
  const raw = await chain.judge(prompt);
  // Upstream: label = 'yes' in response.strip().lower() (substring match).
  return { correct: String(raw).trim().toLowerCase().includes('yes'), raw: String(raw).slice(0, 200) };
}

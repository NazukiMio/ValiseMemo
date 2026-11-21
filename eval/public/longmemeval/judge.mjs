// Judge. The official LongMemEval per-type judge prompts are NOT reproduced here (orchestrator decision): a real
// run loads them from the pinned upstream file after the approved fetch. Until then only the stub prompt exists.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { cacheRoot, isAbstention } from './dataset.mjs';

export const OFFICIAL_PROMPTS_FILE = 'judge_prompts.json';

/**
 * PLACEHOLDER LOADER. Expects `<cache>/longmemeval/judge_prompts.json`:
 *   { "source": "<pinned upstream file + revision>", "templates": { "<question_type>": "...{question}...{answer}...{response}...", "abstention": "..." } }
 * Producing that file from the pinned upstream evaluation script is a follow-up that needs the fetched source
 * (TODO-pin, E-lme-1 report "what is left"). Until it exists, a real run refuses to start.
 */
export function loadOfficialPrompts(env = process.env) {
  const path = join(cacheRoot(env), 'longmemeval', OFFICIAL_PROMPTS_FILE);
  if (!existsSync(path)) {
    throw new Error(`Official judge prompts not available (${path}). Fetch the pinned upstream evaluation source first; prompts are never written from memory.`);
  }
  const data = JSON.parse(readFileSync(path, 'utf8'));
  if (!data.source || !data.templates) throw new Error('judge_prompts.json needs "source" and "templates".');
  return data;
}

export function stubPrompt(q, response) {
  return { system: 'stub judge', user: `Gold: ${q.answer}\nAbstain: ${isAbstention(q)}\nResponse: ${response}` };
}

function fill(template, vars) {
  return template.replace(/\{(question|answer|response)\}/g, (_, k) => vars[k]);
}

/** @returns {{ correct: boolean, raw: string }} */
export async function judgeAnswer(chain, prompts, q, response) {
  let prompt;
  if (prompts === null) prompt = stubPrompt(q, response);
  else {
    const key = isAbstention(q) ? 'abstention' : q.question_type;
    const t = prompts.templates[key];
    if (!t) throw new Error(`No official judge template for ${key}.`);
    prompt = { system: 'You are a careful grader.', user: fill(t, { question: q.question, answer: String(q.answer), response }) };
  }
  const raw = await chain.judge(prompt);
  return { correct: /\byes\b/i.test(raw), raw: String(raw).slice(0, 200) };
}

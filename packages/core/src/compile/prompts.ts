// Loads the English templates in packages/prompts/ and renders a ModelRequest.

import { readFileSync } from 'node:fs';
import type { CompileTask, ModelRequest } from './model.ts';

const PROMPTS_DIR = new URL('../../../prompts/', import.meta.url);
const cache = new Map<string, string>();

function read(name: string): string {
  let t = cache.get(name);
  if (t === undefined) {
    t = readFileSync(new URL(name, PROMPTS_DIR), 'utf8');
    cache.set(name, t);
  }
  return t;
}

export const FIXTURES_DIR = new URL('../../../prompts/fixtures/', import.meta.url).pathname;

/** Renders `<task>.md` with `<task>.examples.json` and the given values. */
export function buildRequest(task: CompileTask, values: Record<string, string>): ModelRequest {
  const template = read(`${task}.md`);
  const examples = (JSON.parse(read(`${task}.examples.json`)) as unknown[]).map((e) => JSON.stringify(e)).join('\n');
  const filled = template.replace(/\{\{(\w+)\}\}/g, (_, k: string) => (k === 'examples' ? examples : (values[k] ?? '')));
  const [system = '', user = ''] = filled.split(/\n?---USER---\n/);
  return { task, tier: task === 'profile' ? 'main' : 'cheap', system: system.trim(), user: user.trim() };
}

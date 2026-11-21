// LongMemEval dataset access: field validation, grouping, date parsing, cache paths.
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const GROUPS = ['information_extraction', 'multi_session', 'temporal', 'knowledge_update', 'abstention'];
export const IE_SUBTYPES = ['single-session-user', 'single-session-assistant', 'single-session-preference'];
const TYPE_TO_GROUP = {
  'single-session-user': 'information_extraction',
  'single-session-assistant': 'information_extraction',
  'single-session-preference': 'information_extraction',
  'multi-session': 'multi_session',
  'temporal-reasoning': 'temporal',
  'knowledge-update': 'knowledge_update',
};

export function cacheRoot(env = process.env) {
  return env.VALISE_BENCH_CACHE || join(homedir(), '.cache', 'valisememo-bench');
}
export const DATASET_FILES = { s: 'longmemeval_s_cleaned.json', oracle: 'longmemeval_oracle.json' };
export function cachePath(file, env = process.env) {
  return join(cacheRoot(env), 'longmemeval', file);
}
export function datasetPath(variant, env = process.env) {
  const file = DATASET_FILES[variant];
  if (!file) throw new Error(`Unknown variant ${variant} (expected s or oracle).`);
  return cachePath(file, env);
}

export function isAbstention(q) {
  return String(q.question_id).endsWith('_abs');
}
export function groupOf(q) {
  if (isAbstention(q)) return 'abstention';
  const g = TYPE_TO_GROUP[q.question_type];
  if (!g) throw new Error(`Unknown question_type: ${q.question_type}`);
  return g;
}

/** "2023/05/20 (Sat) 02:21" -> unix seconds (UTC). */
export function parseDate(text) {
  const m = /^(\d{4})\/(\d{2})\/(\d{2})(?:\s*\([A-Za-z]+\))?(?:\s+(\d{1,2}):(\d{2}))?/.exec(String(text).trim());
  if (!m) throw new Error(`Unparseable date: ${JSON.stringify(text)}`);
  return Math.floor(Date.UTC(+m[1], +m[2] - 1, +m[3], +(m[4] ?? 0), +(m[5] ?? 0)) / 1000);
}

const REQUIRED = ['question_id', 'question_type', 'question', 'answer', 'question_date', 'haystack_dates', 'haystack_session_ids', 'haystack_sessions', 'answer_session_ids'];

export function validateQuestions(list) {
  if (!Array.isArray(list)) throw new Error('Dataset must be a JSON array.');
  for (const q of list) {
    for (const f of REQUIRED) if (!(f in q)) throw new Error(`Question ${q.question_id ?? '?'} lacks field ${f}`);
    const n = q.haystack_sessions.length;
    if (q.haystack_dates.length !== n || q.haystack_session_ids.length !== n) throw new Error(`Question ${q.question_id}: haystack arrays differ in length`);
    groupOf(q);
  }
  return list;
}

export function loadDataset(path) {
  return validateQuestions(JSON.parse(readFileSync(path, 'utf8')));
}

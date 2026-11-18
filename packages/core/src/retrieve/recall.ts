import type { Db } from '../store/db.ts';
import { aliasesOf, type ItemRow } from '../store/items.ts';
import { currentTick } from '../store/records.ts';
import { resolveConfig, type RetrieveConfig } from './config.ts';
import { evaluateRule } from './rules.ts';
import { score } from './score.ts';
import { TextIndex } from './text-index.ts';
import { analyze, relevanceOf, topicMatch, type Analysis } from './tokenize.ts';
import { renderEntryLines } from './render.ts';
import { estimateTokens } from './tokens.ts';
import type { RecallEntry, RecallResult, RecallTrigger } from './types.ts';

export interface RecallInput {
  /** Text to recall for: the user's message, or an assistant search string. */
  query: string;
  trigger: RecallTrigger;
  /** Unix seconds; default now. */
  now?: number;
  /** Interaction tick; default the store's current tick. */
  tick?: number;
  /** Scopes the current topic touches (`project:x`, `person:y`); `global` items always pass. */
  scopes?: string[];
  /** Item ids already shown elsewhere (the resident profile): never recalled again. */
  exclude?: Iterable<string>;
  /** Optional vector-recall results, unioned with the FTS candidates (05 §5.3 step 1). Relevance 0..1. */
  extraCandidates?: { item_id: string; relevance: number }[];
  config?: Partial<RetrieveConfig>;
}

interface Pooled {
  item: ItemRow;
  text: Analysis;
}

function indexText(item: ItemRow): string {
  // `detail` of a rule item is its JSON spec, not prose.
  // Retrieval aliases (M-fix-14) are indexed with the text but never rendered.
  return [item.gist, item.condition, item.kind === 'rule' ? null : item.detail, ...aliasesOf(item)].filter(Boolean).join(' \n ');
}

/**
 * 05 §5.3 steps 1-4: recall, filter, score, assemble. Read-only: being recalled or injected never
 * touches use_count (step 5 lives in use.ts).
 */
export function recall(db: Db, input: RecallInput): RecallResult {
  const cfg = resolveConfig(input.config);
  const now = input.now ?? Math.floor(Date.now() / 1000);
  const tick = input.tick ?? currentTick(db);
  const excluded = new Set(input.exclude ?? []);
  const scopes = [...new Set(input.scopes ?? [])];

  // Filter: status, world-time validity, scope. candidate / superseded / archived never come in on their own.
  const rows = db
    .prepare(
      `SELECT * FROM items
       WHERE status IN ('tentative', 'confirmed', 'contested')
         AND item_id NOT IN (SELECT item_id FROM rewrite_queue)
         AND (valid_to_ts IS NULL OR valid_to_ts >= ?)
         AND (scope = 'global'${scopes.length ? ` OR scope IN (${scopes.map(() => '?').join(',')})` : ''})`,
    )
    .all(now, ...scopes) as unknown as ItemRow[];
  const pool = new Map<string, Pooled>();
  for (const item of rows) {
    if (excluded.has(item.item_id)) continue;
    pool.set(item.item_id, { item, text: analyze(indexText(item)) });
  }
  const empty: RecallResult = { trigger: input.trigger, now, entries: [], tokens: 0, droppedForBudget: [] };
  if (pool.size === 0) return empty;

  // Recall: FTS candidates ∪ extra (vector) candidates.
  const queryAnalysis = analyze(input.query);
  const matched = new Map<string, number>(); // item_id -> relevance override from extra candidates
  const index = new TextIndex([...pool.values()].map((p) => ({ id: p.item.item_id, text: indexText(p.item) })));
  try {
    for (const hit of index.search(input.query, cfg.candidate_limit)) matched.set(hit.id, 0);
  } finally {
    index.close();
  }
  for (const c of input.extraCandidates ?? []) if (pool.has(c.item_id)) matched.set(c.item_id, Math.max(matched.get(c.item_id) ?? 0, c.relevance));

  const relevanceFor = (id: string): number => {
    const p = pool.get(id)!;
    return Math.max(relevanceOf(queryAnalysis, p.text), matched.get(id) ?? 0);
  };

  // A matched exception brings its parent; a matched parent brings all its exceptions. Orphans are dropped.
  const childrenOf = new Map<string, string[]>();
  for (const p of pool.values()) {
    if (p.item.parent_id) {
      const list = childrenOf.get(p.item.parent_id) ?? [];
      list.push(p.item.item_id);
      childrenOf.set(p.item.parent_id, list);
    }
  }
  const roots = new Set<string>();
  for (const id of matched.keys()) {
    const parentId = pool.get(id)!.item.parent_id;
    if (parentId === null) roots.add(id);
    else if (pool.has(parentId)) roots.add(parentId);
  }

  const mayShow = (id: string, relevance: number): boolean => {
    const it = pool.get(id)!.item;
    // The user themself brought the topic up: their own message touches the item's topic (05 §5.3, M-fix-14).
    const topic =
      input.trigger === 'user_message' &&
      topicMatch(queryAnalysis, pool.get(id)!.text, cfg.use_relevance_threshold, aliasesOf(it).map(analyze));
    // 06 §6.2: sealed is never injected; private only on topic (M-priv-1).
    if (it.visibility === 'sealed') return false;
    if (it.visibility === 'private' && !topic) return false;
    // Suppressed items stay out unless the user themself brings the topic up.
    return !it.suppressed || topic;
  };

  const toEntry = (id: string): RecallEntry => {
    const { item } = pool.get(id)!;
    const relevance = relevanceFor(id);
    return {
      item,
      score: score(item, relevance, tick, cfg),
      relevance,
      children: [],
      ruleToday: item.kind === 'rule' ? evaluateRule(item, { now, config: cfg }) : null,
      counterclaim: item.status === 'contested' ? counterclaimOf(db, item.item_id, cfg.gist_max_chars) : null,
    };
  };

  const groups: { entry: RecallEntry; groupScore: number }[] = [];
  for (const rootId of roots) {
    const entry = toEntry(rootId);
    if (!mayShow(rootId, entry.relevance)) continue;
    for (const childId of childrenOf.get(rootId) ?? []) {
      const child = toEntry(childId);
      if (mayShow(childId, child.relevance)) entry.children.push(child);
    }
    entry.children.sort(byScore);
    groups.push({ entry, groupScore: Math.max(entry.score, ...entry.children.map((c) => c.score)) });
  }
  groups.sort((a, b) => b.groupScore - a.groupScore || (a.entry.item.item_id < b.entry.item.item_id ? -1 : 1));

  // Assemble: by score until the budget is used; a group goes in whole or not at all. A group that
  // does not fit is skipped and smaller ones behind it may still fit.
  const ctx = { now, config: cfg };
  const placeholder = () => '#a1';
  const entries: RecallEntry[] = [];
  const droppedForBudget: string[] = [];
  let tokens = 0;
  for (const { entry } of groups) {
    const cost = estimateTokens(renderEntryLines(entry, placeholder, ctx).join('\n'));
    if (tokens + cost <= cfg.retrieval_budget_tokens) {
      entries.push(entry);
      tokens += cost;
    } else {
      droppedForBudget.push(entry.item.item_id);
    }
  }
  return { trigger: input.trigger, now, entries, tokens, droppedForBudget };
}

function byScore(a: RecallEntry, b: RecallEntry): number {
  return b.score - a.score || (a.item.item_id < b.item.item_id ? -1 : 1);
}

/** Other side of a contested item: its latest contradicting evidence from a non-low-trust record. */
function counterclaimOf(db: Db, itemId: string, maxChars: number): string | null {
  const r = db
    .prepare(
      `SELECT r.content FROM item_evidence e JOIN records r ON r.record_id = e.record_id
       WHERE e.item_id = ? AND e.relation = 'contradicts' AND r.trust != 'low'
       ORDER BY r.ts DESC, r.rowid DESC LIMIT 1`,
    )
    .get(itemId) as { content: string } | undefined;
  if (!r) return null;
  const chars = [...r.content.replace(/\s+/g, ' ').trim()];
  return chars.length > maxChars ? `${chars.slice(0, maxChars).join('')}…` : chars.join('');
}

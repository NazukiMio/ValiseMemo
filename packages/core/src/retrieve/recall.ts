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

  // M-fix-18: for a private item, an alias counts only if it does not also occur in an open memory (gist, condition,
  // detail or aliases): a word that names an open memory (a person, a place) is everyday vocabulary, not the
  // private topic. All eligible open rows count, including profile items excluded from the pool.
  let openTerms: Set<string>[] | null = null;
  const inOpenItem = (alias: Analysis): boolean => {
    openTerms ??= rows.filter((r) => r.visibility === 'open').map((r) => new Set(analyze(indexText(r)).terms.map((t) => t.term)));
    const want = alias.terms.map((t) => t.term);
    return want.length > 0 && openTerms.some((set) => want.every((t) => set.has(t)));
  };
  const aliasesFor = (it: ItemRow): Analysis[] => {
    const all = aliasesOf(it).map(analyze);
    return it.visibility === 'private' ? all.filter((a) => !inOpenItem(a)) : all;
  };

  const mayShow = (id: string, relevance: number): boolean => {
    const it = pool.get(id)!.item;
    // The user themself brought the topic up: their own message touches the item's topic (05 §5.3, M-fix-14).
    const topic =
      input.trigger === 'user_message' &&
      topicMatch(queryAnalysis, pool.get(id)!.text, cfg.use_relevance_threshold, aliasesFor(it));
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

  // Siblings (M-fix-15): one user statement is often split into several items (a fact, a preference, a
  // procedure). A directly recalled item brings the others that cite the same user record as origin or
  // supports; context links and assistant records do not count. Siblings come after the direct matches, in the
  // same budget, and never bring siblings of their own. Each passes the pool filters (status, validity, scope,
  // rewrite queue, profile exclusion) and its own visibility rule against the item it came with: a private one
  // brings private and open ones; an open item brings open siblings only, and only with sibling_open_roots (off by
  // default: on a mixed-topic store it tripled open recall); sealed and suppressed never come.
  if (cfg.sibling_max_per_item > 0 && cfg.sibling_max_total > 0) {
    const shown = new Set([...entries.flatMap((e) => [e.item.item_id, ...e.children.map((c) => c.item.item_id)]), ...droppedForBudget]);
    const siblingsOf = db.prepare(
      `SELECT DISTINCT e2.item_id FROM item_evidence e1
       JOIN records r ON r.record_id = e1.record_id AND r.source = 'user'
       JOIN item_evidence e2 ON e2.record_id = e1.record_id
       WHERE e1.item_id = ? AND e1.relation IN ('origin', 'supports')
         AND e2.relation IN ('origin', 'supports') AND e2.item_id != e1.item_id`,
    );
    let total = 0;
    for (const root of [...entries]) {
      if (total >= cfg.sibling_max_total) break;
      const rootVis = root.item.visibility;
      if (rootVis !== 'private' && !cfg.sibling_open_roots) continue;
      const found: RecallEntry[] = [];
      for (const { item_id } of siblingsOf.all(root.item.item_id) as { item_id: string }[]) {
        const p = pool.get(item_id);
        if (!p || shown.has(item_id) || p.item.parent_id !== null || p.item.suppressed) continue;
        const vis = p.item.visibility;
        if (vis === 'sealed' || (vis === 'private' && rootVis !== 'private')) continue;
        found.push(toEntry(item_id));
      }
      found.sort(byScore);
      let taken = 0;
      for (const sib of found) {
        if (taken >= cfg.sibling_max_per_item || total >= cfg.sibling_max_total) break;
        sib.via = root.item.item_id;
        shown.add(sib.item.item_id);
        const cost = estimateTokens(renderEntryLines(sib, placeholder, ctx).join('\n'));
        if (tokens + cost > cfg.retrieval_budget_tokens) {
          droppedForBudget.push(sib.item.item_id);
          continue;
        }
        entries.push(sib);
        tokens += cost;
        taken++;
        total++;
      }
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

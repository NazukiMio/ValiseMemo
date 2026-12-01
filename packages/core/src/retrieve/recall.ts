import { createHash } from 'node:crypto';
import type { Db } from '../store/db.ts';
import { aliasesOf, type ItemRow } from '../store/items.ts';
import { isPersonItem, matchMentionedPeople, personAliases, personIdFromSubject } from '../store/people.ts';
import { experienceForbiddenIds, experienceVisibleRecordText } from '../store/experience.ts';
import { experiencePersonalTask, experiencePriorUserText, userIsSubject, type ExperienceRecallAuthority } from './experience-policy.ts';
import { currentTick } from '../store/records.ts';
import { resolveConfig, type RetrieveConfig } from './config.ts';
import { currentRecallRows, REWRITE_FILTER, scopeFilterFor } from './eligible.ts';
import { queryKey, rowKey, type RecallCandidate } from './hybrid.ts';
import { liveCues } from '../store/cues.ts';
import { hybridTopicFrame, resolveHybridRecall, type HybridRecallConfig } from './hybrid-policy.ts';
import { evaluateRule } from './rules.ts';
import { score } from './score.ts';
import { TextIndex } from './text-index.ts';

interface CachedTextIndex {
  key: string;
  index: TextIndex;
}

const TEXT_INDEX_CACHE = new WeakMap<Db, { bigrams?: CachedTextIndex; words?: CachedTextIndex }>();

function cachedTextIndex(db: Db, channel: 'bigrams' | 'words', rows: readonly { id: string; text: string }[]): TextIndex {
  const hash = createHash('sha256');
  for (const r of rows) {
    hash.update(r.id);
    hash.update('\0');
    hash.update(r.text);
    hash.update('\n');
  }
  const key = hash.digest('hex');
  let slot = TEXT_INDEX_CACHE.get(db);
  if (!slot) {
    slot = {};
    TEXT_INDEX_CACHE.set(db, slot);
  }
  const hit = slot[channel];
  if (hit && hit.key === key) return hit.index;
  if (hit) hit.index.close();
  const index = new TextIndex(rows, channel);
  slot[channel] = { key, index };
  return index;
}
import { analyze, chineseWords, relevanceOf, topicMatch, type Analysis } from './tokenize.ts';
import { historyAnchor, historyTopic, supportsHistoryValue } from './history.ts';
import { renderEntryLines } from './render.ts';
import { estimateTokens } from './tokens.ts';
import type { RecallEntry, RecallResult, RecallTrigger } from './types.ts';
import { isPrivateLevel, privacyClass } from '../iam/level.ts';
import { canRead, evaluate, type Principal } from '../iam/policy.ts';
import { MAIN } from '../iam/builtin.ts';

export type RecallObservation =
  | { stage: 'candidate'; channel: 'bigrams' | 'words' | 'semantic' | 'history' | 'cue' | 'rerank' | 'mesh'; item_id: string; similarity?: number; via?: 'item' | 'cue' | 'rerank' }
  | { stage: 'gate'; item_id: string; decision: 'pass' | 'ineligible' | 'intent' | 'privacy' | 'suppressed' | 'relevance' };

export interface RecallOptions {
  /** Optional vector-recall results, unioned with the FTS candidates (05 §5.3 step 1). Relevance 0..1. */
  extraCandidates?: RecallCandidate[];
  /** Presence opts into Chinese word FTS, relevance-first ranking and abstention. */
  hybrid?: HybridRecallConfig;
  observe?: (observation: RecallObservation) => void;
  /** Host-verified Hermes policy. Legacy recall keeps its existing behavior. */
  experience?: ExperienceRecallAuthority;
  /** Who reads (iam/). Default `main`. The topic and frame tests stay here; the read decision is iam/policy.ts evaluate. */
  principal?: Principal;
  /**
   * Narrow the query to the proved owner task's topic (default true). The topic and care policies (§11.8 R1, R2)
   * recall on the user's whole message, as the lab measured them; the owner proof is then only a context input.
   */
  ownerTaskRewrite?: boolean;
}

export interface RecallInput extends RecallOptions {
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
  config?: Partial<RetrieveConfig>;
}

interface Pooled {
  item: ItemRow;
  text: Analysis;
  indexText: string;
  aliases: Analysis[];
  sleepText: Analysis | null;
}

const SLEEP_SHORT = '睡不好';
const SLEEP_LONG = '睡得不好';

function normalizeSleep(text: string): Analysis {
  return analyze(text.replaceAll(SLEEP_SHORT, SLEEP_LONG));
}

function indexText(item: ItemRow, aliases = aliasesOf(item)): string {
  // `detail` of a rule item is its JSON spec, not prose.
  // Retrieval aliases (M-fix-14) are indexed with the text but never rendered.
  return [item.gist, item.condition, item.kind === 'rule' ? null : item.detail, ...aliases].filter(Boolean).join(' \n ');
}

export interface TurnFrame {
  ownerTask: { authorized: boolean; topic: string } | undefined;
  /** The topic frame (hybrid recall only). */
  frame: ReturnType<typeof hybridTopicFrame> | false | undefined;
  /** The text the topic tests run on. */
  query: string;
  mentionedPeople: ReturnType<typeof matchMentionedPeople>;
  /** Other people are named and the user is not a subject. */
  mentionedNonUserOnly: boolean;
}

/**
 * The context of a turn's private-read decision: the owner-task proof, the topic frame, the narrowed query and the
 * people it names. Shared by recall's gate and the agenda scan (AG-2), so both read private rows under one rule.
 */
export function turnFrame(
  db: Db, rawQuery: string, tick: number, hybrid: boolean, experience: ExperienceRecallAuthority | undefined, ownerTaskRewrite?: boolean,
): TurnFrame {
  const ownerTask = experience && experiencePersonalTask(rawQuery, experiencePriorUserText(db, tick, experience));
  const taskQuery = ownerTask?.authorized && ownerTaskRewrite !== false ? ownerTask.topic : rawQuery;
  const frame = hybrid && hybridTopicFrame(taskQuery);
  const query = frame ? frame.query : taskQuery;
  const mentionedPeople = matchMentionedPeople(db, query);
  const mentionedNonUserOnly = mentionedPeople.length > 0 && !userIsSubject(query);
  return { ownerTask, frame, query, mentionedPeople, mentionedNonUserOnly };
}

/**
 * 05 §5.3 steps 1-4: recall, filter, score, assemble. Read-only: being recalled or injected never
 * touches use_count (step 5 lives in use.ts).
 */
export function recall(db: Db, input: RecallInput): RecallResult {
  const cfg = resolveConfig(input.config);
  const hybrid = input.hybrid && resolveHybridRecall(input.hybrid);
  const observe = input.observe;
  const now = input.now ?? Math.floor(Date.now() / 1000);
  const tick = input.tick ?? currentTick(db);
  const experience = input.experience;
  const principal = input.principal ?? MAIN;
  const { ownerTask, frame, query, mentionedPeople, mentionedNonUserOnly } = turnFrame(db, input.query, tick, !!hybrid, experience, input.ownerTaskRewrite);
  const mentionedIds = new Set(mentionedPeople.map((p) => p.person_id));
  const peopleById = new Map(mentionedPeople.map((p) => [p.person_id, p]));
  // Notebook items (logically forgotten, C5) are hidden on every recall path; the experience path also drops items
  // with sensitive evidence (cloud).
  const blocked = experienceForbiddenIds(db, !!experience);
  if (experience && experience.authorized !== true) return { trigger: input.trigger, now, entries: [], tokens: 0, droppedForBudget: [] };
  const excluded = new Set(input.exclude ?? []);
  const scopes = [...new Set(input.scopes ?? [])];
  const rows = currentRecallRows(db, now, scopes, !!hybrid).filter((row) => !blocked.has(row.item_id));
  // Write-time cues (P4-cue-1) for the row's current key: indexed with the aliases, never rendered.
  const cuesOf = liveCues(db, rows, rowKey);
  const keysOf = (item: ItemRow): string[] => {
    const cues = cuesOf.get(item.item_id);
    return cues ? [...new Set([...aliasesOf(item), ...cues])] : aliasesOf(item);
  };

  const isUser = input.trigger === 'user_message';
  const pastTopic = isUser ? historyTopic(query) : null;
  const historyReadable = (item: ItemRow): boolean => canRead(principal, item, { surface: 'history' });
  const anchor = pastTopic ? historyAnchor(rows, pastTopic, cfg.use_relevance_threshold, now, historyReadable) : null;
  // Follow one link. An ineligible or forgotten predecessor cannot select an older version.
  const predecessorRow = anchor?.supersedes_id && !excluded.has(anchor.supersedes_id)
    ? db.prepare(
      `SELECT * FROM items WHERE item_id = ? AND tier = 'memory' AND kind = 'fact' AND status = 'superseded'
       AND suppressed = 0 AND parent_id IS NULL AND valid_to_ts <= ?
       AND (valid_from_ts IS NULL OR valid_from_ts <= valid_to_ts)
       AND ${REWRITE_FILTER} AND ${scopeFilterFor(scopes)}`,
    ).get(anchor.supersedes_id, now, ...scopes) as ItemRow | undefined
    : undefined;
  const predecessor = predecessorRow && historyReadable(predecessorRow) ? predecessorRow : undefined;
  const previous = predecessor && !blocked.has(predecessor.item_id) && pastTopic && supportsHistoryValue(pastTopic, predecessor) ? predecessor : undefined;
  if (predecessor) observe?.({ stage: 'candidate', channel: 'history', item_id: predecessor.item_id });

  const sleepVariants = isUser ? [
    ...(query.includes(SLEEP_SHORT) ? [SLEEP_LONG] : []),
    ...(query.includes(SLEEP_LONG) ? [SLEEP_SHORT] : []),
  ] : [];
  const sleepQuery = sleepVariants.length ? normalizeSleep(query) : null;
  // Eligible open rows include profile items excluded from recall. Under legacy/restricted roles, their terms gate private aliases.
  const legacyPrivateAliasGuard = principal.id !== 'main' || principal.groups.some((g) => g.name === 'main-legacy');
  let openTerms: Set<string>[] | null = null;
  const inOpenItem = (alias: Analysis): boolean => {
    openTerms ??= rows.filter((r) => r.visibility === 'open').map((r) => new Set(analyze(indexText(r, keysOf(r))).terms.map((t) => t.term)));
    const want = alias.terms.map((t) => t.term);
    return want.length > 0 && openTerms.some((set) => want.every((t) => set.has(t)));
  };
  const pool = new Map<string, Pooled>();
  for (const item of rows) {
    if (excluded.has(item.item_id)) continue;
    const pid = personIdFromSubject(item.subject);
    if (isPersonItem(item) && (!pid || !mentionedIds.has(pid))) continue;
    const person = pid ? peopleById.get(pid) : undefined;
    const personTerms = person && item.visibility === 'open'
      ? [person.display_name, ...personAliases(person), ...(person.relation ? [person.relation] : [])]
      : [];
    const aliases = keysOf(item).map((text) => ({ text, analysis: analyze(text) }))
      .filter((a) => item.visibility !== 'private' || !legacyPrivateAliasGuard || !inOpenItem(a.analysis));
    const text = indexText(item, [...aliases.map((a) => a.text), ...personTerms]);
    // Equivalence uses the item's own prose. Aliases still go through the ordinary collision check.
    const prose = item.visibility === 'private' && sleepQuery ? indexText(item, []) : '';
    const sleepText = sleepVariants.some((variant) => prose.includes(variant)) ? normalizeSleep(prose) : null;
    pool.set(item.item_id, { item, indexText: text, text: analyze(text), aliases: aliases.map((a) => a.analysis), sleepText });
  }
  const empty: RecallResult = { trigger: input.trigger, now, entries: [], tokens: 0, droppedForBudget: [] };
  if (pool.size === 0 && !previous && !observe) return empty;

  // Recall: FTS candidates ∪ extra (vector) candidates.
  const queryAnalysis = analyze(query);
  const matched = new Map<string, number>(); // item_id -> relevance override from supplemental candidates
  const indexedRows = [...pool.values()].map((p) => ({ id: p.item.item_id, text: p.indexText }));
  const index = cachedTextIndex(db, 'bigrams', indexedRows);
  for (const hit of index.search(query, cfg.candidate_limit)) {
    matched.set(hit.id, 0);
    observe?.({ stage: 'candidate', channel: 'bigrams', item_id: hit.id });
  }
  const words = new Set<string>();
  if (hybrid) {
    const wordIndex = cachedTextIndex(db, 'words', indexedRows);
    for (const hit of wordIndex.searchWords(query, cfg.candidate_limit)) {
      matched.set(hit.id, 0);
      words.add(hit.id);
      observe?.({ stage: 'candidate', channel: 'words', item_id: hit.id });
    }
  }
  // Candidate search on the alternate exact phrase applies only to private rows on a user turn.
  if (sleepQuery) {
    const equivalents = [...pool.values()].flatMap(({ item, sleepText }) => sleepText
      ? [{ id: item.item_id, relevance: relevanceOf(sleepQuery, sleepText) }]
      : []);
    equivalents.sort((a, b) => b.relevance - a.relevance || a.id.localeCompare(b.id));
    for (const hit of equivalents.slice(0, cfg.candidate_limit < 0 ? undefined : cfg.candidate_limit)) {
      matched.set(hit.id, hit.relevance);
    }
  }
  const semantic = new Map<string, number>();
  const semanticVia = new Map<string, 'item' | 'cue'>();
  const rerank = new Map<string, number>();
  const boundQueryKey = (input.extraCandidates?.length ?? 0) > 0 ? queryKey(input.query) : undefined;
  for (const c of input.extraCandidates ?? []) {
    const pooled = pool.get(c.item_id);
    if (!pooled || (c.rowKey !== undefined && c.rowKey !== rowKey(pooled.item)) ||
        (c.queryKey !== undefined && c.queryKey !== boundQueryKey) || !Number.isFinite(c.relevance)) {
      observe?.({ stage: 'gate', item_id: c.item_id, decision: 'ineligible' });
      continue;
    }
    const resemblance = hybrid ? Math.min(1, Math.max(0, c.relevance)) : c.relevance;
    if (c.via === 'rerank') {
      rerank.set(c.item_id, Math.max(rerank.get(c.item_id) ?? 0, resemblance));
      matched.set(c.item_id, Math.max(matched.get(c.item_id) ?? 0, resemblance));
      observe?.({ stage: 'candidate', channel: 'rerank', item_id: c.item_id, similarity: resemblance, via: 'rerank' });
      continue;
    }
    if (resemblance >= (semantic.get(c.item_id) ?? -Infinity)) semanticVia.set(c.item_id, c.via ?? 'item');
    semantic.set(c.item_id, Math.max(semantic.get(c.item_id) ?? 0, resemblance));
    matched.set(c.item_id, Math.max(matched.get(c.item_id) ?? 0, resemblance));
    observe?.({ stage: 'candidate', channel: 'semantic', item_id: c.item_id, similarity: resemblance, via: c.via ?? 'item' });
  }
  for (const [id, p] of pool) {
    if (isPersonItem(p.item) && p.item.visibility === 'open') {
      const pid = personIdFromSubject(p.item.subject);
      if (pid && mentionedIds.has(pid)) matched.set(id, Math.max(matched.get(id) ?? 0, 0.5 * cfg.person_gain));
    }
  }

  const queryWords = hybrid ? chineseWords(query) : [];
  const lexicalTopic = (id: string): boolean => {
    const { text, aliases, sleepText } = pool.get(id)!;
    return topicMatch(queryAnalysis, text, cfg.use_relevance_threshold, aliases) ||
      (sleepQuery !== null && sleepText !== null && topicMatch(sleepQuery, sleepText, cfg.use_relevance_threshold));
  };

  const wordTopic = (id: string): boolean => {
    if (!words.has(id)) return false;
    const documentWords = new Set(chineseWords(pool.get(id)!.indexText));
    const shared = new Set(queryWords.filter((word) => documentWords.has(word)));
    return shared.size >= 2;
  };

  const rerankTopic = (id: string): boolean => {
    const scoreVal = rerank.get(id);
    if (!hybrid || !isUser || scoreVal === undefined) return false;
    const { item } = pool.get(id)!;
    if (item.suppressed || item.visibility === 'sealed' || pastTopic) return false;
    const threshold = item.visibility === 'private' ? hybrid.rerankPrivateThreshold : hybrid.rerankOpenThreshold;
    return scoreVal >= threshold;
  };

  const vectorTopic = (id: string): boolean => {
    const similarity = semantic.get(id);
    if (!hybrid || !isUser || similarity === undefined) return false;
    const { item } = pool.get(id)!;
    if (item.suppressed || item.visibility === 'sealed' || pastTopic) return false;
    const cue = semanticVia.get(id) === 'cue';
    const threshold = item.visibility === 'private'
      ? (cue ? hybrid.cuePrivateSimilarity : hybrid.privateSimilarity)
      : (cue ? hybrid.cueOpenSimilarity : hybrid.openSimilarity);
    return similarity >= threshold;
  };

  const semanticTopic = (id: string): boolean => rerankTopic(id) || vectorTopic(id);

  const mentionFloorFor = (id: string): number => {
    const p = pool.get(id)!;
    if (!isPersonItem(p.item) || p.item.visibility !== 'open') return 0;
    const pid = personIdFromSubject(p.item.subject);
    return pid && mentionedIds.has(pid) ? 0.5 * cfg.person_gain : 0;
  };

  const meshRelevance = new Map<string, number>();

  const relevanceFor = (id: string): number => {
    const p = pool.get(id)!;
    const floor = mentionFloorFor(id);
    const mesh = meshRelevance.get(id) ?? 0;
    if (hybrid) {
      const lexical = lexicalTopic(id) || wordTopic(id) ? Math.max(relevanceOf(queryAnalysis, p.text), 0.5) : 0;
      const sem = Math.max(rerankTopic(id) ? rerank.get(id)! : 0, vectorTopic(id) ? semantic.get(id)! : 0);
      return Math.max(lexical, sem, floor, mesh);
    }
    return Math.max(relevanceOf(queryAnalysis, p.text), matched.get(id) ?? 0, floor, mesh);
  };

  const gate = (id: string): Extract<RecallObservation, { stage: 'gate' }>['decision'] => {
    const { item } = pool.get(id)!;
    // The level (docs/11 §11.15) is the one place that says what is private (c3) or sealed (c4).
    const level = privacyClass(item, cfg.privacy);
    if (frame && !query) return 'intent';
    const direct = isUser && lexicalTopic(id);
    const pid = personIdFromSubject(item.subject);
    if (isPersonItem(item)) {
      if (!pid || !mentionedIds.has(pid)) return 'intent';
      const personFrameBlocks = frame ? !frame.allowPersonTopic : false;
      const readable = evaluate(principal, 'memory:Read', item, {
        surface: 'turn',
        topical: isPrivateLevel(level) && (direct || semanticTopic(id)),
        ownerProof: experience ? (ownerTask?.authorized ? 'proved' : 'unproved') : 'none',
        frameBlocks: personFrameBlocks,
        strictCloud: !!experience && cfg.privacy_mode === 'strict' && experience.modelLocation !== 'local',
        privacy: cfg.privacy,
      }).allow;
      if (!readable && level === 'c4') return 'privacy';
      if (item.suppressed && (!direct || personFrameBlocks)) return 'suppressed';
      if (!readable) return 'privacy';
      return 'pass';
    }
    const userFrameBlocks = !!(frame && !frame.personal) || mentionedNonUserOnly;
    // The read decision is the policy's (iam/builtin.ts main-legacy encodes the rules that stood here). This
    // function supplies the context: the topic test, the owner-task proof, the frame and the route.
    const readable = evaluate(principal, 'memory:Read', item, {
      surface: 'turn',
      topical: isPrivateLevel(level) && (direct || semanticTopic(id)),
      ownerProof: experience ? (ownerTask?.authorized ? 'proved' : 'unproved') : 'none',
      frameBlocks: userFrameBlocks,
      strictCloud: !!experience && cfg.privacy_mode === 'strict' && experience.modelLocation !== 'local',
      privacy: cfg.privacy,
    }).allow;
    // A denied sealed item reports privacy before suppression, as before. Direct evidence can still recover a
    // suppressed item.
    if (!readable && level === 'c4') return 'privacy';
    if (item.suppressed && (!direct || userFrameBlocks)) return 'suppressed';
    if (!readable) return 'privacy';
    return 'pass';
  };

  // Lightweight 1-hop personal-lexicon mesh expansion (open -> open only, <= 4 additions).
  if (isUser && pool.size >= 4) {
    const termItems = new Map<string, Set<string>>();
    const aliasTermsById = new Map<string, Set<string>>();
    const openRootTerms = new Map<string, Set<string>>();
    let openCount = 0;
    for (const [id, p] of pool) {
      if (p.item.visibility !== 'open' || p.item.suppressed || p.item.parent_id !== null) continue;
      openCount++;
      const terms = new Set<string>();
      for (const t of p.text.terms) if (t.term.length >= 2) terms.add(t.term);
      const aTerms = new Set<string>();
      for (const a of p.aliases) {
        for (const t of a.terms) {
          if (t.term.length >= 2) {
            terms.add(t.term);
            aTerms.add(t.term);
          }
        }
      }
      openRootTerms.set(id, terms);
      if (aTerms.size) aliasTermsById.set(id, aTerms);
      for (const term of terms) {
        let bucket = termItems.get(term);
        if (!bucket) {
          bucket = new Set();
          termItems.set(term, bucket);
        }
        bucket.add(id);
      }
    }
    if (openCount >= 4) {
      const maxDf = Math.max(4, Math.floor(openCount * 0.15));
      const seeds = [...matched.keys()]
        .filter((id) => {
          const p = pool.get(id);
          return p && p.item.visibility === 'open' && !p.item.suppressed && p.item.parent_id === null
            && relevanceFor(id) >= 0.5 && gate(id) === 'pass';
        })
        .sort((a, b) => relevanceFor(b) - relevanceFor(a))
        .slice(0, 3);
      let added = 0;
      for (const seedId of seeds) {
        if (added >= 4) break;
        const seedRel = relevanceFor(seedId);
        const seedTerms = openRootTerms.get(seedId);
        if (!seedTerms?.size) continue;
        const seedAliases = aliasTermsById.get(seedId);
        const scores = new Map<string, { shared: number; aliasShared: number }>();
        for (const term of seedTerms) {
          const peers = termItems.get(term);
          if (!peers || peers.size < 2 || peers.size > maxDf) continue;
          const seedIsAlias = !!seedAliases?.has(term);
          for (const candId of peers) {
            if (candId === seedId || (matched.has(candId) && relevanceFor(candId) > 0)) continue;
            const slot = scores.get(candId) ?? { shared: 0, aliasShared: 0 };
            slot.shared++;
            if (seedIsAlias || aliasTermsById.get(candId)?.has(term)) slot.aliasShared++;
            scores.set(candId, slot);
          }
        }
        const picked = [...scores.entries()]
          .filter(([candId, s]) => (s.shared >= 2 || s.aliasShared >= 1) && gate(candId) === 'pass')
          .sort((a, b) => (b[1].shared + b[1].aliasShared) - (a[1].shared + a[1].aliasShared) || (a[0] < b[0] ? -1 : 1))
          .slice(0, 2);
        const rel = Math.min(0.65, seedRel * 0.78);
        for (const [candId] of picked) {
          if (added >= 4) break;
          meshRelevance.set(candId, Math.max(meshRelevance.get(candId) ?? 0, rel));
          matched.set(candId, Math.max(matched.get(candId) ?? 0, rel));
          observe?.({ stage: 'candidate', channel: 'mesh', item_id: candId });
          added++;
        }
      }
    }
  }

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
  const relevant = (id: string): boolean => !hybrid || relevanceFor(id) > 0;

  const toEntry = (id: string): RecallEntry => {
    const { item } = pool.get(id)!;
    const relevance = relevanceFor(id);
    return {
      item,
      score: score(item, relevance, tick, cfg),
      relevance,
      children: [],
      ruleToday: item.kind === 'rule' ? evaluateRule(item, { now, config: cfg }) : null,
      counterclaim: item.status === 'contested' ? counterclaimOf(db, item.item_id, cfg.gist_max_chars, !!experience) : null,
    };
  };

  // Trace only: an item whose lexical topic test passes only because of its cue keys is marked `cue`.
  const markCueLexical = (id: string): void => {
    if (!observe || !cuesOf.has(id) || !lexicalTopic(id)) return;
    const { item } = pool.get(id)!;
    const own = aliasesOf(item).map((text) => analyze(text))
      .filter((a) => item.visibility !== 'private' || !inOpenItem(a));
    if (!topicMatch(queryAnalysis, analyze(indexText(item, aliasesOf(item))), cfg.use_relevance_threshold, own)) {
      observe({ stage: 'candidate', channel: 'cue', item_id: id });
    }
  };

  const groups: { entry: RecallEntry; groupScore: number; relevance: number }[] = [];
  for (const rootId of roots) {
    const childIds = childrenOf.get(rootId) ?? [];
    const children = childIds.filter((id) => gate(id) === 'pass');
    let decision = gate(rootId);
    if (decision === 'pass' && !relevant(rootId) && !children.some(relevant)) decision = 'relevance';
    observe?.({ stage: 'gate', item_id: rootId, decision });
    if (decision !== 'pass') continue;
    markCueLexical(rootId);
    const entry = toEntry(rootId);
    for (const childId of childIds) {
      const childDecision = gate(childId);
      observe?.({ stage: 'gate', item_id: childId, decision: childDecision });
      if (childDecision === 'pass') { entry.children.push(toEntry(childId)); markCueLexical(childId); }
    }
    entry.children.sort(hybrid ? byRelevance : byScore);
    groups.push({
      entry,
      groupScore: Math.max(entry.score, ...entry.children.map((c) => c.score)),
      relevance: Math.max(entry.relevance, ...entry.children.map((c) => c.relevance)),
    });
  }
  // The exact requested predecessor is a standalone group in the standard scoring and budget path.
  if (previous) {
    const groupScore = score(previous, 1, tick, cfg);
    groups.push({
      entry: { item: previous, score: groupScore, relevance: 1, children: [], ruleToday: null, counterclaim: null },
      groupScore,
      relevance: 1,
    });
    observe?.({ stage: 'gate', item_id: previous.item_id, decision: 'pass' });
  }
  groups.sort((a, b) => (hybrid ? b.relevance - a.relevance : 0) || b.groupScore - a.groupScore ||
    (a.entry.item.item_id < b.entry.item.item_id ? -1 : 1));

  // Assemble: by score until the budget is used; a group goes in whole or not at all. A group that
  // does not fit is skipped and smaller ones behind it may still fit.
  const ctx = { now, config: cfg, includeReason: !!hybrid };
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
      if (root.item.status === 'superseded') continue;
      const rootVis = root.item.visibility;
      if (rootVis !== 'private' && !cfg.sibling_open_roots) continue;
      const found: RecallEntry[] = [];
      for (const { item_id } of siblingsOf.all(root.item.item_id) as { item_id: string }[]) {
        const p = pool.get(item_id);
        if (!p || shown.has(item_id) || p.item.parent_id !== null || p.item.suppressed) continue;
        const vis = p.item.visibility;
        // The policy decides what may ride along; a private sibling still needs a private root (structural).
        if (!canRead(principal, p.item, { surface: 'sibling' }) || (vis === 'private' && rootVis !== 'private')) continue;
        if ((hybrid || experience) && vis === 'private' && gate(item_id) !== 'pass') continue;
        found.push(toEntry(item_id));
      }
      found.sort(hybrid ? byRelevance : byScore);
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

function byRelevance(a: RecallEntry, b: RecallEntry): number {
  return b.relevance - a.relevance || byScore(a, b);
}

/** Other side of a contested item: its latest contradicting evidence from a non-low-trust record. */
function counterclaimOf(db: Db, itemId: string, maxChars: number, experience: boolean): string | null {
  const r = db
    .prepare(
      `SELECT r.record_id, r.content, e.quote FROM item_evidence e JOIN records r ON r.record_id = e.record_id
       WHERE e.item_id = ? AND e.relation = 'contradicts' AND r.trust != 'low'
       ORDER BY r.ts DESC, r.rowid DESC LIMIT 1`,
    )
    .get(itemId) as { record_id: string; content: string; quote: string | null } | undefined;
  if (!r) return null;
  const text = experience ? (r.quote && experienceVisibleRecordText(db, r).includes(r.quote) ? r.quote : '') : r.content;
  if (!text) return null;
  const chars = [...text.replace(/\s+/g, ' ').trim()];
  return chars.length > maxChars ? `${chars.slice(0, maxChars).join('')}…` : chars.join('');
}

// The v2 service's local vector channel (P3-vector-1, cues P4-cue-1). Item vectors persist in `item_vec_<model_key>`
// and cue vectors in `cue_vec_<model_key>`; a user turn embeds only its query, under a fixed fail-open timeout, and
// scores it against the stored vectors of the rows that are eligible right now. An item's similarity is taken from
// its own vector or its best cue vector, whichever clears its own threshold pair by more; the candidate says which
// (`via`) so recall applies that pair. Results enter recall() as `extraCandidates`, bound to the row and the redacted
// query, so recall's privacy gates (sealed never; private needs owner + semantic topicality) apply unchanged.

import { redact } from '../capture/redact.ts';
import { nowTs, tx, type Db } from '../store/db.ts';
import { cueId, cueRows } from '../store/cues.ts';
import {
  activateEmbedModel, pruneCueVectors, pruneVectors, readCueVectors, readVectors, storedCueIds, storedRowKeys, writeCueVectors,
  writeVectors,
} from '../store/vectors.ts';
import { loopbackEndpoint, embedLoopback, normalized, validatedVectors, type ResolvedEmbedding } from './embedding.ts';
import { queryKey, vectorDocuments, type IndexedDocument, type RecallCandidate } from './hybrid.ts';
import { hybridTopicFrame, type HybridRecallConfig } from './hybrid-policy.ts';

const EMBEDDING_LIMIT = 4096;
const BACKFILL_BATCH = 16;
export const BACKFILL_MAX_DOCS = 64;
const BACKFILL_TIMEOUT_MS = 60_000;

export type EmbedKind = 'query' | 'document';
export type VectorEmbedder = (inputs: readonly string[], kind: EmbedKind, signal: AbortSignal) => Promise<readonly (readonly number[])[]>;
export type ChannelState = 'off' | 'starting' | 'ready' | 'down';
/** `vector` = the channel ran (candidates may be empty); `lexical:<reason>` = the turn fell back to lexical only. */
export type VectorTurnState = 'vector' | 'vector:no-topic' | `lexical:${'off' | 'starting' | 'down' | 'timeout' | 'http' | 'bad-vectors' | 'error'}`;

export interface VectorOutcome {
  candidates: RecallCandidate[];
  state: VectorTurnState;
  /** Wall time of the channel on this turn (query embedding + scoring), ms. */
  ms: number;
  /** Eligible rows or live cues with no current vector (a backfill is due). */
  missing: number;
}

export interface BackfillResult {
  /** Item vectors written by this run. */
  embedded: number;
  /** Cue vectors written by this run. */
  cue_embedded: number;
  pruned: number;
  /** Item and cue vectors still missing after this run. */
  remaining: number;
  cue_remaining: number;
  eligible: number;
  cue_eligible: number;
  error?: string;
}

interface CueDocument { id: string; item_id: string; key: string; text: string }

function withTimeout<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(Object.assign(new Error('embedding timed out'), { name: 'TimeoutError' }));
    if (signal.aborted) return onAbort();
    signal.addEventListener('abort', onAbort, { once: true });
    p.then((v) => { signal.removeEventListener('abort', onAbort); resolve(v); },
      (e) => { signal.removeEventListener('abort', onAbort); reject(e); });
  });
}

function reasonOf(e: unknown, signal?: AbortSignal): 'timeout' | 'http' | 'bad-vectors' | 'down' | 'error' {
  const err = e as { name?: string; code?: string } | undefined;
  if (signal?.aborted || err?.name === 'TimeoutError' || err?.name === 'AbortError') return 'timeout';
  if (err?.code === 'EMBED_BAD') return 'bad-vectors';
  if (err?.code === 'EMBED_HTTP') return 'http';
  if (err?.code === 'ECONNREFUSED' || err?.code === 'ECONNRESET') return 'down';
  return 'error';
}

/** Always sends `input_type`: query and document encodings differ (jina prompt names), and a server that ignored the
 * difference would silently score queries as documents. The bundled sidecar rejects a request without it. */
export function httpEmbedder(cfg: ResolvedEmbedding, endpoint: string): VectorEmbedder {
  const url = loopbackEndpoint(endpoint);
  return (inputs, kind, signal) => embedLoopback(url, { model: cfg.model, input: inputs, input_type: kind }, signal);
}

const dot = (a: Float32Array, b: Float32Array): number => {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i]! * b[i]!;
  return s;
};

export class VectorChannel {
  readonly db: Db;
  readonly cfg: ResolvedEmbedding;
  state: ChannelState;
  last: { state: VectorTurnState; ms: number; candidates: number; via_cue: number } | null = null;
  /** Eligible rows / cues without a current vector, as seen by the last turn (the daemon kicks a backfill when > 0). */
  lastMissing = 0;
  #embedder: VectorEmbedder | null;
  #activated = false;
  /** item_id → stored vector; mirrors the table (this process is its only writer). */
  #cache: Map<string, { row_key: string; vec: Float32Array }> | null = null;
  /** cue_id → stored cue vector. */
  #cueCache: Map<string, { item_id: string; row_key: string; vec: Float32Array }> | null = null;

  constructor(db: Db, cfg: ResolvedEmbedding, opts: { embedder?: VectorEmbedder } = {}) {
    this.db = db;
    this.cfg = cfg;
    if (opts.embedder) {
      this.#embedder = opts.embedder;
      this.state = 'ready';
    } else if (cfg.endpoint) {
      this.#embedder = httpEmbedder(cfg, cfg.endpoint);
      this.state = 'ready';
    } else {
      this.#embedder = null;
      this.state = 'off';
    }
  }

  /** The daemon's sidecar reports its endpoint (or loss of it). */
  setEndpoint(endpoint: string | null, state: ChannelState): void {
    this.#embedder = endpoint ? httpEmbedder(this.cfg, endpoint) : null;
    this.state = endpoint ? 'ready' : state;
  }

  /** Thresholds recall applies to semantic candidates, per channel. */
  get hybrid(): Pick<Required<HybridRecallConfig>, 'openSimilarity' | 'privateSimilarity' | 'cueOpenSimilarity' | 'cuePrivateSimilarity'> {
    return {
      openSimilarity: this.cfg.open_similarity, privateSimilarity: this.cfg.private_similarity,
      cueOpenSimilarity: this.cfg.cue_open_similarity, cuePrivateSimilarity: this.cfg.cue_private_similarity,
    };
  }

  /** Creates the model's tables and drops any other model's vectors (idempotent). */
  activate(): void {
    if (this.#activated) return;
    activateEmbedModel(this.db, this.cfg.key, this.cfg.model, this.cfg.dim);
    this.#activated = true;
    this.#cache = null;
    this.#cueCache = null;
  }

  #vectors(): Map<string, { row_key: string; vec: Float32Array }> {
    this.#cache ??= new Map(readVectors(this.db, this.cfg.key).map((r) => [r.item_id, { row_key: r.row_key, vec: r.vec }]));
    return this.#cache;
  }

  #cueVectors(): Map<string, { item_id: string; row_key: string; vec: Float32Array }> {
    this.#cueCache ??= new Map(readCueVectors(this.db, this.cfg.key).map((r) => [r.cue_id, { item_id: r.item_id, row_key: r.row_key, vec: r.vec }]));
    return this.#cueCache;
  }

  /** Live cues of these rows: status ok and stored for the row's current key. */
  #cueDocs(docs: readonly IndexedDocument[]): CueDocument[] {
    const has = this.db.prepare("SELECT 1 FROM item_cues WHERE status = 'ok' LIMIT 1").get();
    if (!has) return [];
    const rows = cueRows(this.db);
    const out: CueDocument[] = [];
    for (const doc of docs) {
      const r = rows.get(doc.id);
      if (!r || r.status !== 'ok' || r.row_key !== doc.key) continue;
      let cues: unknown[] = [];
      try { cues = JSON.parse(r.cues) as unknown[]; } catch { cues = []; }
      for (const c of cues) {
        if (typeof c !== 'string' || !c.trim()) continue;
        out.push({ id: cueId(doc.id, doc.key, c), item_id: doc.id, key: doc.key, text: redact(c).text.slice(0, EMBEDDING_LIMIT) });
      }
    }
    return out;
  }

  #docText(text: string): string {
    return this.cfg.document.prefix + text;
  }

  /** Never throws: any failure is a lexical-only turn with the reason. */
  async candidates(query: string, opts: { now?: number; exclude?: Iterable<string> } = {}): Promise<VectorOutcome> {
    const t0 = performance.now();
    const done = (state: VectorTurnState, candidates: RecallCandidate[] = [], missing = 0): VectorOutcome => {
      const ms = Math.round((performance.now() - t0) * 10) / 10;
      this.last = { state, ms, candidates: candidates.length, via_cue: candidates.filter((c) => c.via === 'cue').length };
      this.lastMissing = missing;
      return { candidates, state, ms, missing };
    };
    const embed = this.#embedder;
    if (!embed) return done(this.state === 'starting' ? 'lexical:starting' : this.state === 'down' ? 'lexical:down' : 'lexical:off');
    let signal: AbortSignal | undefined;
    try {
      this.activate();
      const redactedQuery = redact(query).text;
      const frame = hybridTopicFrame(redactedQuery);
      if (!frame.query.trim()) return done('vector:no-topic');
      signal = AbortSignal.timeout(this.cfg.timeout_ms);
      const raw = await withTimeout(embed([this.cfg.query.prefix + frame.query.slice(0, EMBEDDING_LIMIT)], 'query', signal), signal);
      const needle = normalized(validatedVectors(raw, 1, this.cfg.dim)[0]!);
      const docs = vectorDocuments(this.db, { now: opts.now ?? nowTs() }, new Set(opts.exclude ?? []));
      const vectors = this.#vectors();
      const cueVectors = this.#cueVectors();
      const bestCue = new Map<string, number>();
      let missing = 0;
      for (const c of this.#cueDocs(docs)) {
        const v = cueVectors.get(c.id);
        if (!v || v.row_key !== c.key) {
          missing++;
          continue;
        }
        const s = dot(needle, v.vec);
        if (s > (bestCue.get(c.item_id) ?? -Infinity)) bestCue.set(c.item_id, s);
      }
      const scored: { doc: IndexedDocument; sim: number; via: 'item' | 'cue' }[] = [];
      for (const doc of docs) {
        const v = vectors.get(doc.id);
        const sItem = v && v.row_key === doc.key ? dot(needle, v.vec) : undefined;
        if (sItem === undefined) missing++;
        const sCue = bestCue.get(doc.id);
        if (sItem === undefined && sCue === undefined) continue;
        const priv = doc.visibility === 'private';
        const tItem = priv ? this.cfg.private_similarity : this.cfg.open_similarity;
        const tCue = priv ? this.cfg.cue_private_similarity : this.cfg.cue_open_similarity;
        const useCue = sCue !== undefined && (sItem === undefined || sCue - tCue > sItem - tItem);
        scored.push({ doc, sim: useCue ? sCue! : sItem!, via: useCue ? 'cue' : 'item' });
      }
      scored.sort((a, b) => b.sim - a.sim || a.doc.id.localeCompare(b.doc.id));
      const key = queryKey(redactedQuery);
      const candidates = scored.slice(0, this.cfg.limit).map(({ doc, sim, via }) => ({
        item_id: doc.id, relevance: Math.min(1, Math.max(0, sim)), rowKey: doc.key, queryKey: key, via,
      }));
      return done('vector', candidates, missing);
    } catch (e) {
      const reason = reasonOf(e, signal);
      return done(`lexical:${reason}`);
    }
  }

  /** Eligible rows (ignoring any profile exclusion) and how many have a current vector. */
  coverage(now = nowTs()): { embedded: number; eligible: number } {
    this.activate();
    const docs = vectorDocuments(this.db, { now }, new Set());
    const stored = storedRowKeys(this.db, this.cfg.key);
    return { embedded: docs.filter((d) => stored.get(d.id) === d.key).length, eligible: docs.length };
  }

  /** Live cues of eligible rows and how many have a vector. */
  cueCoverage(now = nowTs()): { embedded: number; eligible: number } {
    this.activate();
    const cues = this.#cueDocs(vectorDocuments(this.db, { now }, new Set()));
    const stored = storedCueIds(this.db, this.cfg.key);
    return { embedded: cues.filter((c) => stored.has(c.id)).length, eligible: cues.length };
  }

  /**
   * One bounded run: prunes vectors of rows and cues that are no longer live, then embeds up to `maxDocs` inputs
   * that have no current vector (items first, then cues), in batches of 16, each written in its own short
   * transaction. Rows that change or are forgotten while a batch is being embedded are not written.
   */
  async backfill(opts: { maxDocs?: number; now?: () => number } = {}): Promise<BackfillResult> {
    const now = opts.now ?? nowTs;
    const maxDocs = opts.maxDocs ?? BACKFILL_MAX_DOCS;
    this.activate();
    const live = () => new Map(vectorDocuments(this.db, { now: now() }, new Set()).map((d) => [d.id, d]));
    const docs = live();
    const cueDocs = this.#cueDocs([...docs.values()]);
    const pruned = tx(this.db, () => pruneVectors(this.db, this.cfg.key, new Set(docs.keys())) +
      pruneCueVectors(this.db, this.cfg.key, new Set(cueDocs.map((c) => c.id))));
    const cache = this.#vectors();
    for (const id of [...cache.keys()]) if (!docs.has(id)) cache.delete(id);
    const cueCache = this.#cueVectors();
    const liveCueIds = new Set(cueDocs.map((c) => c.id));
    for (const id of [...cueCache.keys()]) if (!liveCueIds.has(id)) cueCache.delete(id);
    const stored = storedRowKeys(this.db, this.cfg.key);
    const storedCues = storedCueIds(this.db, this.cfg.key);
    const missing = [...docs.values()].filter((d) => stored.get(d.id) !== d.key);
    const missingCues = cueDocs.filter((c) => !storedCues.has(c.id));
    const embed = this.#embedder;
    let embedded = 0;
    let cueEmbedded = 0;
    const result = (error?: string): BackfillResult => ({
      embedded, cue_embedded: cueEmbedded, pruned,
      remaining: Math.max(0, missing.length - embedded) + Math.max(0, missingCues.length - cueEmbedded),
      cue_remaining: Math.max(0, missingCues.length - cueEmbedded),
      eligible: docs.size, cue_eligible: cueDocs.length, ...(error && { error }),
    });
    if (!embed) return result(this.state);
    const embedBatch = async (texts: string[]): Promise<Float32Array[]> => {
      const signal = AbortSignal.timeout(BACKFILL_TIMEOUT_MS);
      try {
        return validatedVectors(await withTimeout(embed(texts, 'document', signal), signal), texts.length, this.cfg.dim).map(normalized);
      } catch (e) {
        throw Object.assign(new Error('backfill'), { reason: reasonOf(e, signal) });
      }
    };
    try {
      const todo = missing.slice(0, maxDocs);
      for (let start = 0; start < todo.length; start += BACKFILL_BATCH) {
        const before = live();
        const batch = todo.slice(start, start + BACKFILL_BATCH).filter((d) => before.get(d.id)?.key === d.key);
        if (!batch.length) continue;
        const vecs = await embedBatch(batch.map((d) => this.#docText(d.text)));
        const after = live();
        const rows = batch.map((d, i) => ({ item_id: d.id, row_key: d.key, vec: vecs[i]! })).filter((r) => after.get(r.item_id)?.key === r.row_key);
        tx(this.db, () => writeVectors(this.db, this.cfg.key, rows));
        for (const r of rows) cache.set(r.item_id, { row_key: r.row_key, vec: r.vec });
        embedded += rows.length;
      }
      const cueTodo = missingCues.slice(0, Math.max(0, maxDocs - todo.length));
      for (let start = 0; start < cueTodo.length; start += BACKFILL_BATCH) {
        const before = live();
        const batch = cueTodo.slice(start, start + BACKFILL_BATCH).filter((c) => before.get(c.item_id)?.key === c.key);
        if (!batch.length) continue;
        const vecs = await embedBatch(batch.map((c) => this.#docText(c.text)));
        const after = live();
        const rows = batch.map((c, i) => ({ cue_id: c.id, item_id: c.item_id, row_key: c.key, vec: vecs[i]! }))
          .filter((r) => after.get(r.item_id)?.key === r.row_key);
        tx(this.db, () => writeCueVectors(this.db, this.cfg.key, rows));
        for (const r of rows) cueCache.set(r.cue_id, { item_id: r.item_id, row_key: r.row_key, vec: r.vec });
        cueEmbedded += rows.length;
      }
    } catch (e) {
      return result((e as { reason?: string }).reason ?? 'error');
    }
    return result();
  }

  status(): Record<string, unknown> {
    let coverage: { embedded: number; eligible: number } | null = null;
    let cueCoverage: { embedded: number; eligible: number } | null = null;
    try {
      coverage = this.coverage();
      cueCoverage = this.cueCoverage();
    } catch {
      coverage ??= null;
    }
    return {
      model: this.cfg.model, model_key: this.cfg.key, state: this.state,
      last: this.last?.state ?? null, last_ms: this.last?.ms ?? null, last_candidates: this.last?.candidates ?? null,
      last_via_cue: this.last?.via_cue ?? null, coverage, cue_coverage: cueCoverage,
    };
  }
}

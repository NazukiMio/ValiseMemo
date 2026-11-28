// Local Cross-Encoder reranker client and fail-open channel for widened Top-K coarse recall (M2).
// Mirrors retrieve/embedding.ts and retrieve/vector.ts: loopback HTTP only, strict fail-open timeout, content-free logs.

import { request } from 'node:http';
import { isAbsolute } from 'node:path';
import { redact } from '../capture/redact.ts';
import { nowTs, type Db } from '../store/db.ts';
import { liveCues } from '../store/cues.ts';
import { experienceForbiddenIds } from '../store/experience.ts';
import { aliasesOf, type ItemRow } from '../store/items.ts';
import { isPersonItem, matchMentionedPeople, personIdFromSubject } from '../store/people.ts';
import { canRead } from '../iam/policy.ts';
import { MAIN } from '../iam/builtin.ts';
import { isHardConstraint } from '../compile/profile.ts';
import { currentRecallRows } from './eligible.ts';
import { queryKey, rowKey, type RecallCandidate } from './hybrid.ts';
import { hybridTopicFrame, type HybridRecallConfig } from './hybrid-policy.ts';
import { TextIndex } from './text-index.ts';
import type { ChannelState } from './vector.ts';

const DOC_LIMIT = 1024;
const QUERY_LIMIT = 1024;

export interface RerankSidecarConfig {
  /** Absolute path to the Python interpreter of the sidecar venv (packages/core/sidecar/README.md). */
  python: string;
  device?: string;
  dtype?: 'bf16' | 'fp16' | 'fp32';
  /** Absolute path to an alternative sidecar script (default: bundled `sidecar/valise_rerank.py`). */
  script?: string;
}

export type RerankPresetName = 'bge-reranker-v2-m3' | 'jina-reranker-v2-base-multilingual';

export interface RerankConfig {
  /** Default: `bge-reranker-v2-m3`. */
  preset?: RerankPresetName;
  model?: string;
  trust_remote_code?: boolean;
  /** Coarse pool size handed to the Cross-Encoder (default 20). */
  top_k?: number;
  /** Minimum Cross-Encoder probability for open implicit recall (default 0.55). */
  open_threshold?: number;
  /** Minimum Cross-Encoder probability for private implicit topicality (default 0.70). */
  private_threshold?: number;
  /** Fail-open budget in milliseconds (default 400). */
  timeout_ms?: number;
  /** Already running loopback HTTP `/v1/rerank` server. Exclusive with `sidecar`. */
  endpoint?: string;
  /** Sidecar process managed by `valised`. Exclusive with `endpoint`. */
  sidecar?: RerankSidecarConfig;
}

export interface ResolvedRerank {
  model: string;
  trust_remote_code: boolean;
  top_k: number;
  open_threshold: number;
  private_threshold: number;
  timeout_ms: number;
  endpoint?: string;
  sidecar?: RerankSidecarConfig;
}

type Preset = Omit<ResolvedRerank, 'endpoint' | 'sidecar'>;

/** Apache-2.0 multilingual Cross-Encoder default. */
export const BGE_RERANKER_V2_M3: Readonly<Preset> = Object.freeze({
  model: 'BAAI/bge-reranker-v2-m3',
  trust_remote_code: false,
  top_k: 20,
  open_threshold: 0.55,
  private_threshold: 0.70,
  timeout_ms: 400,
});

/** CC-BY-NC-4.0 multilingual alternative. */
export const JINA_RERANKER_V2_BASE: Readonly<Preset> = Object.freeze({
  model: 'jinaai/jina-reranker-v2-base-multilingual',
  trust_remote_code: true,
  top_k: 20,
  open_threshold: 0.55,
  private_threshold: 0.70,
  timeout_ms: 400,
});

export const RERANK_PRESETS: Readonly<Record<RerankPresetName, Readonly<Preset>>> = Object.freeze({
  'bge-reranker-v2-m3': BGE_RERANKER_V2_M3,
  'jina-reranker-v2-base-multilingual': JINA_RERANKER_V2_BASE,
});

const KEYS = [
  'preset', 'model', 'trust_remote_code', 'top_k', 'open_threshold', 'private_threshold', 'timeout_ms', 'endpoint', 'sidecar',
] as const;

export class RerankConfigError extends Error {
  override name = 'RerankConfigError';
}

function fail(where: string, msg: string): never {
  throw new RerankConfigError(`${where}${msg}`);
}

function unit(v: unknown, where: string): number {
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 1) fail(where, ': must be in [0, 1]');
  return v;
}

/** A numeric loopback `/v1/rerank` URL; anything else throws. Never echoes the URL in the message. */
export function loopbackRerankEndpoint(endpoint: string | undefined): URL {
  if (!endpoint) throw new Error('Rerank requires a configured rerank endpoint');
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    throw new Error('Rerank requires a numeric loopback HTTP /v1/rerank endpoint');
  }
  if (
    url.protocol !== 'http:' ||
    !['127.0.0.1', '[::1]'].includes(url.hostname) ||
    url.username ||
    url.password ||
    url.pathname !== '/v1/rerank' ||
    url.search ||
    url.hash
  ) {
    throw new Error('Rerank requires a numeric loopback HTTP /v1/rerank endpoint');
  }
  return url;
}

/** Validates a `rerank` config block and fills defaults from its preset. */
export function resolveRerank(raw: unknown, where = 'rerank'): ResolvedRerank {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail(where, ': expected an object');
  const c = raw as RerankConfig;
  for (const k of Object.keys(c)) {
    if (!(KEYS as readonly string[]).includes(k)) fail(where, `.${k}: unknown key (allowed: ${KEYS.join(', ')})`);
  }
  const presetName = c.preset ?? 'bge-reranker-v2-m3';
  const preset = RERANK_PRESETS[presetName as RerankPresetName];
  if (!preset) fail(where, `.preset: must be one of ${Object.keys(RERANK_PRESETS).join(', ')}`);
  const model = c.model ?? preset.model;
  if (typeof model !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._\-/]{0,199}$/.test(model)) {
    fail(where, '.model: must be a model id like org/name');
  }
  const trust = c.trust_remote_code ?? preset.trust_remote_code;
  if (typeof trust !== 'boolean') fail(where, '.trust_remote_code: must be true or false');
  const topK = c.top_k ?? preset.top_k;
  if (typeof topK !== 'number' || !Number.isInteger(topK) || topK < 1 || topK > 50) {
    fail(where, '.top_k: must be an integer in [1, 50]');
  }
  const timeout = c.timeout_ms ?? preset.timeout_ms;
  if (typeof timeout !== 'number' || !Number.isInteger(timeout) || timeout < 50 || timeout > 1500) {
    fail(where, '.timeout_ms: must be an integer in [50, 1500]');
  }
  if (c.endpoint !== undefined && c.sidecar !== undefined) fail(where, ': set endpoint or sidecar, not both');
  if (c.endpoint === undefined && c.sidecar === undefined) {
    fail(where, ': needs endpoint (a running loopback server) or sidecar (started by the daemon)');
  }
  if (c.endpoint !== undefined) {
    try {
      loopbackRerankEndpoint(typeof c.endpoint === 'string' ? c.endpoint : undefined);
    } catch {
      fail(where, '.endpoint: must be a numeric loopback http URL ending in /v1/rerank');
    }
  }
  let sidecar: RerankSidecarConfig | undefined;
  if (c.sidecar !== undefined) {
    const s = c.sidecar as unknown;
    if (!s || typeof s !== 'object' || Array.isArray(s)) fail(where, '.sidecar: expected an object');
    const { python, device, dtype, script, ...rest } = s as RerankSidecarConfig;
    if (Object.keys(rest).length) {
      fail(where, `.sidecar.${Object.keys(rest)[0]}: unknown key (allowed: python, device, dtype, script)`);
    }
    if (typeof python !== 'string' || !isAbsolute(python)) fail(where, '.sidecar.python: must be an absolute path');
    if (script !== undefined && (typeof script !== 'string' || !isAbsolute(script))) {
      fail(where, '.sidecar.script: must be an absolute path');
    }
    if (device !== undefined && (typeof device !== 'string' || !/^(cpu|mps|cuda(:\d+)?)$/.test(device))) {
      fail(where, '.sidecar.device: must be cpu, mps or cuda[:n]');
    }
    if (dtype !== undefined && !['bf16', 'fp16', 'fp32'].includes(dtype)) {
      fail(where, '.sidecar.dtype: must be bf16, fp16 or fp32');
    }
    sidecar = { python, ...(device && { device }), ...(dtype && { dtype }), ...(script && { script }) };
  }
  return {
    model,
    trust_remote_code: trust,
    top_k: topK,
    open_threshold: unit(c.open_threshold ?? preset.open_threshold, `${where}.open_threshold`),
    private_threshold: unit(c.private_threshold ?? preset.private_threshold, `${where}.private_threshold`),
    timeout_ms: timeout,
    ...(c.endpoint !== undefined && { endpoint: c.endpoint }),
    ...(sidecar && { sidecar }),
  };
}

export type Reranker = (query: string, documents: readonly string[], signal: AbortSignal) => Promise<readonly number[]>;

export interface RerankRequest {
  model: string;
  query: string;
  documents: readonly string[];
}

/** POST to a numeric loopback `/v1/rerank`; direct socket bypassing environment proxies and redirects. */
export function rerankLoopback(url: URL, req: RerankRequest, signal: AbortSignal): Promise<number[]> {
  const body = JSON.stringify({ model: req.model, query: req.query, documents: req.documents });
  return new Promise((resolve, reject) => {
    const r = request({
      hostname: url.hostname === '[::1]' ? '::1' : '127.0.0.1',
      port: url.port || 80,
      path: url.pathname,
      method: 'POST',
      agent: false,
      signal,
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
    }, (res) => {
      if (res.statusCode !== 200) {
        res.destroy();
        reject(Object.assign(new Error(`Local rerank request failed (HTTP ${res.statusCode ?? 0})`), { code: 'RERANK_HTTP' }));
        return;
      }
      let data = '';
      res.setEncoding('utf8');
      res.on('error', reject);
      res.on('data', (chunk: string) => {
        data += chunk;
        if (data.length > 1_000_000) res.destroy(new Error('Local rerank response is too large'));
      });
      res.on('end', () => {
        try {
          const response = JSON.parse(data) as { model?: string; results?: { index: number; score: number }[] };
          if (response.model !== req.model || !Array.isArray(response.results) || response.results.length !== req.documents.length) {
            throw new Error('Unexpected local rerank model or response');
          }
          const rows = [...response.results].sort((a, b) => a.index - b.index);
          if (rows.some((row, index) => row.index !== index || typeof row.score !== 'number' || !Number.isFinite(row.score) || row.score < 0 || row.score > 1)) {
            throw new Error('Invalid local rerank scores');
          }
          resolve(rows.map((row) => row.score));
        } catch {
          reject(Object.assign(new Error('Invalid local rerank response'), { code: 'RERANK_BAD' }));
        }
      });
    });
    r.on('error', reject);
    r.end(body);
  });
}

export function httpReranker(cfg: ResolvedRerank, endpoint: string): Reranker {
  const url = loopbackRerankEndpoint(endpoint);
  return (query, documents, signal) => rerankLoopback(url, { model: cfg.model, query, documents }, signal);
}

export type RerankTurnState =
  | 'rerank'
  | 'rerank:no-topic'
  | 'rerank:empty'
  | `fallback:${'off' | 'starting' | 'down' | 'timeout' | 'http' | 'bad-scores' | 'error'}`;

export interface RerankOutcome {
  candidates: RecallCandidate[];
  scoredIds: string[];
  state: RerankTurnState;
  ms: number;
  coarse: number;
}

function withTimeout<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(Object.assign(new Error('rerank timed out'), { name: 'TimeoutError' }));
    if (signal.aborted) return onAbort();
    signal.addEventListener('abort', onAbort, { once: true });
    p.then(
      (v) => { signal.removeEventListener('abort', onAbort); resolve(v); },
      (e) => { signal.removeEventListener('abort', onAbort); reject(e); },
    );
  });
}

function reasonOf(e: unknown, signal?: AbortSignal): 'timeout' | 'http' | 'bad-scores' | 'down' | 'error' {
  const err = e as { name?: string; code?: string } | undefined;
  if (signal?.aborted || err?.name === 'TimeoutError' || err?.name === 'AbortError') return 'timeout';
  if (err?.code === 'RERANK_BAD') return 'bad-scores';
  if (err?.code === 'RERANK_HTTP') return 'http';
  if (err?.code === 'ECONNREFUSED' || err?.code === 'ECONNRESET') return 'down';
  return 'error';
}

function validatedScores(scores: readonly number[], count: number): number[] {
  if (!Array.isArray(scores) || scores.length !== count ||
      scores.some((s) => typeof s !== 'number' || !Number.isFinite(s) || s < 0 || s > 1)) {
    throw Object.assign(new Error('Invalid rerank scores'), { code: 'RERANK_BAD' });
  }
  return [...scores];
}

export class RerankChannel {
  readonly db: Db;
  readonly cfg: ResolvedRerank;
  state: ChannelState;
  last: { state: RerankTurnState; ms: number; coarse: number; candidates: number } | null = null;
  #reranker: Reranker | null;

  constructor(db: Db, cfg: ResolvedRerank, opts: { reranker?: Reranker } = {}) {
    this.db = db;
    this.cfg = cfg;
    if (opts.reranker) {
      this.#reranker = opts.reranker;
      this.state = 'ready';
    } else if (cfg.endpoint) {
      this.#reranker = httpReranker(cfg, cfg.endpoint);
      this.state = 'ready';
    } else {
      this.#reranker = null;
      this.state = 'off';
    }
  }

  setEndpoint(endpoint: string | null, state: ChannelState): void {
    this.#reranker = endpoint ? httpReranker(this.cfg, endpoint) : null;
    this.state = endpoint ? 'ready' : state;
  }

  get hybrid(): Pick<Required<HybridRecallConfig>, 'rerankOpenThreshold' | 'rerankPrivateThreshold'> {
    return {
      rerankOpenThreshold: this.cfg.open_threshold,
      rerankPrivateThreshold: this.cfg.private_threshold,
    };
  }

  status(): Record<string, unknown> {
    return {
      model: this.cfg.model,
      state: this.state,
      top_k: this.cfg.top_k,
      last: this.last?.state ?? null,
      last_ms: this.last?.ms ?? null,
      last_coarse: this.last?.coarse ?? null,
      last_candidates: this.last?.candidates ?? null,
    };
  }

  /** Build a widened Top-K coarse pool (vector + lexical/cues + compact high-value backfill) and rerank fail-open. */
  async rerank(
    query: string,
    opts: { now?: number; exclude?: Iterable<string>; vectorCandidates?: readonly RecallCandidate[] } = {},
  ): Promise<RerankOutcome> {
    const t0 = performance.now();
    const done = (state: RerankTurnState, candidates: RecallCandidate[] = [], coarse = 0, scoredIds: string[] = []): RerankOutcome => {
      const ms = Math.round((performance.now() - t0) * 10) / 10;
      this.last = { state, ms, coarse, candidates: candidates.length };
      return { candidates, scoredIds, state, ms, coarse };
    };
    const reranker = this.#reranker;
    if (!reranker) {
      return done(this.state === 'starting' ? 'fallback:starting' : this.state === 'down' ? 'fallback:down' : 'fallback:off');
    }
    let signal: AbortSignal | undefined;
    try {
      const redactedQuery = redact(query).text;
      const frame = hybridTopicFrame(redactedQuery);
      if (!frame.query.trim()) return done('rerank:no-topic');

      const now = opts.now ?? nowTs();
      const excluded = new Set(opts.exclude ?? []);
      const forbidden = experienceForbiddenIds(this.db, false);
      const mentionedIds = new Set(matchMentionedPeople(this.db, frame.query).map((p) => p.person_id));

      const eligible = currentRecallRows(this.db, now, [], true).filter((item) => {
        if (forbidden.has(item.item_id) || excluded.has(item.item_id) || item.suppressed) return false;
        if (!canRead(MAIN, item, { surface: 'vector-doc' })) return false;
        if (isPersonItem(item)) {
          const pid = personIdFromSubject(item.subject);
          return !!pid && mentionedIds.has(pid);
        }
        return true;
      });
      if (eligible.length === 0) return done('rerank:empty');

      const byId = new Map(eligible.map((item) => [item.item_id, { item, key: rowKey(item) }]));
      const cues = liveCues(this.db, eligible, rowKey);
      const coarseIds: string[] = [];
      const seen = new Set<string>();
      const push = (id: string) => {
        if (seen.has(id) || coarseIds.length >= this.cfg.top_k || !byId.has(id)) return;
        seen.add(id);
        coarseIds.push(id);
      };

      // 1. Vector candidates (ordered by similarity descending; captures marginal vector hits too).
      for (const vc of [...(opts.vectorCandidates ?? [])].sort((a, b) => b.relevance - a.relevance)) {
        const entry = byId.get(vc.item_id);
        if (!entry || (vc.rowKey !== undefined && vc.rowKey !== entry.key)) continue;
        push(vc.item_id);
      }

      // 2. Lexical FTS hits over eligible prose, aliases, and write-time cues.
      if (coarseIds.length < this.cfg.top_k) {
        const indexedRows = eligible.map((item) => ({
          id: item.item_id,
          text: [item.gist, item.condition, item.kind === 'rule' ? null : item.detail, ...aliasesOf(item), ...(cues.get(item.item_id) ?? [])]
            .filter(Boolean)
            .join(' \n '),
        }));
        const bi = new TextIndex(indexedRows, 'bigrams');
        try {
          for (const hit of bi.search(frame.query, this.cfg.top_k)) push(hit.id);
        } finally {
          bi.close();
        }
        if (coarseIds.length < this.cfg.top_k) {
          const words = new TextIndex(indexedRows, 'words');
          try {
            for (const hit of words.searchWords(frame.query, this.cfg.top_k)) push(hit.id);
          } finally {
            words.close();
          }
        }
      }

      // 3. Backfill up to top_k with high-importance / constraint / recently updated items for zero-overlap recall without vectors.
      if (coarseIds.length < this.cfg.top_k) {
        const ranked = [...eligible].sort((a, b) =>
          Number(isHardConstraint(b)) - Number(isHardConstraint(a))
          || b.importance - a.importance
          || b.use_count - a.use_count
          || b.updated_ts - a.updated_ts
          || a.item_id.localeCompare(b.item_id),
        );
        for (const item of ranked) {
          push(item.item_id);
          if (coarseIds.length >= this.cfg.top_k) break;
        }
      }

      if (coarseIds.length === 0) return done('rerank:empty');
      const docs = coarseIds.map((id) => {
        const { item, key } = byId.get(id)!;
        const cueList = (cues.get(id) ?? []).slice(0, 6);
        const text = redact([item.gist, item.condition, item.kind === 'rule' ? null : item.detail, ...cueList].filter(Boolean).join(' | '))
          .text
          .slice(0, DOC_LIMIT);
        return { id, key, text };
      });

      signal = AbortSignal.timeout(this.cfg.timeout_ms);
      const rawScores = await withTimeout(
        reranker(frame.query.slice(0, QUERY_LIMIT), docs.map((d) => d.text), signal),
        signal,
      );
      const scores = validatedScores(rawScores, docs.length);
      const qKey = queryKey(redactedQuery);
      const candidates: RecallCandidate[] = docs.map((d, idx) => ({
        item_id: d.id,
        relevance: scores[idx]!,
        rowKey: d.key,
        queryKey: qKey,
        via: 'rerank',
      }));
      candidates.sort((a, b) => b.relevance - a.relevance || a.item_id.localeCompare(b.item_id));
      return done('rerank', candidates, docs.length, docs.map((d) => d.id));
    } catch (e) {
      return done(`fallback:${reasonOf(e, signal)}`);
    }
  }
}

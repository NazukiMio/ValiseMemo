import { experienceForbiddenIds } from '../store/experience.ts';
import { createHash } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { redact } from '../capture/redact.ts';
import { nowTs, type Db } from '../store/db.ts';
import type { ItemRow } from '../store/items.ts';
import { canRead } from '../iam/policy.ts';
import { MAIN } from '../iam/builtin.ts';
import { currentRecallRows } from './eligible.ts';
import { hybridTopicFrame } from './hybrid-policy.ts';
import { embedLoopback, loopbackEndpoint, QWEN3_0_6B, validatedVectors as validated } from './embedding.ts';

// Hermes' hybrid recall is pinned to the Qwen3 preset (retrieve/embedding.ts). The v2 service uses retrieve/vector.ts.
export const HYBRID_EMBEDDING_MODEL = QWEN3_0_6B.model;
export const HYBRID_SQLITE_VEC_VERSION = 'v0.1.9';
const DIMENSIONS = QWEN3_0_6B.dim;
const BATCH_SIZE = 16;
const TIMEOUT_MS = 12_000;
const EMBEDDING_LIMIT = 4096;

export interface RecallCandidate {
  item_id: string;
  relevance: number;
  /** Binds a builder result to the exact stored row and redacted query used by the pre-turn hook. */
  rowKey?: string;
  queryKey?: string;
  /** Which channel scored this candidate (item embedding, cue embedding, or Cross-Encoder rerank). */
  via?: 'item' | 'cue' | 'rerank';
}

export type Embedder = (inputs: readonly string[], signal: AbortSignal) => Promise<readonly (readonly number[])[]>;

export interface HybridCandidateOptions {
  /** Full HTTP endpoint on 127.0.0.1 or [::1], serving the pinned model under HYBRID_EMBEDDING_MODEL. */
  endpoint?: string;
  /** Absolute path to the pinned sqlite-vec extension for the host platform. */
  sqliteVecPath?: string;
  /** An in-process embedder for deterministic tests. Real deployments use endpoint. */
  embedder?: Embedder;
  now?: number;
  scopes?: readonly string[];
  exclude?: Iterable<string>;
  limit?: number;
}

export interface IndexedDocument {
  id: string;
  key: string;
  text: string;
  visibility: ItemRow['visibility'];
}

interface CachedVectors {
  deployment: string | Embedder;
  vectors: Map<string, Float32Array>;
}

const caches = new WeakMap<Db, CachedVectors>();

export function queryKey(query: string): string {
  return createHash('sha256').update(query).digest('hex');
}

export function rowKey(item: ItemRow): string {
  return queryKey(JSON.stringify([
    item.item_id, item.version, item.kind, item.gist, item.condition, item.detail, item.aliases, item.status,
    item.visibility, item.suppressed, item.scope, item.parent_id, item.valid_from_ts, item.valid_to_ts,
  ]));
}

/** Rows the vector channels may embed and return: current, not forgotten, not sealed, not suppressed. */
export function vectorDocuments(db: Db, options: { now?: number; scopes?: readonly string[] }, excluded: ReadonlySet<string>): IndexedDocument[] {
  const forgotten = experienceForbiddenIds(db, false);
  return currentRecallRows(db, options.now ?? nowTs(), options.scopes ?? [], true)
    .filter((item) => !forgotten.has(item.item_id) && !excluded.has(item.item_id) && !item.suppressed && canRead(MAIN, item, { surface: 'vector-doc' }))
    .map((item) => ({
      id: item.item_id,
      key: rowKey(item),
      visibility: item.visibility,
      // Aliases are deliberate lexical anchors and may collide with open topics. Only embed the item's own prose.
      text: redact([item.gist, item.condition, item.kind === 'rule' ? null : item.detail].filter(Boolean).join('\n')).text
        .slice(0, EMBEDDING_LIMIT),
    }));
}

function embedLocal(url: URL, inputs: readonly string[], signal: AbortSignal): ReturnType<Embedder> {
  return embedLoopback(url, { model: HYBRID_EMBEDDING_MODEL, input: inputs }, signal);
}

function validatedVectors(embeddings: readonly (readonly number[])[], count: number): Float32Array[] {
  return validated(embeddings, count, DIMENSIONS);
}

function openVectorIndex(path: string | undefined): DatabaseSync {
  if (!path || !isAbsolute(path)) throw new Error('Hybrid recall requires an absolute sqlite-vec extension path');
  const index = new DatabaseSync(':memory:', { allowExtension: true });
  try {
    index.loadExtension(path);
    index.enableLoadExtension(false);
    const version = index.prepare('SELECT vec_version() AS version').get()?.version;
    if (version !== HYBRID_SQLITE_VEC_VERSION) throw new Error('Unexpected sqlite-vec version');
    index.exec(`CREATE VIRTUAL TABLE vectors USING vec0(embedding float[${DIMENSIONS}] distance_metric=cosine)`);
    return index;
  } catch (error) {
    index.close();
    throw error;
  }
}

/**
 * Build semantic candidates over the live store before entering the synchronous turn transaction.
 * Vectors are process-local. SQLite gets a throwaway index with only rows that still match after inference.
 */
export async function buildHybridCandidates(db: Db, query: string, options: HybridCandidateOptions = {}): Promise<RecallCandidate[]> {
  const redactedQuery = redact(query).text;
  const frame = hybridTopicFrame(redactedQuery);
  const limit = options.limit ?? 50;
  if (!Number.isInteger(limit) || limit < 0 || limit > 200) throw new Error('Invalid hybrid candidate limit');
  if (!frame.query.trim() || limit === 0) return [];
  const deployment = options.embedder ?? loopbackEndpoint(options.endpoint);
  const excluded = new Set(options.exclude);
  const documents = vectorDocuments(db, options, excluded);
  const index = openVectorIndex(options.sqliteVecPath);
  try {
    if (documents.length === 0) {
      caches.delete(db);
      return [];
    }
    const deploy = typeof deployment === 'function' ? deployment : deployment.href;
    const embed: Embedder = typeof deployment === 'function' ? deployment :
      (inputs, signal) => embedLocal(deployment, inputs, signal);
    const cached = caches.get(db);
    const vectors = cached?.deployment === deploy ? new Map(cached.vectors) : new Map<string, Float32Array>();
    const signal = AbortSignal.timeout(TIMEOUT_MS);
    const instruction = QWEN3_0_6B.query.prefix;
    const inputs = [instruction + frame.query.slice(0, EMBEDDING_LIMIT)];
    const [needle] = validatedVectors(await embed(inputs, signal), 1);
    const missing = documents.filter((doc) => !vectors.has(doc.key));
    const currentKeys = () => new Set(vectorDocuments(db, options, excluded).map((doc) => doc.key));
    for (let start = 0; start < missing.length; start += BATCH_SIZE) {
      // Rows forgotten or changed during an earlier request never enter a later batch.
      const keys = currentKeys();
      const batch = missing.slice(start, start + BATCH_SIZE).filter((doc) => keys.has(doc.key));
      if (batch.length === 0) continue;
      let embedded: Float32Array[];
      try {
        embedded = validatedVectors(await embed(batch.map((doc) => doc.text), signal), batch.length);
      } catch (error) {
        // Keep the verified part of a cold index so the next turn resumes after a local inference timeout.
        if (!signal.aborted || vectors.size === 0) throw error;
        break;
      }
      for (const [i, doc] of batch.entries()) vectors.set(doc.key, embedded[i]!);
    }
    const keys = currentKeys();
    const live = documents.filter((doc) => keys.has(doc.key) && vectors.has(doc.key));
    caches.set(db, { deployment: deploy, vectors: new Map(live.map((doc) => [doc.key, vectors.get(doc.key)!])) });
    if (live.length === 0) return [];
    const insert = index.prepare('INSERT INTO vectors(rowid, embedding) VALUES (?, ?)');
    const bytes = (value: Float32Array) => new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    for (const [i, doc] of live.entries()) insert.run(BigInt(i + 1), bytes(vectors.get(doc.key)!));
    const hits = index.prepare(
      'SELECT rowid, distance FROM vectors WHERE embedding MATCH ? AND k = ? ORDER BY distance',
    ).all(bytes(needle!), BigInt(Math.min(limit, live.length))) as { rowid: number; distance: number }[];
    const key = queryKey(redactedQuery);
    return hits.map(({ rowid, distance }) => ({
      item_id: live[rowid - 1]!.id,
      relevance: Math.min(1, Math.max(0, 1 - distance)),
      rowKey: live[rowid - 1]!.key,
      queryKey: key,
    }));
  } finally {
    index.close();
  }
}

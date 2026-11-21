import { experienceForbiddenIds } from '../store/experience.ts';
import { createHash } from 'node:crypto';
import { request } from 'node:http';
import { isAbsolute } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { redact } from '../capture/redact.ts';
import { nowTs, type Db } from '../store/db.ts';
import type { ItemRow } from '../store/items.ts';
import { currentRecallRows } from './eligible.ts';
import { hybridTopicFrame } from './hybrid-policy.ts';

export const HYBRID_EMBEDDING_MODEL = 'Qwen3-Embedding-0.6B';
export const HYBRID_SQLITE_VEC_VERSION = 'v0.1.9';
const DIMENSIONS = 1024;
const BATCH_SIZE = 16;
const TIMEOUT_MS = 12_000;
const EMBEDDING_LIMIT = 4096;

export interface RecallCandidate {
  item_id: string;
  relevance: number;
  /** Binds a builder result to the exact stored row and redacted query used by the pre-turn hook. */
  rowKey?: string;
  queryKey?: string;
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

interface IndexedDocument {
  id: string;
  key: string;
  text: string;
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

function currentDocuments(db: Db, options: HybridCandidateOptions, excluded: Set<string>): IndexedDocument[] {
  const forgotten = experienceForbiddenIds(db, false);
  return currentRecallRows(db, options.now ?? nowTs(), options.scopes ?? [], true)
    .filter((item) => !forgotten.has(item.item_id) && !excluded.has(item.item_id) && item.visibility !== 'sealed' && !item.suppressed)
    .map((item) => ({
      id: item.item_id,
      key: rowKey(item),
      // Aliases are deliberate lexical anchors and may collide with open topics. Only embed the item's own prose.
      text: redact([item.gist, item.condition, item.kind === 'rule' ? null : item.detail].filter(Boolean).join('\n')).text
        .slice(0, EMBEDDING_LIMIT),
    }));
}

function loopbackEndpoint(endpoint: string | undefined): URL {
  if (!endpoint) throw new Error('Hybrid recall requires a configured embedding endpoint');
  const url = new URL(endpoint);
  if (url.protocol !== 'http:' || !['127.0.0.1', '[::1]'].includes(url.hostname) ||
      url.username || url.password || url.pathname !== '/v1/embeddings' || url.search || url.hash) {
    throw new Error('Hybrid recall requires a numeric loopback HTTP /v1/embeddings endpoint');
  }
  return url;
}

function embedLocal(url: URL, inputs: readonly string[], signal: AbortSignal): ReturnType<Embedder> {
  const body = JSON.stringify({ model: HYBRID_EMBEDDING_MODEL, input: inputs, encoding_format: 'float' });
  return new Promise((resolve, reject) => {
    // A direct socket bypasses environment proxies. A redirect is an error and gets no second request.
    const req = request({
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
        reject(new Error(`Local embedding request failed (HTTP ${res.statusCode ?? 0})`));
        return;
      }
      let data = '';
      res.setEncoding('utf8');
      res.on('error', reject);
      res.on('data', (chunk: string) => {
        data += chunk;
        if (data.length > 1_000_000) res.destroy(new Error('Local embedding response is too large'));
      });
      res.on('end', () => {
        try {
          const response = JSON.parse(data) as { model?: string; data?: { index: number; embedding: number[] }[] };
          if (response.model !== HYBRID_EMBEDDING_MODEL || !Array.isArray(response.data)) {
            throw new Error('Unexpected local embedding model or response');
          }
          const rows = [...response.data].sort((a, b) => a.index - b.index);
          if (rows.some((row, index) => row.index !== index)) throw new Error('Invalid local embedding indices');
          resolve(rows.map((row) => row.embedding));
        } catch {
          reject(new Error('Invalid local embedding response'));
        }
      });
    });
    req.on('error', reject);
    req.end(body);
  });
}

function validatedVectors(embeddings: readonly (readonly number[])[], count: number): Float32Array[] {
  if (!Array.isArray(embeddings) || embeddings.length !== count) throw new Error('Invalid embedding count');
  return embeddings.map((embedding) => {
    if (!Array.isArray(embedding) || embedding.length !== DIMENSIONS ||
        embedding.some((value) => !Number.isFinite(value) || Math.abs(value) > 1.01) ||
        !embedding.some((value) => value !== 0)) {
      throw new Error('Invalid embedding vector');
    }
    return Float32Array.from(embedding);
  });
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
  const documents = currentDocuments(db, options, excluded);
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
    const instruction = 'Instruct: Retrieve stored memories relevant to the user’s personal request.\nQuery: ';
    const inputs = [instruction + frame.query.slice(0, EMBEDDING_LIMIT)];
    const [needle] = validatedVectors(await embed(inputs, signal), 1);
    const missing = documents.filter((doc) => !vectors.has(doc.key));
    const currentKeys = () => new Set(currentDocuments(db, options, excluded).map((doc) => doc.key));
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

// Embedding model config and the loopback embedding client. One named model per deployment; no model name,
// dimension, prefix or threshold is fixed in code outside the presets below. Hermes keeps the Qwen3 preset.
//
// Licences: jinaai/jina-embeddings-v5-text-small is CC-BY-NC-4.0 (non-commercial use only). Qwen3-Embedding-0.6B
// is Apache-2.0.

import { createHash } from 'node:crypto';
import { request } from 'node:http';
import { isAbsolute } from 'node:path';

export type EncodeValue = string | number | boolean;

export interface EmbeddingSideConfig {
  /** Text put before every input of this side (query or document). */
  prefix?: string;
  /** Extra keyword arguments for the encoder (sentence-transformers `encode`), sent to the sidecar at launch. */
  encode?: Record<string, EncodeValue>;
}

export interface EmbeddingSidecarConfig {
  /** Absolute path to the Python interpreter of the sidecar venv (see packages/core/sidecar/README.md). */
  python: string;
  device?: string;
  dtype?: 'bf16' | 'fp16' | 'fp32';
  /** Absolute path to an alternative sidecar script (default: the bundled `sidecar/valise_embed.py`). */
  script?: string;
}

export interface EmbeddingConfig {
  /** Fills every key below; explicit keys override it. Default: `jina-v5-small`. */
  preset?: EmbeddingPresetName;
  model?: string;
  dim?: number;
  query?: EmbeddingSideConfig;
  document?: EmbeddingSideConfig;
  trust_remote_code?: boolean;
  /** Minimum cosine similarity for open semantic recall. */
  open_similarity?: number;
  /** Minimum cosine similarity for private semantic topicality (owner test still applies). */
  private_similarity?: number;
  /** As open_similarity, for a match through an item's write-time cue vector (P4-cue-1). */
  cue_open_similarity?: number;
  /** As private_similarity, for a match through a cue vector. */
  cue_private_similarity?: number;
  /** Fail-open budget for the query embedding on a user turn, in milliseconds. */
  timeout_ms?: number;
  /** Top-k vector candidates handed to recall. */
  limit?: number;
  /** An already running numeric loopback `/v1/embeddings` server. Exclusive with `sidecar`. */
  endpoint?: string;
  /** A sidecar the daemon starts and stops. Exclusive with `endpoint`. */
  sidecar?: EmbeddingSidecarConfig;
}

export interface ResolvedEmbedding {
  model: string;
  dim: number;
  query: { prefix: string; encode: Record<string, EncodeValue> };
  document: { prefix: string; encode: Record<string, EncodeValue> };
  trust_remote_code: boolean;
  open_similarity: number;
  private_similarity: number;
  cue_open_similarity: number;
  cue_private_similarity: number;
  timeout_ms: number;
  limit: number;
  endpoint?: string;
  sidecar?: EmbeddingSidecarConfig;
  /** What the stored document vectors depend on: a model change invalidates them (see `embeddingModelKey`). */
  key: string;
}

export type EmbeddingPresetName = 'jina-v5-small' | 'qwen3-0.6b';

type Preset = Omit<ResolvedEmbedding, 'key' | 'endpoint' | 'sidecar'>;

/**
 * Lab operating point (P2-recall-1): open 0.375 at p0 and p800; private is the lab's open threshold minus 0.01
 * (0.365), as the lab runner applied it. Cue vectors: the lab's lex+cue+vec p0 point 0.450, private 0.440 (minus 0.01).
 * Licence CC-BY-NC-4.0: non-commercial use only.
 */
export const JINA_V5_SMALL: Readonly<Preset> = Object.freeze({
  model: 'jinaai/jina-embeddings-v5-text-small',
  dim: 1024,
  query: { prefix: '', encode: { task: 'retrieval', prompt_name: 'query' } },
  document: { prefix: '', encode: { task: 'retrieval', prompt_name: 'document' } },
  trust_remote_code: true,
  open_similarity: 0.375,
  private_similarity: 0.365,
  cue_open_similarity: 0.45,
  cue_private_similarity: 0.44,
  timeout_ms: 400,
  limit: 50,
});

/** The model Hermes' hybrid recall is pinned to (thresholds = HYBRID_RECALL_DEFAULTS). Apache-2.0. */
export const QWEN3_0_6B: Readonly<Preset> = Object.freeze({
  model: 'Qwen3-Embedding-0.6B',
  dim: 1024,
  query: { prefix: 'Instruct: Retrieve stored memories relevant to the user’s personal request.\nQuery: ', encode: {} },
  document: { prefix: '', encode: {} },
  trust_remote_code: false,
  open_similarity: 0.53,
  private_similarity: 0.52,
  cue_open_similarity: 0.53,
  cue_private_similarity: 0.52,
  timeout_ms: 400,
  limit: 50,
});

export const EMBEDDING_PRESETS: Readonly<Record<EmbeddingPresetName, Readonly<Preset>>> = Object.freeze({
  'jina-v5-small': JINA_V5_SMALL,
  'qwen3-0.6b': QWEN3_0_6B,
});

const KEYS = ['preset', 'model', 'dim', 'query', 'document', 'trust_remote_code', 'open_similarity', 'private_similarity',
  'cue_open_similarity', 'cue_private_similarity',
  'timeout_ms', 'limit', 'endpoint', 'sidecar'] as const;

export class EmbeddingConfigError extends Error {
  override name = 'EmbeddingConfigError';
}

function fail(where: string, msg: string): never {
  throw new EmbeddingConfigError(`${where}${msg}`);
}

/** A numeric loopback `/v1/embeddings` URL; anything else throws. Never echoes the URL in the message. */
export function loopbackEndpoint(endpoint: string | undefined): URL {
  if (!endpoint) throw new Error('Hybrid recall requires a configured embedding endpoint');
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    throw new Error('Hybrid recall requires a numeric loopback HTTP /v1/embeddings endpoint');
  }
  if (url.protocol !== 'http:' || !['127.0.0.1', '[::1]'].includes(url.hostname) ||
      url.username || url.password || url.pathname !== '/v1/embeddings' || url.search || url.hash) {
    throw new Error('Hybrid recall requires a numeric loopback HTTP /v1/embeddings endpoint');
  }
  return url;
}

function side(v: unknown, base: Preset['query'], where: string): Preset['query'] {
  if (v === undefined) return { prefix: base.prefix, encode: { ...base.encode } };
  if (!v || typeof v !== 'object' || Array.isArray(v)) fail(where, ': expected an object');
  const { prefix, encode, ...rest } = v as EmbeddingSideConfig;
  if (Object.keys(rest).length) fail(where, `.${Object.keys(rest)[0]}: unknown key (allowed: prefix, encode)`);
  if (prefix !== undefined && (typeof prefix !== 'string' || prefix.length > 1000)) fail(where, '.prefix: must be a string of at most 1000 characters');
  if (encode !== undefined) {
    if (!encode || typeof encode !== 'object' || Array.isArray(encode)) fail(where, '.encode: expected an object');
    for (const [k, x] of Object.entries(encode)) {
      if (!/^[a-z_][a-z0-9_]{0,63}$/.test(k)) fail(where, `.encode: invalid key ${JSON.stringify(k)}`);
      if (!['string', 'number', 'boolean'].includes(typeof x)) fail(where, `.encode.${k}: must be a string, number or boolean`);
    }
  }
  return { prefix: prefix ?? base.prefix, encode: { ...(encode ?? base.encode) } };
}

function unit(v: unknown, where: string): number {
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 1) fail(where, ': must be in [0, 1]');
  return v;
}

/** What changes stored document vectors. Query-side settings and thresholds do not invalidate them. */
export function embeddingModelKey(e: Pick<ResolvedEmbedding, 'model' | 'dim' | 'document' | 'trust_remote_code'>): string {
  const encode = Object.fromEntries(Object.entries(e.document.encode).sort(([a], [b]) => a.localeCompare(b)));
  return createHash('sha256').update(JSON.stringify([e.model, e.dim, e.document.prefix, encode, e.trust_remote_code])).digest('hex').slice(0, 16);
}

/** Validates an `embedding` config block and fills it from its preset. Throws EmbeddingConfigError. */
export function resolveEmbedding(raw: unknown, where = 'embedding'): ResolvedEmbedding {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail(where, ': expected an object');
  const c = raw as EmbeddingConfig;
  for (const k of Object.keys(c)) if (!(KEYS as readonly string[]).includes(k)) fail(where, `.${k}: unknown key (allowed: ${KEYS.join(', ')})`);
  const presetName = c.preset ?? 'jina-v5-small';
  const preset = EMBEDDING_PRESETS[presetName as EmbeddingPresetName];
  if (!preset) fail(where, `.preset: must be one of ${Object.keys(EMBEDDING_PRESETS).join(', ')}`);
  const model = c.model ?? preset.model;
  if (typeof model !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._\-/]{0,199}$/.test(model)) fail(where, '.model: must be a model id like org/name');
  const dim = c.dim ?? preset.dim;
  if (typeof dim !== 'number' || !Number.isInteger(dim) || dim < 8 || dim > 4096) fail(where, '.dim: must be an integer in [8, 4096]');
  const timeout = c.timeout_ms ?? preset.timeout_ms;
  if (typeof timeout !== 'number' || !Number.isInteger(timeout) || timeout < 50 || timeout > 1500) fail(where, '.timeout_ms: must be an integer in [50, 1500] (the Claude Code hook call gets 2000 ms)');
  const limit = c.limit ?? preset.limit;
  if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 200) fail(where, '.limit: must be an integer in [1, 200]');
  const trust = c.trust_remote_code ?? preset.trust_remote_code;
  if (typeof trust !== 'boolean') fail(where, '.trust_remote_code: must be true or false');
  if (c.endpoint !== undefined && c.sidecar !== undefined) fail(where, ': set endpoint or sidecar, not both');
  if (c.endpoint === undefined && c.sidecar === undefined) fail(where, ': needs endpoint (a running loopback server) or sidecar (started by the daemon)');
  if (c.endpoint !== undefined) {
    try {
      loopbackEndpoint(typeof c.endpoint === 'string' ? c.endpoint : undefined);
    } catch {
      fail(where, '.endpoint: must be a numeric loopback http URL ending in /v1/embeddings');
    }
  }
  let sidecar: EmbeddingSidecarConfig | undefined;
  if (c.sidecar !== undefined) {
    const s = c.sidecar as unknown;
    if (!s || typeof s !== 'object' || Array.isArray(s)) fail(where, '.sidecar: expected an object');
    const { python, device, dtype, script, ...rest } = s as EmbeddingSidecarConfig;
    if (Object.keys(rest).length) fail(where, `.sidecar.${Object.keys(rest)[0]}: unknown key (allowed: python, device, dtype, script)`);
    if (typeof python !== 'string' || !isAbsolute(python)) fail(where, '.sidecar.python: must be an absolute path');
    if (script !== undefined && (typeof script !== 'string' || !isAbsolute(script))) fail(where, '.sidecar.script: must be an absolute path');
    if (device !== undefined && (typeof device !== 'string' || !/^(cpu|mps|cuda(:\d+)?)$/.test(device))) fail(where, '.sidecar.device: must be cpu, mps or cuda[:n]');
    if (dtype !== undefined && !['bf16', 'fp16', 'fp32'].includes(dtype)) fail(where, '.sidecar.dtype: must be bf16, fp16 or fp32');
    sidecar = { python, ...(device && { device }), ...(dtype && { dtype }), ...(script && { script }) };
  }
  const resolved: Omit<ResolvedEmbedding, 'key'> = {
    model, dim,
    query: side(c.query, preset.query, `${where}.query`),
    document: side(c.document, preset.document, `${where}.document`),
    trust_remote_code: trust,
    open_similarity: unit(c.open_similarity ?? preset.open_similarity, `${where}.open_similarity`),
    private_similarity: unit(c.private_similarity ?? preset.private_similarity, `${where}.private_similarity`),
    cue_open_similarity: unit(c.cue_open_similarity ?? preset.cue_open_similarity, `${where}.cue_open_similarity`),
    cue_private_similarity: unit(c.cue_private_similarity ?? preset.cue_private_similarity, `${where}.cue_private_similarity`),
    timeout_ms: timeout,
    limit,
    ...(c.endpoint !== undefined && { endpoint: c.endpoint }),
    ...(sidecar && { sidecar }),
  };
  return { ...resolved, key: embeddingModelKey(resolved) };
}

// ---- loopback client ----

export interface EmbedRequest {
  /** Sent as `model` and expected back in the response. */
  model: string;
  input: readonly string[];
  /** Sidecar extension: which encode kwargs to use. Omitted for servers that do not take it (Hermes / Qwen). */
  input_type?: 'query' | 'document';
}

/** POST to a numeric loopback `/v1/embeddings`; a direct socket that bypasses environment proxies. */
export function embedLoopback(url: URL, req: EmbedRequest, signal: AbortSignal): Promise<readonly (readonly number[])[]> {
  const body = JSON.stringify({ model: req.model, input: req.input, encoding_format: 'float', ...(req.input_type && { input_type: req.input_type }) });
  return new Promise((resolve, reject) => {
    // A redirect is an error and gets no second request.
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
        reject(Object.assign(new Error(`Local embedding request failed (HTTP ${res.statusCode ?? 0})`), { code: 'EMBED_HTTP' }));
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
          if (response.model !== req.model || !Array.isArray(response.data)) {
            throw new Error('Unexpected local embedding model or response');
          }
          const rows = [...response.data].sort((a, b) => a.index - b.index);
          if (rows.some((row, index) => row.index !== index)) throw new Error('Invalid local embedding indices');
          resolve(rows.map((row) => row.embedding));
        } catch {
          reject(Object.assign(new Error('Invalid local embedding response'), { code: 'EMBED_BAD' }));
        }
      });
    });
    r.on('error', reject);
    r.end(body);
  });
}

/** Checks count, dimension, finiteness and non-zero; returns Float32 copies (not normalised). */
export function validatedVectors(embeddings: readonly (readonly number[])[], count: number, dim: number): Float32Array[] {
  if (!Array.isArray(embeddings) || embeddings.length !== count) throw Object.assign(new Error('Invalid embedding count'), { code: 'EMBED_BAD' });
  return embeddings.map((embedding) => {
    if (!Array.isArray(embedding) || embedding.length !== dim ||
        embedding.some((value) => typeof value !== 'number' || !Number.isFinite(value) || Math.abs(value) > 1.01) ||
        !embedding.some((value) => value !== 0)) {
      throw Object.assign(new Error('Invalid embedding vector'), { code: 'EMBED_BAD' });
    }
    return Float32Array.from(embedding);
  });
}

/** Unit-length copy (cosine = dot product afterwards). */
export function normalized(v: Float32Array): Float32Array {
  let n = 0;
  for (const x of v) n += x * x;
  n = Math.sqrt(n);
  const out = new Float32Array(v.length);
  for (let i = 0; i < v.length; i++) out[i] = v[i]! / n;
  return out;
}

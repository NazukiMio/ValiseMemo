// P3-vector-1: the local vector channel on the v2 turn.user path. Stub embedders and loopback stub servers only;
// no network, no model.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { executeForget } from '../../src/control/forget.ts';
import { MemoryService } from '../../src/service/api.ts';
import { callService, connectService } from '../../src/service/client.ts';
import { loadServiceConfig } from '../../src/service/config.ts';
import { startDaemon } from '../../src/service/daemon.ts';
import { openStore, type Db } from '../../src/store/db.ts';
import { createItem, getItem, updateItem, type ItemRow } from '../../src/store/items.ts';
import { appendRecord, openSession } from '../../src/store/records.ts';
import {
  embedLoopback, embeddingModelKey, EmbeddingConfigError, JINA_V5_SMALL, QWEN3_0_6B, resolveEmbedding,
} from '../../src/retrieve/embedding.ts';
import { HYBRID_EMBEDDING_MODEL } from '../../src/retrieve/hybrid.ts';
import { HYBRID_RECALL_DEFAULTS } from '../../src/retrieve/hybrid-policy.ts';
import { VectorChannel, type VectorEmbedder } from '../../src/retrieve/vector.ts';
import { vectorTables } from '../../src/store/vectors.ts';
import { EmbedSidecar } from '../../src/service/embed-sidecar.ts';
import { freshStore } from '../helpers.ts';

const NOW = 1_790_000_000;
const DIM = 16;
const PACKAGE_MEMORY = '代码库的依赖由 pnpm 管理，执行 pnpm install 安装。';
const PACKAGE_QUERY = '这个工程需要的第三方库该怎么装？';
const HIKE_MEMORY = '周末去山里走路时膝盖容易疼，要带护膝。';

// Topic axes for the stub: texts sharing a topic word point the same way; everything else only has the base axis.
const TOPICS: string[][] = [['pnpm', '第三方库', '依赖'], ['爬山', '山里', '护膝'], ['猫', '宠物']];
function stubVector(text: string): number[] {
  const v = new Array<number>(DIM).fill(0);
  TOPICS.forEach((words, axis) => { if (words.some((w) => text.includes(w))) v[axis] = 1; });
  v[DIM - 1] = 0.1;
  return v;
}

function stubEmbedder(log: { query: string[]; document: string[] } = { query: [], document: [] }): VectorEmbedder & { log: typeof log } {
  const fn = (async (inputs: readonly string[], kind: 'query' | 'document') => {
    log[kind].push(...inputs);
    return inputs.map(stubVector);
  }) as unknown as VectorEmbedder & { log: typeof log };
  fn.log = log;
  return fn;
}

const EMBED = { endpoint: 'http://127.0.0.1:9/v1/embeddings', dim: DIM };
/** Tiny stores put every item in the frozen profile (then never recalled); turn that off where it is not the point. */
const NOPROF = { budgets: { profile_tokens: 0 }, timezone: 'UTC' };

function item(db: Db, gist: string, opts: Partial<Pick<ItemRow, 'kind' | 'visibility' | 'importance'>> = {}): ItemRow {
  const s = openSession(db, 'seed', NOW - 100);
  const rec = appendRecord(db, { session_id: s, role: 'user', source: 'user', content: gist, ts: NOW - 100 });
  return createItem(db, {
    partition: 'user', kind: opts.kind ?? 'fact', gist, source_type: 'user_stated', status: 'confirmed',
    importance: (opts.importance ?? 2) as 1 | 2 | 3 | 4, visibility: opts.visibility ?? 'open', evidence: [rec.record_id],
  });
}

function injectedIds(db: Db, injectionId: string | null): string[] {
  if (!injectionId) return [];
  const row = db.prepare('SELECT item_ids FROM injections WHERE injection_id = ?').get(injectionId) as { item_ids: string } | undefined;
  return row ? (JSON.parse(row.item_ids) as { item_id: string }[]).map((x) => x.item_id) : [];
}

function vectorAudit(db: Db, injectionId: string | null): Record<string, unknown> | null {
  const row = db.prepare("SELECT after FROM audit_log WHERE action = 'recall_vector' AND target = ?").get(injectionId) as { after: string } | undefined;
  return row ? JSON.parse(row.after) as Record<string, unknown> : null;
}

// ---------------- config ----------------

test('embedding config: jina is the default preset at the lab operating point; Qwen stays a valid preset', () => {
  const j = resolveEmbedding({ sidecar: { python: '/opt/venv/bin/python' } });
  assert.equal(j.model, 'jinaai/jina-embeddings-v5-text-small');
  assert.equal(j.dim, 1024);
  assert.equal(j.open_similarity, 0.375);
  assert.equal(j.private_similarity, 0.365); // the lab's open threshold minus 0.01
  assert.equal(j.timeout_ms, 400);
  assert.deepEqual(j.query.encode, { task: 'retrieval', prompt_name: 'query' });
  assert.deepEqual(j.document.encode, { task: 'retrieval', prompt_name: 'document' });
  assert.match(j.key, /^[0-9a-f]{16}$/);
  const q = resolveEmbedding({ preset: 'qwen3-0.6b', endpoint: 'http://127.0.0.1:8080/v1/embeddings' });
  assert.equal(q.model, QWEN3_0_6B.model);
  assert.equal(q.open_similarity, HYBRID_RECALL_DEFAULTS.openSimilarity);
  assert.equal(q.private_similarity, HYBRID_RECALL_DEFAULTS.privateSimilarity);
  assert.notEqual(q.key, j.key);
  // Overrides win over the preset.
  const o = resolveEmbedding({ endpoint: EMBED.endpoint, open_similarity: 0.4, timeout_ms: 250, query: { prefix: 'q: ' } });
  assert.equal(o.open_similarity, 0.4);
  assert.equal(o.timeout_ms, 250);
  assert.equal(o.query.prefix, 'q: ');
  assert.deepEqual(o.query.encode, JINA_V5_SMALL.query.encode);
});

test('embedding config: invalid values fail with a clear message, and never echo an endpoint', () => {
  const bad: [unknown, RegExp][] = [
    [{}, /needs endpoint .* or sidecar/],
    [{ endpoint: EMBED.endpoint, sidecar: { python: '/x/python' } }, /not both/],
    [{ endpoint: 'http://example.test/v1/embeddings' }, /numeric loopback/],
    [{ endpoint: 'https://127.0.0.1:1/v1/embeddings' }, /numeric loopback/],
    [{ endpoint: 'http://user:secret@127.0.0.1:1/v1/embeddings' }, /numeric loopback/],
    [{ sidecar: { python: 'venv/bin/python' } }, /absolute path/],
    [{ sidecar: { python: '/x/python', device: 'tpu' } }, /device/],
    [{ endpoint: EMBED.endpoint, timeout_ms: 2000 }, /timeout_ms/],
    [{ endpoint: EMBED.endpoint, private_similarity: 1.5 }, /private_similarity/],
    [{ endpoint: EMBED.endpoint, dim: 3 }, /dim/],
    [{ endpoint: EMBED.endpoint, preset: 'other' }, /preset/],
    [{ endpoint: EMBED.endpoint, api_key: 'x' }, /unknown key/],
    [{ endpoint: EMBED.endpoint, query: { encode: { task: { nested: 1 } } } }, /encode\.task/],
  ];
  for (const [cfg, re] of bad) {
    assert.throws(() => resolveEmbedding(cfg), (e: Error) => e instanceof EmbeddingConfigError && re.test(e.message) &&
      !e.message.includes('secret') && !e.message.includes('example.test'), JSON.stringify(cfg));
  }
  // valise.json is validated on load.
  const dir = mkdtempSync(join(tmpdir(), 'valise-emb-'));
  try {
    writeFileSync(join(dir, 'valise.json'), JSON.stringify({ embedding: { endpoint: EMBED.endpoint, timeout_ms: 9 } }));
    assert.throws(() => loadServiceConfig(join(dir, 'memory.db')), /embedding\.timeout_ms/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('model key: document-side settings invalidate stored vectors; query prefix and thresholds do not', () => {
  const base = resolveEmbedding({ endpoint: EMBED.endpoint });
  assert.equal(resolveEmbedding({ endpoint: EMBED.endpoint, query: { prefix: 'Q: ' }, open_similarity: 0.5 }).key, base.key);
  assert.notEqual(resolveEmbedding({ endpoint: EMBED.endpoint, document: { prefix: 'D: ' } }).key, base.key);
  assert.notEqual(resolveEmbedding({ endpoint: EMBED.endpoint, model: 'org/other' }).key, base.key);
  assert.notEqual(resolveEmbedding({ endpoint: EMBED.endpoint, dim: 768 }).key, base.key);
  assert.equal(embeddingModelKey(base), base.key);
});

// ---------------- the async turn.user path ----------------

test('turnUserAsync recalls a zero-overlap paraphrase through stored vectors; without embedding config it does not', async () => {
  const { db } = freshStore();
  const target = item(db, PACKAGE_MEMORY);
  item(db, HIKE_MEMORY);
  const plain = new MemoryService(db, { ...NOPROF });
  const s0 = plain.sessionOpen({ agent: 'claude-code', host_session_id: 'plain', now: NOW });
  const lexical = await plain.turnUserAsync({ session_id: s0.session_id, text: PACKAGE_QUERY, now: NOW + 1 });
  assert.ok(!injectedIds(db, lexical.injection_id).includes(target.item_id), 'lexical alone does not find it');
  assert.equal(vectorAudit(db, lexical.injection_id), null, 'no vector trace without a channel');

  const embedder = stubEmbedder();
  const svc = new MemoryService(db, { ...NOPROF, embedding: EMBED }, {}, { embedder });
  const fill = await svc.vectors!.backfill();
  assert.deepEqual({ embedded: fill.embedded, remaining: fill.remaining }, { embedded: 2, remaining: 0 });
  const s = svc.sessionOpen({ agent: 'claude-code', host_session_id: 'vec', now: NOW });
  const r = await svc.turnUserAsync({ session_id: s.session_id, text: PACKAGE_QUERY, now: NOW + 2 });
  assert.ok(injectedIds(db, r.injection_id).includes(target.item_id));
  assert.match(r.context, /pnpm/);
  const trace = vectorAudit(db, r.injection_id)!;
  assert.equal(trace.state, 'vector');
  assert.ok(Number(trace.accepted) >= 1, 'recall accepted the bound candidates (row and query keys match)');
  assert.equal(JSON.stringify(trace).includes('pnpm'), false, 'the trace holds no content');
  const st = svc.summary().embedding as Record<string, unknown>;
  assert.equal(st.last, 'vector');
  assert.deepEqual(st.coverage, { embedded: 2, eligible: 2 });
  // The query embedding is the redacted topic frame with the query prefix (jina: none) and kind "query".
  assert.deepEqual(embedder.log.query, [PACKAGE_QUERY.normalize('NFKC')]);
});

test('privacy: a private item needs the private threshold and the owner test; sealed is never embedded or recalled', async () => {
  const { db } = freshStore();
  const priv = item(db, '复健时爬山要带护膝', { visibility: 'private' });
  const sealed = item(db, '爬山保险的理赔代码', { visibility: 'sealed' });
  const embedder = stubEmbedder();
  const svc = new MemoryService(db, { ...NOPROF, embedding: EMBED, default_agent: { model_location: 'local' } }, {}, { embedder });
  await svc.vectors!.backfill();
  assert.ok(!embedder.log.document.some((t) => t.includes('理赔代码')), 'sealed text never reaches the embedder');
  const s = svc.sessionOpen({ agent: 'claude-code', host_session_id: 'p', now: NOW });
  // Third-person question: not the owner's topic, so the private item stays out even at similarity 1.
  const other = await svc.turnUserAsync({ session_id: s.session_id, text: '我同事问他去爬山该准备什么', now: NOW + 1 });
  assert.ok(!injectedIds(db, other.injection_id).includes(priv.item_id));
  const own = await svc.turnUserAsync({ session_id: s.session_id, text: '我下周去爬山，要准备什么？', now: NOW + 2 });
  assert.ok(injectedIds(db, own.injection_id).includes(priv.item_id));
  assert.ok(!injectedIds(db, own.injection_id).includes(sealed.item_id));
  // Below the private threshold the owner's own topic is not enough.
  const strict = new MemoryService(db, { ...NOPROF, embedding: { ...EMBED, private_similarity: 1 }, default_agent: { model_location: 'local' } }, {}, { embedder });
  const s2 = strict.sessionOpen({ agent: 'claude-code', host_session_id: 'p2', now: NOW });
  await strict.vectors!.backfill();
  const r = await strict.turnUserAsync({ session_id: s2.session_id, text: '我下周去走走，要准备什么？我膝盖不好', now: NOW + 3 });
  assert.ok(!injectedIds(db, r.injection_id).includes(priv.item_id));
});

test('rollover during the await: the new session profile exclusion wins; a profile item is never recalled twice', async () => {
  const { db } = freshStore();
  const embedder = stubEmbedder();
  const svc = new MemoryService(db, { timezone: 'UTC', embedding: EMBED }, {}, { embedder });
  const s = svc.sessionOpen({ agent: 'claude-code', host_session_id: 'roll', now: NOW });
  await svc.turnUserAsync({ session_id: s.session_id, text: '你好', now: NOW + 1 }); // rollover needs a user turn first
  // Created after the session froze its profile: not in the old profile, but core (importance 4) for the next one.
  const target = item(db, PACKAGE_MEMORY, { importance: 4 });
  await svc.vectors!.backfill();
  const before = db.prepare('SELECT profile_items FROM v2_sessions ORDER BY rowid DESC LIMIT 1').get() as { profile_items: string };
  assert.ok(!(JSON.parse(before.profile_items) as string[]).includes(target.item_id));
  const r = await svc.turnUserAsync({ session_id: s.session_id, text: `换个话题，${PACKAGE_QUERY}`, now: NOW + 5 });
  const sessions = db.prepare('SELECT session_id, profile_items FROM v2_sessions ORDER BY rowid').all() as { session_id: string; profile_items: string }[];
  assert.equal(sessions.length, 2, 'the turn rolled the session over');
  assert.ok((JSON.parse(sessions[1]!.profile_items) as string[]).includes(target.item_id), 'the new profile holds the item');
  assert.ok(!injectedIds(db, r.injection_id).includes(target.item_id), 'so the vector candidate is not injected again');
  assert.equal(svc.vectors!.last!.state, 'vector');
  assert.ok(svc.vectors!.last!.candidates >= 1, 'the channel did offer it (computed against the old profile)');
});

// ---------------- persistence ----------------

test('persistence: a restart re-embeds nothing; a model change drops the old vectors and rebuilds', async () => {
  const { db, path } = freshStore();
  for (let i = 0; i < 20; i++) item(db, `第${i}条记录：家里的猫每天早上要喂一次`);
  const first = stubEmbedder();
  const a = new VectorChannel(db, resolveEmbedding(EMBED), { embedder: first });
  const r1 = await a.backfill();
  assert.deepEqual({ embedded: r1.embedded, remaining: r1.remaining, eligible: r1.eligible }, { embedded: 20, remaining: 0, eligible: 20 });
  db.close();
  const db2 = openStore(path);
  try {
    const again = stubEmbedder();
    const b = new VectorChannel(db2, resolveEmbedding(EMBED), { embedder: again });
    const r2 = await b.backfill();
    assert.equal(r2.embedded, 0);
    assert.equal(again.log.document.length, 0, 'no document reached the embedder after the restart');
    assert.deepEqual(b.coverage(), { embedded: 20, eligible: 20 });
    // Bounded runs: 64 docs at most per run.
    for (let i = 20; i < 100; i++) item(db2, `第${i}条记录：宠物要定期驱虫`);
    const r3 = await b.backfill();
    assert.deepEqual({ embedded: r3.embedded, remaining: r3.remaining }, { embedded: 64, remaining: 16 });
    const r4 = await b.backfill();
    assert.deepEqual({ embedded: r4.embedded, remaining: r4.remaining }, { embedded: 16, remaining: 0 });
    // Model change.
    const otherCfg = resolveEmbedding({ ...EMBED, model: 'org/another-model' });
    const c = new VectorChannel(db2, otherCfg, { embedder: stubEmbedder() });
    c.activate();
    assert.deepEqual(vectorTables(db2), [`cue_vec_${otherCfg.key}`, `item_vec_${otherCfg.key}`], 'the old model tables are gone');
    const models = db2.prepare('SELECT model_key, model_name, active FROM embed_models').all() as { model_key: string; model_name: string; active: number }[];
    assert.deepEqual(models.map((m) => ({ ...m })), [{ model_key: otherCfg.key, model_name: 'org/another-model', active: 1 }]);
    assert.deepEqual(c.coverage(), { embedded: 0, eligible: 100 });
    await c.backfill();
    await c.backfill();
    assert.deepEqual(c.coverage(), { embedded: 100, eligible: 100 });
  } finally {
    db2.close();
  }
});

test('stale vectors: forget deletes the vector at once; a changed or superseded row is never matched to its old vector', async () => {
  const { db } = freshStore();
  const forgotten = item(db, PACKAGE_MEMORY);
  const changed = item(db, '依赖升级前先读变更说明');
  const embedder = stubEmbedder();
  const svc = new MemoryService(db, { embedding: EMBED }, {}, { embedder });
  const ch = svc.vectors!;
  await ch.backfill();
  const table = vectorTables(db).find((t) => t.startsWith('item_vec_'))!;
  const ids = () => (db.prepare(`SELECT item_id FROM ${table}`).all() as { item_id: string }[]).map((r) => r.item_id).sort();
  assert.deepEqual(ids(), [forgotten.item_id, changed.item_id].sort());

  executeForget(db, { type: 'item', itemId: forgotten.item_id });
  assert.ok(!getItem(db, forgotten.item_id));
  assert.deepEqual(ids(), [changed.item_id], 'the forgotten item lost its vector in the forget transaction');
  let out = await ch.candidates(PACKAGE_QUERY, { now: NOW });
  assert.ok(!out.candidates.some((c) => c.item_id === forgotten.item_id));

  // An edit changes the row key: the stored vector no longer counts until it is re-embedded.
  const cur = getItem(db, changed.item_id)!;
  updateItem(db, cur.item_id, cur.version, { gist: '升级第三方库前先读变更说明' }, 'user');
  out = await ch.candidates(PACKAGE_QUERY, { now: NOW });
  assert.ok(!out.candidates.some((c) => c.item_id === changed.item_id), 'old vector of a changed row is not used');
  assert.equal(out.missing, 1);
  await ch.backfill();
  out = await ch.candidates(PACKAGE_QUERY, { now: NOW });
  assert.ok(out.candidates.some((c) => c.item_id === changed.item_id), 're-embedded under the new row key');

  // Superseded (no longer current): never a candidate, pruned on the next run.
  const now2 = getItem(db, changed.item_id)!;
  updateItem(db, now2.item_id, now2.version, { valid_to_ts: NOW - 10 }, 'user');
  out = await ch.candidates(PACKAGE_QUERY, { now: NOW });
  assert.ok(!out.candidates.some((c) => c.item_id === changed.item_id));
  const r = await ch.backfill({ now: () => NOW });
  assert.equal(r.pruned, 1);
  assert.deepEqual(ids(), []);
});

test('backfill does not write a vector for a row forgotten while its batch was being embedded', async () => {
  const { db } = freshStore();
  const a = item(db, PACKAGE_MEMORY);
  const b = item(db, HIKE_MEMORY);
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const slow: VectorEmbedder = async (inputs) => { await gate; return inputs.map(stubVector); };
  const ch = new VectorChannel(db, resolveEmbedding(EMBED), { embedder: slow });
  const run = ch.backfill();
  await new Promise((r) => setTimeout(r, 10));
  executeForget(db, { type: 'item', itemId: a.item_id });
  release();
  const r = await run;
  assert.equal(r.embedded, 1);
  const table = vectorTables(db).find((t) => t.startsWith('item_vec_'))!;
  assert.deepEqual((db.prepare(`SELECT item_id FROM ${table}`).all() as { item_id: string }[]).map((x) => x.item_id), [b.item_id]);
});

// ---------------- fail open ----------------

test('fail open: timeout, bad vectors, errors and a missing endpoint each give a lexical turn with the reason', async () => {
  const { db } = freshStore();
  const target = item(db, PACKAGE_MEMORY);
  item(db, '阳台的绿萝每周日浇水'); // lexical match for the lexical-only check
  const good = stubEmbedder();
  const seeded = new VectorChannel(db, resolveEmbedding(EMBED), { embedder: good });
  await seeded.backfill();
  const cases: [string, VectorEmbedder, number][] = [
    ['lexical:timeout', () => new Promise(() => {}), 100],
    ['lexical:bad-vectors', async (inputs) => inputs.map(() => new Array(DIM + 1).fill(0.1)), 400],
    ['lexical:bad-vectors', async (inputs) => inputs.map(() => new Array(DIM).fill(Number.NaN)), 400],
    ['lexical:bad-vectors', async (inputs) => inputs.map(() => new Array(DIM).fill(0)), 400],
    ['lexical:bad-vectors', async () => [], 400],
    ['lexical:error', async () => { throw new Error('boom'); }, 400],
  ];
  for (const [i, [state, embedder, timeout]] of cases.entries()) {
    const svc = new MemoryService(db, { ...NOPROF, embedding: { ...EMBED, timeout_ms: Math.max(50, timeout) } }, {}, { embedder });
    const s = svc.sessionOpen({ agent: 'claude-code', host_session_id: `f${i}`, now: NOW });
    const t0 = Date.now();
    const r = await svc.turnUserAsync({ session_id: s.session_id, text: `${PACKAGE_QUERY}另外，阳台的绿萝是每周日浇水吗？`, now: NOW + i + 1 });
    assert.ok(Date.now() - t0 < timeout + 1000, `${state}: the turn did not hang`);
    assert.ok(!injectedIds(db, r.injection_id).includes(target.item_id), `${state}: no vector recall`);
    assert.match(r.context, /绿萝/, `${state}: the lexical channel still answers`);
    assert.equal(vectorAudit(db, r.injection_id)!.state, state);
    assert.equal((svc.summary().embedding as { last: string }).last, state);
  }
  // A sidecar-configured channel with no endpoint yet (starting) or a dead one (down).
  const sc = new MemoryService(db, { ...NOPROF, embedding: { sidecar: { python: '/nonexistent/python' }, dim: DIM } });
  const s = sc.sessionOpen({ agent: 'claude-code', host_session_id: 'sc', now: NOW });
  sc.vectors!.setEndpoint(null, 'starting');
  let r = await sc.turnUserAsync({ session_id: s.session_id, text: PACKAGE_QUERY, now: NOW + 20 });
  assert.equal(vectorAudit(db, r.injection_id)!.state, 'lexical:starting');
  sc.vectors!.setEndpoint(null, 'down');
  r = await sc.turnUserAsync({ session_id: s.session_id, text: PACKAGE_QUERY, now: NOW + 21 });
  assert.equal(vectorAudit(db, r.injection_id)!.state, 'lexical:down');
  // An unknown session still fails as before through the async path.
  await assert.rejects(sc.turnUserAsync({ session_id: 'vs_nope', text: 'x' }), { name: 'UnknownSession' });
});

// ---------------- loopback client and Hermes ----------------

interface StubServer { url: string; bodies: Record<string, unknown>[]; server: Server; close(): Promise<void> }

async function stubServer(handler: (body: { model: string; input: string[]; input_type?: string }, req: IncomingMessage) => Promise<unknown> | unknown, model = JINA_V5_SMALL.model): Promise<StubServer> {
  const bodies: Record<string, unknown>[] = [];
  const server = createServer((req, res) => {
    let data = '';
    req.on('data', (c) => { data += c; });
    req.on('end', async () => {
      const body = JSON.parse(data);
      bodies.push(body);
      const out = await handler(body, req);
      if (out === undefined) return; // hang
      const vecs = out as number[][];
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ model, data: vecs.map((embedding, index) => ({ index, embedding })) }));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const port = (server.address() as { port: number }).port;
  return {
    url: `http://127.0.0.1:${port}/v1/embeddings`, bodies, server,
    close: () => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); }),
  };
}

test('Hermes unchanged: the hybrid builder keeps the Qwen3 model name, instruction, dimension and request shape', async () => {
  // The literals Hermes' worker has always sent (retrieve/hybrid.ts before P3-vector-1).
  assert.equal(HYBRID_EMBEDDING_MODEL, 'Qwen3-Embedding-0.6B');
  assert.equal(QWEN3_0_6B.query.prefix, 'Instruct: Retrieve stored memories relevant to the user’s personal request.\nQuery: ');
  assert.equal(QWEN3_0_6B.dim, 1024);
  assert.deepEqual(HYBRID_RECALL_DEFAULTS, { openSimilarity: 0.53, privateSimilarity: 0.52 });
  // The shared client sends exactly {model, input, encoding_format} when no input_type is given (Hermes' path).
  const srv = await stubServer((b) => b.input.map(() => new Array(1024).fill(0.01)), HYBRID_EMBEDDING_MODEL);
  try {
    const url = new URL(srv.url);
    await embedLoopback(url, { model: HYBRID_EMBEDDING_MODEL, input: ['a'] }, AbortSignal.timeout(2000));
    assert.deepEqual(srv.bodies[0], { model: 'Qwen3-Embedding-0.6B', input: ['a'], encoding_format: 'float' });
    // A response naming another model is rejected, as before.
    await assert.rejects(embedLoopback(url, { model: 'other', input: ['a'] }, AbortSignal.timeout(2000)), /Invalid local embedding response/);
  } finally {
    await srv.close();
  }
});

// ---------------- daemon ----------------

function tempStore(t: { after(fn: () => unknown): void }, config: object) {
  const dir = mkdtempSync(join(tmpdir(), 'valised-vec-'));
  const store = join(dir, 'memory.db');
  writeFileSync(join(dir, 'valise.json'), JSON.stringify(config));
  return { dir, store, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function seedStore(store: string): ItemRow {
  const db = openStore(store);
  try {
    return item(db, PACKAGE_MEMORY);
  } finally {
    db.close();
  }
}

test('daemon: turn.user waits on its embedding without letting a later turn.assistant overtake it; status bypasses', async (t) => {
  let delayNext = false;
  const srv = await stubServer(async (b) => {
    if (b.input_type === 'query' && delayNext) await new Promise((r) => setTimeout(r, 300));
    return b.input.map(stubVector);
  });
  const { store, cleanup } = tempStore(t, { ...NOPROF, embedding: { endpoint: srv.url, dim: DIM, timeout_ms: 1000 } });
  const target = seedStore(store);
  const daemon = await startDaemon({ store, idleExitSeconds: 60 });
  assert.ok(daemon);
  const client = await connectService(store, { spawn: false, timeoutMs: 2000 });
  t.after(async () => { client.close(); await daemon!.close(); await srv.close(); cleanup(); });
  // Wait for the start-up backfill.
  for (let i = 0; i < 100; i++) {
    const st = await client.call<{ embedding: { coverage: { embedded: number } } }>('status');
    if (st.embedding.coverage.embedded === 1) break;
    await new Promise((r) => setTimeout(r, 20));
  }
  const s = await client.call<{ session_id: string }>('session.open', { agent: 'claude-code', host_session_id: 'q' });
  delayNext = true;
  const order: string[] = [];
  const user = client.call<{ context: string; injection_id: string }>('turn.user', { session_id: s.session_id, text: PACKAGE_QUERY }, 3000)
    .then((r) => { order.push('turn.user'); return r; });
  const assistant = client.call('turn.assistant', { session_id: s.session_id, text: '用 pnpm install。' }, 3000).then(() => order.push('turn.assistant'));
  const status = client.call<{ embedding: { state: string } }>('status', {}, 3000).then((r) => { order.push('status'); return r; });
  const [u, , st] = await Promise.all([user, assistant, status]);
  const kinds = srv.bodies.map((b) => b.input_type);
  assert.ok(kinds.includes('query') && kinds.includes('document') && !kinds.includes(undefined), 'every request names its input type');
  assert.deepEqual(order, ['status', 'turn.user', 'turn.assistant']);
  assert.equal(st.embedding.state, 'ready');
  assert.match(u.context, /pnpm/);
  const db = openStore(store);
  try {
    const roles = (db.prepare("SELECT role FROM records WHERE session_id = (SELECT session_id FROM v2_sessions WHERE handle = ?) ORDER BY rowid").all(s.session_id) as { role: string }[]).map((r) => r.role);
    assert.deepEqual(roles, ['user', 'assistant'], 'records are in arrival order');
    assert.ok(injectedIds(db, u.injection_id).includes(target.item_id));
  } finally {
    db.close();
  }
});

test('daemon: an embedding server that is down or hangs never fails or holds the turn', async (t) => {
  const srv = await stubServer(() => undefined); // never answers
  const { store, cleanup } = tempStore(t, { ...NOPROF, embedding: { endpoint: srv.url, dim: DIM, timeout_ms: 150 } });
  seedStore(store);
  const daemon = await startDaemon({ store, idleExitSeconds: 60 });
  assert.ok(daemon);
  t.after(async () => { await daemon!.close(); await srv.close(); cleanup(); });
  const s = await callService<{ session_id: string }>(store, 'session.open', { agent: 'claude-code', host_session_id: 'h' }, { spawn: false });
  const t0 = Date.now();
  const r = await callService<{ context: string }>(store, 'turn.user', { session_id: s.session_id, text: '安装依赖用 pnpm 吗' }, { spawn: false, timeoutMs: 2000 });
  assert.ok(Date.now() - t0 < 1500, `turn took ${Date.now() - t0} ms`);
  assert.equal(typeof r.context, 'string');
  const st = await callService<{ embedding: { last: string } }>(store, 'status', {}, { spawn: false });
  assert.equal(st.embedding.last, 'lexical:timeout');
});

test('sidecar manager: READY handshake gives a loopback endpoint; stop ends the process; a crash is reported as down', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'valise-sc-'));
  try {
    // A stand-in sidecar (Node, not Python): prints READY, exits on stdin EOF or SIGTERM, or crashes when asked.
    const script = join(dir, 'fake.mjs');
    writeFileSync(script, `
      if (process.argv.includes('crash-model')) { setTimeout(() => process.exit(2), 50); }
      else { process.stdout.write('READY 45678\\n'); process.stdin.on('end', () => process.exit(0)); process.stdin.resume(); }
      setInterval(() => {}, 1000);
    `);
    const states: string[] = [];
    const cfg = resolveEmbedding({ dim: DIM, sidecar: { python: process.execPath, script } });
    const sc = new EmbedSidecar(cfg, (endpoint, state) => states.push(`${state}${endpoint ? ' ' + endpoint : ''}`));
    sc.start();
    for (let i = 0; i < 100 && sc.state !== 'ready'; i++) await new Promise((r) => setTimeout(r, 20));
    assert.equal(sc.endpoint, 'http://127.0.0.1:45678/v1/embeddings');
    await sc.stop();
    assert.deepEqual(states, ['starting', 'ready http://127.0.0.1:45678/v1/embeddings', 'off']);

    const crashCfg = resolveEmbedding({ dim: DIM, model: 'crash-model', sidecar: { python: process.execPath, script } });
    const crash = new EmbedSidecar(crashCfg, () => {});
    crash.start();
    for (let i = 0; i < 100 && crash.state !== 'down'; i++) await new Promise((r) => setTimeout(r, 20));
    assert.equal(crash.state, 'down');
    assert.equal(crash.endpoint, null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

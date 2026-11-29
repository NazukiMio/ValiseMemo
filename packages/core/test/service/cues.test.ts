// P4-cue-1: write-time "applies when" cues. Stub cue model (fetch stub on the compile route) and stub embedder only;
// no network, no model.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { executeForget } from '../../src/control/forget.ts';
import { recall } from '../../src/retrieve/recall.ts';
import { MemoryService } from '../../src/service/api.ts';
import { BatchDriver, compileRoute, type CompileRoute } from '../../src/service/batch-compile.ts';
import { type Db } from '../../src/store/db.ts';
import { createItem, discardCandidate, getItem, updateItem, type ItemRow } from '../../src/store/items.ts';
import { appendRecord, openSession } from '../../src/store/records.ts';
import {
  CUE_BATCH_ITEMS, CUE_PROMPT_HASH, CUE_STATE_FLAG, cueEligibleItems, cueRequest, dueCueItems, parseCueReply, runCuePass,
  type CueCaller,
} from '../../src/compile/cues.ts';
import { liveCues } from '../../src/store/cues.ts';
import { rowKey } from '../../src/retrieve/hybrid.ts';
import { resolveEmbedding } from '../../src/retrieve/embedding.ts';
import { VectorChannel, type VectorEmbedder } from '../../src/retrieve/vector.ts';
import { getFlag, setFlag } from '../../src/store/db.ts';
import { freshStore } from '../helpers.ts';

const NOW = 1_790_000_000;
const ENV = { TEST_COMPILE_KEY: 'sk-test-not-a-real-key' };
const CLOUD = { location: 'cloud' as const };
const LOCAL = { location: 'local' as const };

function route(over: Record<string, unknown> = {}): CompileRoute {
  return compileRoute({ base_url: 'https://compile.example.test/v1', model: 'test-model', api_key_env: 'TEST_COMPILE_KEY', ...over }, ENV)!;
}

function item(db: Db, gist: string, opts: Partial<Pick<ItemRow, 'kind' | 'visibility' | 'importance' | 'condition'>> & { status?: 'confirmed' | 'candidate' } = {}): ItemRow {
  const s = openSession(db, 'seed', NOW - 100);
  const rec = appendRecord(db, { session_id: s, role: 'user', source: 'user', content: gist, ts: NOW - 100 });
  return createItem(db, {
    partition: 'user', kind: opts.kind ?? 'fact', gist, source_type: 'user_stated', status: opts.status ?? 'confirmed',
    importance: (opts.importance ?? 2) as 1 | 2 | 3 | 4, visibility: opts.visibility ?? 'open', evidence: [rec.record_id],
    ...(opts.condition && { condition: opts.condition }),
  });
}

/** A stub cue model: cues per item number from `make`, or a fixed reply. Records every request. */
function cueModel(make: (gist: string, n: number) => string[] | null = (g) => [`关于${g.slice(0, 4)}的情况`, `要用到${g.slice(0, 3)}的时候`]) {
  const seen: { system: string; user: string }[] = [];
  const call: CueCaller = async (req) => {
    seen.push(req);
    const gists = [...req.user.matchAll(/^(\d+)\. (.+?)(?: \(when: .*\))?$/gm)].map((m) => m[2]!);
    return { reply: { items: gists.map((g, i) => ({ n: i + 1, cues: make(g, i + 1) ?? [] })) }, usage: { prompt_tokens: 10, completion_tokens: 20 } };
  };
  return { call, seen };
}

// ---------------- prompt, parsing, retry ----------------

test('cue prompt: fixed English template from the prompts package, versioned and hashed; items carry gist and condition only', () => {
  assert.match(CUE_PROMPT_HASH, /^[0-9a-f]{12}$/);
  const r = cueRequest([{ gist: '每周二晚上去攀岩', condition: '天气好' }, { gist: 'Prefers tea', condition: null }]);
  assert.match(r.system, /^Below is a numbered list of memory items about one user/);
  assert.match(r.system, /Return one JSON object and nothing else/);
  assert.equal(r.user, 'Items:\n1. 每周二晚上去攀岩 (when: 天气好)\n2. Prefers tea');
});

test('cue parsing: shape checks, item numbers in range, unparseable reply retried once, then counted as a failed attempt', async () => {
  assert.throws(() => parseCueReply({}, 2), { name: 'CueReplyError' });
  assert.throws(() => parseCueReply({ items: [{ n: 9, cues: ['x'] }] }, 2), { name: 'CueReplyError' });
  const m = parseCueReply({ items: [{ n: 1, cues: ['a', 3, 'b'] }, { n: 2, cues: 'nope' }] }, 2);
  assert.deepEqual([...m], [[1, ['a', 'b']]]);

  const { db } = freshStore();
  const a = item(db, '每周二晚上去攀岩');
  // First reply unparseable, the retry succeeds: 2 calls, cued.
  let n = 0;
  const flaky: CueCaller = async (req) => {
    n++;
    if (n === 1) throw new SyntaxError('Unexpected token');
    return { reply: { items: [{ n: 1, cues: ['周二去岩馆', '找人少的时间运动'] }] } };
  };
  const r1 = await runCuePass(db, CLOUD, flaky, { now: () => NOW });
  assert.deepEqual({ state: r1.state, calls: r1.calls, cued: r1.cued }, { state: 'ok', calls: 2, cued: 1 });
  assert.match(String(n), /^2$/);
  assert.deepEqual(liveCues(db, [getItem(db, a.item_id)!], rowKey).get(a.item_id), ['周二去岩馆', '找人少的时间运动']);

  // Always unparseable: 2 calls per pass, the item fails; after CUE_MAX_ATTEMPTS passes it is no longer due.
  const b = item(db, '回复用简体中文');
  const bad: CueCaller = async () => ({ reply: 'not json' });
  const p1 = await runCuePass(db, CLOUD, bad, { now: () => NOW });
  assert.deepEqual({ state: p1.state, calls: p1.calls, failed: p1.failed, remaining: p1.remaining }, { state: 'failed', calls: 2, failed: 1, remaining: 1 });
  const p2 = await runCuePass(db, CLOUD, bad, { now: () => NOW });
  assert.equal(p2.remaining, 0, 'two failed attempts for this row key: not due any more');
  const p3 = await runCuePass(db, CLOUD, bad, { now: () => NOW });
  assert.deepEqual({ state: p3.state, calls: p3.calls }, { state: 'idle', calls: 0 });
  // A changed row is due again.
  const cur = getItem(db, b.item_id)!;
  updateItem(db, cur.item_id, cur.version, { gist: '以后都用简体中文回复' }, 'user');
  assert.equal(dueCueItems(db, CLOUD, NOW).length, 1);
});

test('cue cleaning: redacted cues are dropped, duplicates and the gist itself removed, at most 10 kept', async () => {
  const { db } = freshStore();
  const a = item(db, '常用邮箱');
  const many = Array.from({ length: 14 }, (_, i) => `第${i}种写邮件的场景`);
  const { call } = cueModel(() => ['常用邮箱', '用 sk-abcdefghijklmnopqrstuvwx12345 登录邮箱', '  写邮件  ', '写邮件', ...many]);
  await runCuePass(db, CLOUD, call, { now: () => NOW });
  const cues = liveCues(db, [getItem(db, a.item_id)!], rowKey).get(a.item_id)!;
  assert.equal(cues.length, 10);
  assert.equal(cues[0], '写邮件');
  assert.ok(!cues.some((c) => c.includes('sk-') || c === '常用邮箱'));
});

// ---------------- privacy ----------------

test('privacy: sealed never sent; private not sent to a cloud route, sent to a local one; strict privacy keeps private local-only too', async () => {
  const { db } = freshStore();
  const open = item(db, '喜欢在周末徒步');
  const priv = item(db, '复健用弹力带训练', { visibility: 'private' });
  const sealed = item(db, '家庭保险理赔代码', { visibility: 'sealed' });
  const cloud = cueModel();
  await runCuePass(db, CLOUD, cloud.call, { now: () => NOW });
  const sentCloud = cloud.seen.map((s) => s.user).join('\n');
  assert.match(sentCloud, /周末徒步/);
  assert.doesNotMatch(sentCloud, /弹力带|理赔代码/);
  assert.deepEqual(cueEligibleItems(db, CLOUD, NOW).map((i) => i.item_id), [open.item_id]);
  const local = cueModel();
  await runCuePass(db, LOCAL, local.call, { now: () => NOW });
  const sentLocal = local.seen.map((s) => s.user).join('\n');
  assert.match(sentLocal, /弹力带/);
  assert.doesNotMatch(sentLocal, /理赔代码/);
  assert.ok(!cueEligibleItems(db, { location: 'local', strict: true }, NOW).some((i) => i.item_id === priv.item_id));
  assert.ok(!cueEligibleItems(db, LOCAL, NOW).some((i) => i.item_id === sealed.item_id));
});

// ---------------- compile driver ----------------

const ok = (content: unknown) => new Response(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(content) } }], usage: { prompt_tokens: 50, completion_tokens: 40, total_tokens: 90 } }), { status: 200 });

function seedTurns(db: Db): void {
  const s = openSession(db, 'cue', NOW);
  appendRecord(db, { session_id: s, role: 'user', source: 'user', content: '我每周二晚上去攀岩，因为那天人少。', ts: NOW + 10 });
  appendRecord(db, { session_id: s, role: 'assistant', source: 'assistant', content: '好的，周二人少确实舒服。', ts: NOW + 11 });
  appendRecord(db, { session_id: s, role: 'user', source: 'user', content: '以后回复我都用简体中文。', ts: NOW + 20 });
}

function compileReply(user: string) {
  const data = JSON.parse(user) as { records: { record_id: string; source: string }[] };
  const users = data.records.filter((r) => r.source === 'user');
  return {
    changes: [
      { op: 'add', id: 'c1', kind: 'plan', gist: '每周二晚上去攀岩', reason: '周二人少', status: 'confirmed', evidence: [{ record_id: users[0]!.record_id, quote: '我每周二晚上去攀岩，因为那天人少' }] },
      { op: 'add', id: 'c2', kind: 'directive', gist: '回复用简体中文', status: 'confirmed', importance: 3, evidence: [{ record_id: users[1]!.record_id, quote: '以后回复我都用简体中文' }] },
    ],
  };
}

/** Compile requests get the experience reply; cue requests get `cue(...)`. */
function routeFetch(cue: (user: string) => Response) {
  const calls = { compile: 0, cue: 0 };
  const fetchImpl = (async (_u: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init!.body));
    const system = String(body.messages[0].content);
    if (system.startsWith('Below is a numbered list')) { calls.cue++; return cue(String(body.messages[1].content)); }
    calls.compile++;
    return ok(compileReply(String(body.messages[1].content)));
  }) as typeof fetch;
  return { fetchImpl, calls };
}

test('compile driver: one cue call after a successful batch; off by default (no call, Hermes-style driver unchanged)', async () => {
  for (const cues of [false, true]) {
    const { db } = freshStore();
    seedTurns(db);
    const { fetchImpl, calls } = routeFetch((user) => ok({ items: [...user.matchAll(/^(\d+)\. /gm)].map((m) => ({ n: Number(m[1]), cues: ['周二去岩馆', '找时间运动一下'] })) }));
    const d = new BatchDriver(db, { route: route(), retrieveConfig: {}, minTurns: 1, fetchImpl, setTimer: () => ({ cancel() {} }), ...(cues && { cues }) });
    await d.runNow(true);
    assert.equal(calls.compile, 1);
    assert.equal(calls.cue, cues ? 1 : 0);
    const items = db.prepare("SELECT * FROM items WHERE status = 'confirmed'").all() as unknown as ItemRow[];
    assert.equal(items.length, 2);
    assert.equal(liveCues(db, items, rowKey).size, cues ? 2 : 0);
    if (cues) {
      const st = JSON.parse(getFlag(db, CUE_STATE_FLAG)!);
      assert.deepEqual({ state: st.state, items: st.items, calls: st.calls, cued: st.cued }, { state: 'ok', items: 2, calls: 1, cued: 2 });
      assert.deepEqual(st.usage, { prompt_tokens: 50, completion_tokens: 40, total_tokens: 90 });
      const auditRow = db.prepare("SELECT after FROM audit_log WHERE action = 'cue_pass'").get() as { after: string };
      assert.doesNotMatch(auditRow.after, /攀岩|岩馆/, 'the audit row holds no content');
    }
  }
});

test('compile driver: a cue failure (HTTP, cut reply, bad JSON) never fails or rolls back the compile', async () => {
  const failures: [string, (user: string) => Response][] = [
    ['http', () => new Response('err', { status: 503 })],
    ['length', () => new Response(JSON.stringify({ choices: [{ finish_reason: 'length', message: { content: '{"items": [' } }] }), { status: 200 })],
    ['json', () => new Response(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: 'not json' } }] }), { status: 200 })],
  ];
  for (const [name, cue] of failures) {
    const { db } = freshStore();
    seedTurns(db);
    const { fetchImpl, calls } = routeFetch(cue);
    const d = new BatchDriver(db, { route: route(), retrieveConfig: {}, minTurns: 1, fetchImpl, setTimer: () => ({ cancel() {} }), cues: true });
    await d.runNow(true);
    const compileState = JSON.parse(getFlag(db, 'service_compile_state')!);
    assert.notEqual(compileState.state, 'failed', name);
    assert.notEqual(compileState.state, 'retrying', name);
    assert.equal((db.prepare("SELECT count(*) n FROM items WHERE status = 'confirmed'").get() as { n: number }).n, 2, `${name}: items kept`);
    assert.equal(JSON.parse(getFlag(db, CUE_STATE_FLAG)!).state, 'failed', name);
    assert.equal(calls.cue, name === 'json' ? 2 : 1, `${name}: only an unparseable reply is retried in the pass`);
    assert.equal((db.prepare("SELECT count(*) n FROM item_cues WHERE status = 'failed' AND attempts = 1").get() as { n: number }).n, 2);
  }
});

test('existing store: nothing to compile → an idle pass of 40 items, re-armed after the route delay until none is due', async () => {
  const { db } = freshStore();
  for (let i = 0; i < 100; i++) item(db, `旧记忆第${i}条：周末去公园散步`);
  // A store whose records are all compiled already (it predates cues).
  setFlag(db, 'compiled_through_rowid', String((db.prepare('SELECT max(rowid) n FROM records').get() as { n: number }).n));
  const { fetchImpl, calls } = routeFetch((user) => ok({ items: [...user.matchAll(/^(\d+)\. /gm)].map((m) => ({ n: Number(m[1]), cues: ['出门走走', '去公园'] })) }));
  const armed: number[] = [];
  let fire: (() => void) | null = null;
  const d = new BatchDriver(db, {
    route: route({ delay_seconds: 7 }), retrieveConfig: {}, minTurns: 1, fetchImpl, cues: true,
    setTimer: (fn, ms) => { armed.push(ms); fire = fn; return { cancel() {} }; },
  });
  await d.runNow(false);
  assert.equal(calls.compile, 0, 'no records to compile');
  assert.equal(calls.cue, 1);
  assert.deepEqual(armed, [7000], 're-armed after the route delay');
  for (let k = 0; k < 5 && fire; k++) {
    const f: () => void = fire;
    fire = null;
    f();
    while (d.running) await d.running;
  }
  assert.equal(calls.cue, Math.ceil(100 / CUE_BATCH_ITEMS));
  assert.equal(dueCueItems(db, CLOUD, NOW).length, 0);
  assert.equal(armed.length, 2, 're-armed after passes 1 and 2 (items left), not after pass 3');
});

// ---------------- staleness ----------------

test('staleness: forget, tombstone and discard delete cues and cue vectors in the same transaction; edit and supersede are never used', async () => {
  const { db } = freshStore();
  const a = item(db, '每周二晚上去攀岩');
  const b = item(db, '周末去公园跑步');
  const c = item(db, '候选：喜欢喝绿茶', { status: 'candidate' });
  const embedder: VectorEmbedder = async (inputs) => inputs.map((t) => { const v = new Array(16).fill(0.01); v[t.length % 15] = 1; return v; });
  const ch = new VectorChannel(db, resolveEmbedding({ endpoint: 'http://127.0.0.1:9/v1/embeddings', dim: 16 }), { embedder });
  await runCuePass(db, CLOUD, cueModel().call, { now: () => NOW });
  // A candidate is not current, so not cue-eligible; give it a row by hand to check discard deletes it.
  db.prepare("INSERT INTO item_cues (item_id, row_key, status, attempts, cues, prompt_hash, updated_ts) VALUES (?, 'x', 'ok', 0, '[\"c\"]', 'h', 0)").run(c.item_id);
  await ch.backfill({ now: () => NOW });
  const cueVec = () => (db.prepare(`SELECT item_id FROM cue_vec_${ch.cfg.key}`).all() as { item_id: string }[]).map((r) => r.item_id);
  const cueRowIds = () => (db.prepare('SELECT item_id FROM item_cues').all() as { item_id: string }[]).map((r) => r.item_id).sort();
  assert.deepEqual(new Set(cueVec()), new Set([a.item_id, b.item_id]));
  assert.deepEqual(ch.cueCoverage(NOW), { embedded: 4, eligible: 4 });

  executeForget(db, { type: 'item', itemId: a.item_id });
  assert.ok(!cueRowIds().includes(a.item_id));
  assert.ok(!cueVec().includes(a.item_id));
  discardCandidate(db, c.item_id);
  assert.ok(!cueRowIds().includes(c.item_id));

  // Edit: the stored cues no longer match the row key, so recall and the channel ignore them; the item is due again.
  const cur = getItem(db, b.item_id)!;
  updateItem(db, cur.item_id, cur.version, { gist: '周末去河边跑步' }, 'user');
  assert.equal(liveCues(db, [getItem(db, b.item_id)!], rowKey).size, 0);
  assert.deepEqual(ch.cueCoverage(NOW), { embedded: 0, eligible: 0 });
  assert.deepEqual(dueCueItems(db, CLOUD, NOW).map((i) => i.item_id), [b.item_id]);
  // Supersede (no longer current): the next pass prunes its cue row.
  await runCuePass(db, CLOUD, cueModel().call, { now: () => NOW });
  const now2 = getItem(db, b.item_id)!;
  updateItem(db, now2.item_id, now2.version, { valid_to_ts: NOW - 10 }, 'user');
  const r = await runCuePass(db, CLOUD, cueModel().call, { now: () => NOW });
  assert.equal(r.pruned, 1);
  assert.deepEqual(cueRowIds(), []);
  const bf = await ch.backfill({ now: () => NOW });
  assert.ok(bf.pruned >= 2, 'stale cue vectors pruned');
  assert.deepEqual(cueVec(), []);
});

test('tombstone: a kept item queued for rewrite after a forget loses its cues at once', async () => {
  const { db } = freshStore();
  const s = openSession(db, 'seed', NOW - 100);
  const r1 = appendRecord(db, { session_id: s, role: 'user', source: 'user', content: '我每周二去攀岩', ts: NOW - 100 });
  const r2 = appendRecord(db, { session_id: s, role: 'user', source: 'user', content: '攀岩是在城东的岩馆', ts: NOW - 90 });
  const kept = createItem(db, { partition: 'user', kind: 'fact', gist: '每周二在城东岩馆攀岩', source_type: 'user_stated', status: 'confirmed', importance: 2, visibility: 'open', evidence: [r1.record_id, r2.record_id] });
  await runCuePass(db, CLOUD, cueModel().call, { now: () => NOW });
  assert.equal((db.prepare('SELECT count(*) n FROM item_cues WHERE item_id = ?').get(kept.item_id) as { n: number }).n, 1);
  executeForget(db, { type: 'records', recordIds: [r2.record_id] });
  const still = getItem(db, kept.item_id);
  if (still) assert.equal((db.prepare('SELECT count(*) n FROM item_cues WHERE item_id = ?').get(kept.item_id) as { n: number }).n, 0);
});

// ---------------- recall: cue vectors, thresholds, lexical keys, trace ----------------

const DIM = 16;
/** Exact-string vectors: unit axis per key; the query hits axis 0. */
function exactEmbedder(map: Record<string, number[]>): VectorEmbedder {
  return async (inputs) => inputs.map((t) => {
    const v = map[t];
    if (v) return v;
    const d = new Array(DIM).fill(0); d[DIM - 1] = 1; return d;
  });
}
const vec = (cos: number) => { const v = new Array(DIM).fill(0); v[0] = cos; v[1] = Math.sqrt(1 - cos * cos); return v; };
const QUERY = '下周想出去玩，有什么建议？';

async function cueStore(embeddingOver: Record<string, unknown> = {}) {
  const { db } = freshStore();
  const viaCue = item(db, '膝盖受过伤，不能爬太陡的坡'); // its own vector is far; one of its cues is close
  const viaItem = item(db, '喜欢去海边');
  const q = new Array(DIM).fill(0); q[0] = 1;
  const embedder = exactEmbedder({
    [QUERY.normalize('NFKC')]: q,
    '膝盖受过伤，不能爬太陡的坡': vec(0.2),
    '安排周末郊游路线': vec(0.9),
    '喜欢去海边': vec(0.5),
  });
  const cfg = { budgets: { profile_tokens: 0 }, timezone: 'UTC', embedding: { endpoint: 'http://127.0.0.1:9/v1/embeddings', dim: DIM, ...embeddingOver } };
  const svc = new MemoryService(db, cfg, {}, { embedder });
  await runCuePass(db, CLOUD, cueModel((g) => (g.startsWith('膝盖') ? ['安排周末郊游路线'] : null)).call, { now: () => NOW });
  await svc.vectors!.backfill({ now: () => NOW });
  return { db, svc, viaCue, viaItem };
}

function trace(db: Db, injectionId: string | null): Record<string, { channels?: string[] }> {
  const row = db.prepare('SELECT item_ids FROM injections WHERE injection_id = ?').get(injectionId) as { item_ids: string } | undefined;
  return Object.fromEntries((row ? JSON.parse(row.item_ids) as { item_id: string; channels?: string[] }[] : []).map((x) => [x.item_id, x]));
}

test('cue vectors: an item scores by the max over its own vector and its cues; the trace marks semantic:cue; cues are never rendered', async () => {
  const { db, svc, viaCue, viaItem } = await cueStore();
  const out = await svc.vectors!.candidates(QUERY, { now: NOW });
  const byId = new Map(out.candidates.map((c) => [c.item_id, c]));
  assert.equal(byId.get(viaCue.item_id)!.via, 'cue');
  assert.ok(Math.abs(byId.get(viaCue.item_id)!.relevance - 0.9) < 1e-3, 'the best cue, not the item text (0.2)');
  assert.equal(byId.get(viaItem.item_id)!.via, 'item');
  const s = svc.sessionOpen({ agent: 'claude-code', host_session_id: 'cv', now: NOW });
  const r = await svc.turnUserAsync({ session_id: s.session_id, text: QUERY, now: NOW + 1 });
  const t = trace(db, r.injection_id);
  assert.ok(t[viaCue.item_id], 'recalled through its cue');
  assert.ok(t[viaCue.item_id]!.channels!.includes('semantic:cue'));
  assert.ok(!t[viaItem.item_id]!.channels!.includes('semantic:cue'));
  assert.doesNotMatch(r.context, /郊游路线/, 'cue text is never rendered');
  assert.match(r.context, /膝盖/);
  const audit = JSON.parse((db.prepare("SELECT after FROM audit_log WHERE action = 'recall_vector'").get() as { after: string }).after);
  assert.equal(audit.via_cue, 1);
});

test('per-channel thresholds: the cue pair and the item pair gate independently', async () => {
  // Cue threshold above the cue similarity (0.9): the cue match no longer passes; the item vector (0.2) does not either.
  const strictCue = await cueStore({ cue_open_similarity: 0.95 });
  let s = strictCue.svc.sessionOpen({ agent: 'claude-code', host_session_id: 't1', now: NOW });
  let r = await strictCue.svc.turnUserAsync({ session_id: s.session_id, text: QUERY, now: NOW + 1 });
  assert.ok(!trace(strictCue.db, r.injection_id)[strictCue.viaCue.item_id]);
  assert.ok(trace(strictCue.db, r.injection_id)[strictCue.viaItem.item_id], 'the item channel (0.5 ≥ 0.375) is unaffected');
  // Item threshold above 0.5: the item-only match goes; the cue match (0.9 ≥ 0.45) stays.
  const strictItem = await cueStore({ open_similarity: 0.6 });
  s = strictItem.svc.sessionOpen({ agent: 'claude-code', host_session_id: 't2', now: NOW });
  r = await strictItem.svc.turnUserAsync({ session_id: s.session_id, text: QUERY, now: NOW + 1 });
  assert.ok(trace(strictItem.db, r.injection_id)[strictItem.viaCue.item_id]);
  assert.ok(!trace(strictItem.db, r.injection_id)[strictItem.viaItem.item_id]);
  // Defaults: cue pair 0.45 / 0.44 (the lab's cue operating point; private minus 0.01).
  const def = resolveEmbedding({ endpoint: 'http://127.0.0.1:9/v1/embeddings' });
  assert.deepEqual([def.cue_open_similarity, def.cue_private_similarity], [0.45, 0.44]);
});

test('lexical cues: cue text joins the index as a non-rendered key; the trace marks cue; privacy rule unchanged for private items', async () => {
  const { db } = freshStore();
  const open = item(db, '膝盖受过伤');
  const priv = item(db, '在吃降压药', { visibility: 'private' });
  await runCuePass(db, LOCAL, cueModel((g) => (g.startsWith('膝盖') ? ['爬山徒步'] : ['体检复查'])).call, { now: () => NOW });
  const seen: { item_id: string; channel?: string }[] = [];
  const query = '这周末去爬山徒步要注意什么';
  const r = recall(db, { query, trigger: 'user_message', now: NOW, hybrid: {}, observe: (o) => { if (o.stage === 'candidate') seen.push(o); } });
  assert.ok(r.entries.some((e) => e.item.item_id === open.item_id), 'found only through its cue key');
  assert.ok(seen.some((o) => o.item_id === open.item_id && o.channel === 'cue'));
  // Without cue rows the same query finds nothing.
  db.exec('DELETE FROM item_cues');
  assert.ok(!recall(db, { query, trigger: 'user_message', now: NOW, hybrid: {} }).entries.some((e) => e.item.item_id === open.item_id));
  // A private item's cue lexically on topic, but a third-person question: the owner frame still blocks it.
  await runCuePass(db, LOCAL, cueModel((g) => (g.startsWith('膝盖') ? ['爬山徒步'] : ['体检复查'])).call, { now: () => NOW });
  const third = recall(db, { query: '我同事问他体检复查要准备什么', trigger: 'user_message', now: NOW, hybrid: {}, experience: { authorized: true, modelLocation: 'local' } });
  assert.ok(!third.entries.some((e) => e.item.item_id === priv.item_id));
});

test('turn.tool stays open-only with cue keys: a private item whose cue matches the tool input is never shown', async () => {
  const { db } = freshStore();
  const openDirective = item(db, '提交代码前先跑测试', { kind: 'directive' }); // importance 2: not a standing directive
  const privDirective = item(db, '不要把病历放进仓库', { kind: 'directive', visibility: 'private' });
  await runCuePass(db, LOCAL, cueModel((g) => (g.startsWith('提交') ? ['git commit 推送'] : ['git commit 推送 病历'])).call, { now: () => NOW });
  const svc = new MemoryService(db, { budgets: { profile_tokens: 0 }, timezone: 'UTC', default_agent: { model_location: 'local' } });
  const s = svc.sessionOpen({ agent: 'claude-code', host_session_id: 'tool', now: NOW });
  await svc.turnUserAsync({ session_id: s.session_id, text: '帮我整理一下代码', now: NOW + 1 });
  const r = svc.turnTool({ session_id: s.session_id, tool_name: 'Bash', tool_input: { command: 'git commit 推送' }, now: NOW + 2 });
  const ids = Object.keys(trace(db, r.injection_id));
  assert.ok(ids.includes(openDirective.item_id), 'the open directive is found through its cue key');
  assert.ok(!ids.includes(privDirective.item_id), 'the private one is not, cue or no cue');
  assert.doesNotMatch(r.context, /git commit 推送/);
});

test('Hermes unchanged: recall over a store without cue rows is identical with the cue code present', () => {
  const { db } = freshStore();
  item(db, '每周二晚上去攀岩');
  item(db, '回复用简体中文', { kind: 'directive', importance: 3 });
  const run = () => JSON.stringify(recall(db, { query: '周二晚上攀岩去哪', trigger: 'user_message', now: NOW, hybrid: {} }).entries.map((e) => [e.item.item_id, e.score]));
  const before = run();
  assert.equal((db.prepare('SELECT count(*) n FROM item_cues').get() as { n: number }).n, 0);
  assert.equal(run(), before);
});

test('AG-1c driver: with compile.agenda one agenda call follows the batch on the cue route; the experience request is unchanged; a failure never touches the compile', async () => {
  for (const mode of ['off', 'ok', 'http'] as const) {
    const { db } = freshStore();
    seedTurns(db);
    const calls = { compile: 0, cue: 0, agenda: 0 };
    const systems: string[] = [];
    const fetchImpl = (async (_u: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init!.body));
      const system = String(body.messages[0].content);
      const user = String(body.messages[1].content);
      if (system.startsWith('Below is a numbered list')) { calls.cue++; return ok({ items: [] }); }
      if (system.startsWith('Keep a timeline')) {
        calls.agenda++;
        if (mode === 'http') return new Response('err', { status: 503 });
        const rec = (JSON.parse(user) as { records: { record_id: string; source: string }[] }).records.find((r) => r.source === 'user')!;
        return ok({ agenda: [{ id: 'a1', op: 'add', kind: 'plan', gist: '周二晚上去攀岩', occurs_from: '2026-09-22', occurs_precision: 'day', evidence: [{ record_id: rec.record_id, quote: '我每周二晚上去攀岩' }] }] });
      }
      calls.compile++;
      systems.push(system);
      return ok(compileReply(user));
    }) as typeof fetch;
    const d = new BatchDriver(db, { route: route(), retrieveConfig: {}, minTurns: 1, fetchImpl, setTimer: () => ({ cancel() {} }), ...(mode !== 'off' && { agenda: true }) });
    await d.runNow(true);
    assert.equal(calls.compile, 1, mode);
    assert.ok(!systems[0]!.includes('agenda'), 'the experience prompt is the same with the flag on');
    assert.equal(calls.agenda, mode === 'off' ? 0 : 1, mode);
    assert.equal((db.prepare("SELECT count(*) n FROM items WHERE tier = 'memory' AND status = 'confirmed'").get() as { n: number }).n, 2, `${mode}: memory kept`);
    assert.equal((db.prepare("SELECT count(*) n FROM items WHERE tier = 'agenda'").get() as { n: number }).n, mode === 'ok' ? 1 : 0, mode);
    assert.notEqual(JSON.parse(getFlag(db, 'service_compile_state')!).state, 'failed', mode);
    if (mode === 'http') assert.equal(JSON.parse(getFlag(db, 'agenda_pass_state')!).state, 'failed');
  }
});

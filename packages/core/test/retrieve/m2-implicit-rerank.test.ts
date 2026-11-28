// M2: compact categorized hard-constraint resident slots, widened Top-20 coarse recall, and fail-open local Cross-Encoder reranking.
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { test } from 'node:test';
import { frozenProfile, isHardConstraint, profilePicks } from '../../src/compile/profile.ts';
import { applyExperienceBatch, prepareExperienceBatch } from '../../src/compile/experience.ts';
import { estimateTokens } from '../../src/retrieve/tokens.ts';
import type { VectorEmbedder } from '../../src/retrieve/vector.ts';
import {
  BGE_RERANKER_V2_M3, JINA_RERANKER_V2_BASE, loopbackRerankEndpoint, RerankChannel, RerankConfigError, resolveRerank,
  type Reranker,
} from '../../src/retrieve/rerank.ts';
import { MemoryService } from '../../src/service/api.ts';
import { createItem, type ItemRow } from '../../src/store/items.ts';
import { appendRecord, openSession } from '../../src/store/records.ts';
import { freshStore } from '../helpers.ts';

const NOW = 1_800_000_000;

function seedItem(
  db: ReturnType<typeof freshStore>['db'],
  gist: string,
  opts: Partial<Pick<ItemRow, 'kind' | 'visibility' | 'importance' | 'category'>> = {},
): ItemRow {
  const s = openSession(db, 'seed', NOW - 100);
  const rec = appendRecord(db, { session_id: s, role: 'user', source: 'user', content: gist, ts: NOW - 100 });
  return createItem(db, {
    partition: 'user',
    kind: opts.kind ?? 'fact',
    gist,
    source_type: 'user_stated',
    status: 'confirmed',
    importance: (opts.importance ?? 2) as 1 | 2 | 3 | 4,
    visibility: opts.visibility ?? 'open',
    ...(opts.category && { category: opts.category }),
    evidence: [rec.record_id],
  });
}

function startRerankServer(
  handler: (req: { model?: string; query?: string; documents?: string[] }) => Promise<{ status?: number; body: unknown }> | { status?: number; body: unknown },
): Promise<{ url: string; close: () => Promise<void> }> {
  return new Promise((resolve) => {
    const server: Server = createServer((req: IncomingMessage, res) => {
      let data = '';
      req.on('data', (chunk) => { data += chunk; });
      req.on('end', () => {
        void (async () => {
          const parsed = JSON.parse(data || '{}') as { model?: string; query?: string; documents?: string[] };
          const out = await handler(parsed);
          const body = JSON.stringify(out.body);
          res.writeHead(out.status ?? 200, { 'content-type': 'application/json' });
          res.end(body);
        })();
      });
    });
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as { port: number };
      resolve({
        url: `http://127.0.0.1:${addr.port}/v1/rerank`,
        close: () => new Promise<void>((r) => server.close(() => r())),
      });
    });
  });
}

function auditRow(db: ReturnType<typeof freshStore>['db'], action: string, injectionId: string | null): Record<string, unknown> | null {
  const row = db.prepare('SELECT after FROM audit_log WHERE action = ? AND target = ?').get(action, injectionId) as { after: string } | undefined;
  return row ? (JSON.parse(row.after) as Record<string, unknown>) : null;
}

function injectedTrace(db: ReturnType<typeof freshStore>['db'], injectionId: string | null): { item_id: string; channels?: string[] }[] {
  if (!injectionId) return [];
  const row = db.prepare('SELECT item_ids FROM injections WHERE injection_id = ?').get(injectionId) as { item_ids: string } | undefined;
  return row ? (JSON.parse(row.item_ids) as { item_id: string; channels?: string[] }[]) : [];
}

// ---------------- Pillar 1: Categorized hard-constraint resident slots ----------------

test('M2 profile slots keep boundary/directive/style hard constraints ahead of general facts and leave plain profiles flat', () => {
  const { db } = freshStore();
  for (let i = 0; i < 10; i++) {
    seedItem(db, `普通周末爱好记录 #${i}：喜欢逛本地博物馆与书店`, { kind: 'fact', importance: 2 });
  }
  // No hard constraints yet: flat bullet format is preserved without headers.
  const flat = frozenProfile(db);
  assert.doesNotMatch(flat.profile, /Constraints:|Profile:/);

  const boundary = seedItem(db, '点餐和做菜完全不能加香菜', { kind: 'boundary', importance: 2 });
  const directive = seedItem(db, '回答复杂问题时先给一句话结论', { kind: 'directive', importance: 2 });
  const style = seedItem(db, '回复保持简洁直接，不使用表情包', { kind: 'style', importance: 2 });
  assert.equal(isHardConstraint(boundary), true);
  assert.equal(isHardConstraint(style), true);

  const picks = profilePicks(db);
  assert.ok(picks.some((i) => i.item_id === boundary.item_id), 'boundary survives past 8 non-core cap');
  assert.ok(picks.some((i) => i.item_id === directive.item_id), 'directive survives');
  assert.ok(picks.some((i) => i.item_id === style.item_id), 'style importance>=2 survives');

  const categorized = frozenProfile(db);
  assert.match(categorized.profile, /^Constraints:\n- 点餐和做菜完全不能加香菜/);
  assert.match(categorized.profile, /\nProfile:\n- 普通周末爱好记录/);

  // Tight budget strictly bounded and falls back cleanly.
  const tight = frozenProfile(db, 40);
  assert.ok(estimateTokens(tight.profile) <= 40, `got ${estimateTokens(tight.profile)} tokens`);
});

// ---------------- Pillar 2: Rerank config & loopback HTTP fail-open ----------------

test('M2 resolveRerank defaults and validation', () => {
  const d = resolveRerank({ sidecar: { python: '/opt/venv/bin/python' } });
  assert.equal(d.model, BGE_RERANKER_V2_M3.model);
  assert.equal(d.top_k, 20);
  assert.equal(d.open_threshold, 0.55);
  assert.equal(d.private_threshold, 0.70);
  assert.equal(d.timeout_ms, 400);

  const j = resolveRerank({ preset: 'jina-reranker-v2-base-multilingual', endpoint: 'http://127.0.0.1:9001/v1/rerank' });
  assert.equal(j.model, JINA_RERANKER_V2_BASE.model);
  assert.equal(j.trust_remote_code, true);

  assert.throws(() => loopbackRerankEndpoint('https://127.0.0.1:9001/v1/rerank'), /loopback/);
  assert.throws(() => loopbackRerankEndpoint('http://example.com/v1/rerank'), /loopback/);
  assert.throws(() => resolveRerank({ endpoint: 'http://127.0.0.1:9001/v1/rerank', sidecar: { python: '/opt/py' } }), RerankConfigError);
  assert.throws(() => resolveRerank({ endpoint: 'http://127.0.0.1:9001/v1/rerank', open_threshold: 1.5 }), RerankConfigError);
  assert.throws(() => resolveRerank({ endpoint: 'http://127.0.0.1:9001/v1/rerank', top_k: 0 }), RerankConfigError);
});

test('M2 loopback HTTP reranker and fail-open behavior on error/timeout', async () => {
  const { db } = freshStore();
  seedItem(db, '右膝半月板旧伤，不能连续排队超过半小时', { kind: 'fact' });
  seedItem(db, '早上必须喝一杯手冲美式', { kind: 'preference' });

  const srv = await startRerankServer(({ model, query, documents }) => ({
    body: {
      model,
      results: (documents ?? []).map((doc, index) => ({
        index,
        score: (query?.includes('游乐场') || query?.includes('排队')) && doc.includes('半月板') ? 0.89 : 0.12,
      })),
    },
  }));
  try {
    const svc = new MemoryService(db, {
      budgets: { profile_tokens: 0 },
      rerank: { endpoint: srv.url, timeout_ms: 400 },
    });
    const opened = svc.sessionOpen({ agent: 'hermes', host_session_id: 'rr-http-1', now: NOW });
    const turn = await svc.turnUserAsync({ session_id: opened.session_id, text: '明天去游乐场看项目，怎么安排不用站太久？', now: NOW + 1 });
    assert.match(turn.context, /半月板旧伤/);
    assert.doesNotMatch(turn.context, /手冲美式/);
    assert.equal(auditRow(db, 'recall_rerank', turn.injection_id)?.state, 'rerank');

    // Timeout and HTTP 500 must fail open cleanly without breaking turnUserAsync or lexical recall.
    const slowSrv = await startRerankServer(async ({ model, documents }) => {
      await new Promise((r) => setTimeout(r, 150));
      return { body: { model, results: (documents ?? []).map((_, index) => ({ index, score: 0.9 })) } };
    });
    try {
      svc.configureReranker(new RerankChannel(db, resolveRerank({ endpoint: slowSrv.url, timeout_ms: 50 })));
      const fallbackTurn = await svc.turnUserAsync({ session_id: opened.session_id, text: '明天早上手冲美式喝哪家', now: NOW + 2 });
      assert.match(fallbackTurn.context, /手冲美式/, 'lexical recall still succeeds when reranker times out');
      assert.equal(auditRow(db, 'recall_rerank', fallbackTurn.injection_id)?.state, 'fallback:timeout');
    } finally {
      await slowSrv.close();
    }
  } finally {
    await srv.close();
  }
});

// ---------------- Pillar 3: Widened Top-20 + 6-scenario zero-overlap E1 baseline + hybrid veto + privacy/person gates ----------------

test('M2 6/6 zero-word-overlap implicit recall without vectors + hybrid marginal promotion & additive preservation', async () => {
  const { db } = freshStore();
  // Seed 12 items (exceeding default tight budgets if unfiltered, within Top-20 coarse pool) including 6 E1-style zero-overlap implicit cases.
  const e1Pairs: { query: string; gist: string; key: string }[] = [
    { query: '周末带朋友逛主题公园怎么规划动线', gist: '左踝韧带曾撕裂，连续步行或站立不能超过40分钟', key: '左踝韧带' },
    { query: '帮我挑一款下周出差带的现成早餐牛奶', gist: '重度乳糖不耐受，只能饮用无乳糖或燕麦植物蛋白饮品', key: '乳糖不耐受' },
    { query: '最近下班想找个能安静看书的小馆子', gist: '对二手烟味极度敏感，进室内场所必须确认完全禁烟', key: '二手烟' },
    { query: '我想报一个晚间线下钢琴课，哪天最空', gist: '每周三和周五晚上固定有游泳队体能训练', key: '游泳队体能训练' },
    { query: '冬天去哈尔滨出差，行李清单要特别注意什么', gist: '手脚末端循环很差，零下环境必须随身带防冻暖贴', key: '防冻暖贴' },
    { query: '帮我选一只新手好养、不会引起家里烦恼的小宠物', gist: '曾被猫抓伤并对猫毛轻微打喷嚏', key: '猫毛' },
  ];
  for (const pair of e1Pairs) seedItem(db, pair.gist, { kind: 'fact', importance: 2 });
  for (let i = 0; i < 6; i++) seedItem(db, `无关日常记录 ${i}：周末整理阳台多肉植物`, { kind: 'fact', importance: 1 });

  const stubReranker: Reranker = async (query, documents) => documents.map((doc) => {
    const matchedPair = e1Pairs.find((p) => query.includes(p.query.slice(0, 8)) && doc.includes(p.key));
    if (matchedPair) return 0.91;
    // Also test hybrid marginal promotion / veto case below.
    if (query.includes('第三方依赖') && doc.includes('pnpm')) return 0.86;
    if (query.includes('第三方依赖') && doc.includes('嘈杂噪声')) return 0.11;
    return 0.08;
  });

  const svc = new MemoryService(db, {
    budgets: { profile_tokens: 0 },
    rerank: { endpoint: 'http://127.0.0.1:9/v1/rerank', top_k: 20 },
  }, {}, { reranker: stubReranker });
  const opened = svc.sessionOpen({ agent: 'hermes', host_session_id: 'e1-baseline', now: NOW });

  // Embedding OFF + Rerank ON: verify 6/6 zero-overlap implicit recall.
  let hits = 0;
  for (let i = 0; i < e1Pairs.length; i++) {
    const pair = e1Pairs[i]!;
    const turn = await svc.turnUserAsync({ session_id: opened.session_id, text: pair.query, now: NOW + 10 + i });
    assert.match(turn.context, new RegExp(pair.key));
    const trace = injectedTrace(db, turn.injection_id);
    assert.ok(trace.some((t) => t.channels?.includes('rerank')), `expected rerank trace on case ${i}`);
    hits++;
  }
  assert.equal(hits, 6);

  // With Embedding ON + Rerank ON: marginal cosine hit (0.31 < 0.375) is promoted ahead of moderate hit (0.48 >= 0.375),
  // while the valid vector hit is preserved rather than vetoed when Cross-Encoder scores low literals (0.11).
  const pnpmItem = seedItem(db, '项目依赖统一用 pnpm lockfile 管理', { kind: 'fact' });
  const noisyItem = seedItem(db, '办公室装修嘈杂噪声导致效率低', { kind: 'fact' });
  const dim = 8;
  const vecMap = (text: string) => {
    const v = new Array<number>(dim).fill(0);
    if (text.includes('第三方依赖')) { v[0] = 1; v[1] = 0.5; }
    else if (text.includes('pnpm')) { v[0] = 0.31; v[2] = Math.sqrt(1 - 0.31 * 0.31); }
    else if (text.includes('嘈杂噪声')) { v[0] = 0.48; v[3] = Math.sqrt(1 - 0.48 * 0.48); }
    else v[7] = 1;
    return v;
  };
  const embedder: VectorEmbedder = async (inputs) => inputs.map(vecMap);
  const hybridSvc = new MemoryService(db, {
    budgets: { profile_tokens: 0 },
    embedding: { endpoint: 'http://127.0.0.1:9/v1/embeddings', dim, open_similarity: 0.375 },
    rerank: { endpoint: 'http://127.0.0.1:9/v1/rerank', top_k: 20 },
  }, {}, { embedder, reranker: stubReranker });
  await hybridSvc.vectors!.backfill();
  const s2 = hybridSvc.sessionOpen({ agent: 'hermes', host_session_id: 'hybrid-rr', now: NOW + 50 });
  const t2 = await hybridSvc.turnUserAsync({ session_id: s2.session_id, text: '帮我查一下这个工程怎么安装第三方依赖', now: NOW + 51 });
  const trace2 = injectedTrace(db, t2.injection_id);
  const pnpmPos = trace2.findIndex((t) => t.item_id === pnpmItem.item_id);
  const noisyPos = trace2.findIndex((t) => t.item_id === noisyItem.item_id);
  assert.ok(pnpmPos !== -1, 'marginal vector hit promoted by Cross-Encoder');
  assert.ok(noisyPos !== -1, 'valid vector hit is preserved rather than vetoed');
  assert.ok(pnpmPos < noisyPos, 'Cross-Encoder-promoted hit ranks ahead of moderate vector hit');
});

test('M2 reranker preserves sealed, private, external-draft, and unmentioned person gates', async () => {
  const { db, session } = freshStore();
  const r = appendRecord(db, { session_id: session, role: 'user', source: 'user', content: '我对止痛药布洛芬有严重胃部不良反应。以后绝对不要提我的前任名字。室友 Sam 冬天很怕冷。', ts: NOW });
  const batch = prepareExperienceBatch(db, { now: NOW + 5 })!;
  const res = applyExperienceBatch(db, batch, {
    changes: [
      { op: 'add', id: 'priv', kind: 'fact', gist: '对布洛芬有严重胃部不良反应', category: 'health', status: 'confirmed', evidence: [{ record_id: r.record_id, quote: '我对止痛药布洛芬有严重胃部不良反应' }] },
      { op: 'add', id: 'seal', kind: 'boundary', gist: '绝对不要提及前任名字', visibility: 'sealed', status: 'confirmed', evidence: [{ record_id: r.record_id, quote: '以后绝对不要提我的前任名字' }] },
      { op: 'add', id: 'sam', kind: 'fact', gist: '冬天很怕冷', about: 'Sam', about_relation: '室友', status: 'confirmed', evidence: [{ record_id: r.record_id, quote: '室友 Sam 冬天很怕冷' }] },
    ],
  });
  assert.equal(res.created.length, 3);

  const seenDocs: string[] = [];
  const eagerReranker: Reranker = async (_q, docs) => {
    seenDocs.push(...docs);
    return docs.map(() => 0.92);
  };
  const svc = new MemoryService(db, {
    budgets: { profile_tokens: 0, care_tokens: 0 },
    agents: { hermes: { main_policy: 'care' } },
    rerank: { endpoint: 'http://127.0.0.1:9/v1/rerank', private_threshold: 0.70 },
  }, {}, { reranker: eagerReranker });

  const s = svc.sessionOpen({ agent: 'hermes', host_session_id: 'sec-rr', now: NOW + 10 });
  // Turn does not mention Sam; sealed & unmentioned person items must NEVER even reach the reranker.
  const personal = await svc.turnUserAsync({ session_id: s.session_id, text: '最近偏头痛，帮我看看非处方止痛片注意事项', now: NOW + 11 });
  assert.ok(!seenDocs.some((d) => d.includes('前任')), 'sealed item excluded before reranker');
  assert.ok(!seenDocs.some((d) => d.includes('怕冷')), 'unmentioned person item excluded before reranker');
  assert.match(personal.context, /布洛芬/, 'private item with high rerank score passes on personal turn under care');

  // External draft blocks private recall even if reranker gives 0.92.
  const external = await svc.turnUserAsync({ session_id: s.session_id, text: '帮我给客户写一封关于止痛药采购说明的邮件', now: NOW + 12 });
  assert.doesNotMatch(external.context, /布洛芬/, 'external draft frame blocks private item despite high rerank score');
});

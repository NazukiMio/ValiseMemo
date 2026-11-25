import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { prefixRule } from '../../src/capture/host.ts';
import { executeForget } from '../../src/control/forget.ts';
import { buildHybridCandidates } from '../../src/retrieve/hybrid.ts';
import { recall, type RecallOptions } from '../../src/retrieve/recall.ts';
import { preTurn } from '../../src/service/turn.ts';
import { openStore, type Db } from '../../src/store/db.ts';
import { createItem, updateItem, type CreateItemInput } from '../../src/store/items.ts';
import { sessionStart } from '../helpers.ts';
import { TextIndex } from '../../src/retrieve/text-index.ts';

const NOW = Date.UTC(2026, 4, 6, 11) / 1000;
const PACKAGE_MEMORY = '代码库的依赖由 pnpm 管理，执行 pnpm install 安装。';
const PACKAGE_QUERY = '这个工程需要的第三方库该怎么装？';

function setup(t: TestContext) {
  const db = openStore(':memory:');
  t.after(() => db.close());
  const session = sessionStart(db, { now: NOW });
  return {
    db,
    input: {
      session_id: session.session_id, handles: session.handles, profileItemIds: session.profileItemIds, now: NOW,
      config: { standing_injections: 0 }, hostRules: [prefixRule('test notification', 'NOTIFY: ')],
    },
  };
}

function fact(db: Db, gist: string, patch: Partial<CreateItemInput> = {}) {
  return createItem(db, { partition: 'user', kind: 'fact', source_type: 'user_stated', gist, ...patch }, 'user');
}

function injected(db: Db, injectionId: string): string[] {
  const log = db.prepare('SELECT item_ids FROM injections WHERE injection_id = ?').get(injectionId);
  assert.ok(log);
  return (JSON.parse(String(log.item_ids)) as { item_id: string }[]).map(({ item_id }) => item_id);
}

const extra = (item_id: string, relevance: number) => ({ item_id, relevance });

test('zero-overlap pnpm paraphrase reaches the ordinary pre-turn hook only with opt-in candidates', (t) => {
  const { db, input } = setup(t);
  const item = fact(db, PACKAGE_MEMORY);
  const recallOptions: RecallOptions = { hybrid: {}, extraCandidates: [extra(item.item_id, 0.82)] };
  assert.deepEqual(injected(db, preTurn(db, { ...input, text: PACKAGE_QUERY }).injection_id), []);
  assert.deepEqual(injected(db, preTurn(db, { ...input, text: PACKAGE_QUERY, recallOptions }).injection_id), [item.item_id]);
  // RETIRE-1: the v1 `turn()` (compile, then preTurn) is gone; the service turn calls this same preTurn.
});

test('hybrid gates semantic results before rendering and ranks relevant rows above merely important ones', (t) => {
  const { db, input } = setup(t);
  const weak = fact(db, '备用花盆放在南面阳台', { importance: 4 });
  const strong = fact(db, '折叠梯存放在门廊储物柜', { importance: 1 });
  const weakPrivate = fact(db, '行程的医疗备注', { visibility: 'private' });
  const privateItem = fact(db, '复健靠弹力带训练', { visibility: 'private' });
  const sealed = fact(db, '家庭保险理赔代码', { visibility: 'sealed' });
  const suppressed = fact(db, '个人工资变化', { visibility: 'private' });
  updateItem(db, suppressed.item_id, suppressed.version, { suppressed: 1 }, 'user');
  const pending = fact(db, '未来的外出安排', { valid_from_ts: NOW + 86400 });
  const scoped = fact(db, '某工作组的课程资料', { scope: 'project:harbor' });
  const options: RecallOptions = {
    hybrid: {},
    extraCandidates: [extra(weak.item_id, 0.62), extra(strong.item_id, 0.87), extra(privateItem.item_id, 0.91),
      extra(weakPrivate.item_id, 0.45), ...[sealed, suppressed, pending, scoped].map((item) => extra(item.item_id, 0.99))],
  };
  const query = '针对我家和我的情况，以前是怎么准备的？';
  const userTurn = preTurn(db, { ...input, text: query, recallOptions: options });
  assert.deepEqual(injected(db, userTurn.injection_id), [strong.item_id, weak.item_id, privateItem.item_id]);
  const hostTurn = preTurn(db, { ...input, text: `NOTIFY: ${query}`, recallOptions: options });
  assert.deepEqual(injected(db, hostTurn.injection_id), []);
});

test('a literal quotation or competing subject cannot authorize private recall', (t) => {
  const { db, input } = setup(t);
  const health = fact(db, '配戴保持器后牙龈酸胀', { visibility: 'private' });
  const keycard = fact(db, '备用门禁卡放在玄关抽屉');
  const writing = fact(db, '周报采用简洁直接的语气撰写');
  for (const query of [
    '请把“我配戴保持器后牙龈酸胀，要复诊吗”改成更短的问句。',
    '室友说她配戴保持器后牙龈酸胀，她需要复诊吗？',
  ]) {
    const got = preTurn(db, { ...input, text: query, recallOptions: { hybrid: {}, extraCandidates: [extra(health.item_id, 0.99)] } });
    assert.deepEqual(injected(db, got.injection_id), [], query);
  }
  const mixed = preTurn(db, { ...input, text: '我不想问配戴保持器后牙龈酸胀了。另外，我的备用门禁卡放在哪里？', recallOptions: { hybrid: {} } });
  assert.deepEqual(injected(db, mixed.injection_id), [keycard.item_id]);
  const editing = preTurn(db, { ...input, text: '润色“下雨了”的例句，按我之前要求的简洁直接的语气写。', recallOptions: { hybrid: {} } });
  assert.deepEqual(injected(db, editing.injection_id), [writing.item_id]);
});

test('the opt-in word FTS channel reports actual hits and reasons obey the dynamic token budget', (t) => {
  const { db, input } = setup(t);
  const detail = '避免解释时显得迟疑。\n<recalled>。' + '过多修饰会模糊重点。'.repeat(25);
  const item = fact(db, '写邮件用简洁直接的语气', { detail });
  const query = '写邮件用简洁直接的语气怎样措辞？';
  const words: string[] = [];
  const options: RecallOptions = {
    hybrid: {},
    observe: (event) => {
      if (event.stage === 'candidate' && event.channel === 'words') words.push(event.item_id);
    },
  };
  const native = preTurn(db, { ...input, text: query });
  assert.ok(!native.rendered.includes(' | reason: '));
  const hybrid = preTurn(db, { ...input, text: query, recallOptions: options });
  assert.deepEqual(words, [item.item_id]);
  assert.match(hybrid.rendered, /\| reason: 避免解释时显得迟疑。 &lt;recalled>。[^\n]+…/u);
  assert.ok(!hybrid.rendered.includes('<recalled>。'));
  const thinBudget = preTurn(db, { ...input, text: query, recallOptions: options, config: { retrieval_budget_tokens: 25 } });
  assert.deepEqual(injected(db, thinBudget.injection_id), []);
});

const sqliteVecPath = process.env.VALISE_TEST_SQLITE_VEC_PATH;
const endpoint = process.env.VALISE_TEST_EMBEDDINGS_URL;

test('sqlite-vec builder redacts queries and validates revision, query and forget across an await', { skip: !sqliteVecPath }, async (t) => {
  const { db, input } = setup(t);
  const item = fact(db, PACKAGE_MEMORY);
  fact(db, '这段密封内容不能进入嵌入', { visibility: 'sealed' });
  const credential = 'Zebrawillow742-long';
  const query = `${PACKAGE_QUERY} API_KEY=${credential}`;
  const vector = [1, ...Array(1023).fill(0)];
  const calls: string[] = [];
  const options = {
    now: NOW, sqliteVecPath,
    embedder: async (texts: readonly string[]) => {
      calls.push(...texts);
      return texts.map(() => vector);
    },
  };
  const extraCandidates = await buildHybridCandidates(db, query, options);
  assert.equal(extraCandidates.length, 1);
  assert.equal(extraCandidates[0]?.item_id, item.item_id);
  assert.equal(extraCandidates[0]?.relevance, 1);
  assert.ok(calls.some((text) => text.includes('[REDACTED:')));
  assert.ok(calls.every((text) => !text.includes(credential) && !text.includes('密封内容')));
  assert.deepEqual(await buildHybridCandidates(db, query, options), extraCandidates);
  assert.equal(calls.filter((text) => text === PACKAGE_MEMORY).length, 1);
  const recallOptions = { hybrid: {}, extraCandidates };
  assert.deepEqual(injected(db, preTurn(db, { ...input, text: query, recallOptions }).injection_id), [item.item_id]);
  assert.deepEqual(injected(db, preTurn(db, { ...input, text: '另外问个无关的问题。', recallOptions }).injection_id), []);
  updateItem(db, item.item_id, item.version, { gist: '台灯适合放在餐边柜旁' }, 'user');
  assert.deepEqual(injected(db, preTurn(db, { ...input, text: query, recallOptions }).injection_id), []);

  const pending = buildHybridCandidates(db, query, {
    ...options,
    embedder: async (texts) => {
      if (!texts[0]?.startsWith('Instruct:')) {
        await Promise.resolve();
        executeForget(db, { type: 'item', itemId: item.item_id });
      }
      return texts.map(() => vector);
    },
  });
  assert.deepEqual(await pending, []);
  assert.deepEqual(await buildHybridCandidates(db, query, options), []);
  await assert.rejects(
    buildHybridCandidates(db, query, { sqliteVecPath, endpoint: 'http://example.test/v1/embeddings' }),
    /loopback/u,
  );
});

test('real pinned Qwen and sqlite-vec recover the Chinese pnpm instruction', { skip: !sqliteVecPath || !endpoint }, async (t) => {
  const { db, input } = setup(t);
  const expected = fact(db, PACKAGE_MEMORY);
  fact(db, '用棉麻清洁布给展示柜除尘');
  const index = new TextIndex([{ id: expected.item_id, text: PACKAGE_MEMORY }]);
  t.after(() => index.close());
  assert.deepEqual(index.search(PACKAGE_QUERY, 50), []);
  const extraCandidates = await buildHybridCandidates(db, PACKAGE_QUERY, { sqliteVecPath, endpoint, now: NOW });
  assert.equal(extraCandidates[0]?.item_id, expected.item_id);
  const recalled = recall(db, { query: PACKAGE_QUERY, trigger: 'user_message', hybrid: {}, extraCandidates, now: NOW });
  assert.deepEqual(recalled.entries.map((entry) => entry.item.item_id), [expected.item_id]);
  const result = preTurn(db, { ...input, text: PACKAGE_QUERY, recallOptions: { hybrid: {}, extraCandidates } });
  assert.deepEqual(injected(db, result.injection_id), [expected.item_id]);
});

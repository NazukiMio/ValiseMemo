// M-fix-15: sibling recall (T-smoke-1 run 5, finding 1). One user statement split into several items; when one is
// recalled by the user's own message, the items that share its cited user record come with it. Invented content.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { runCli } from '../../src/control/cli.ts';
import { getInjection } from '../../src/control/inspect.ts';
import { recall } from '../../src/retrieve/recall.ts';
import { preTurn } from '../../src/service/turn.ts';
import { type Db } from '../../src/store/db.ts';
import { forgetRecords } from '../../src/store/forget.ts';
import { createItem } from '../../src/store/items.ts';
import { appendRecord } from '../../src/store/records.ts';
import { freshStore, sessionStart } from '../helpers.ts';

const STATEMENT = '我最近睡得不好，半夜老是醒，醒了就睡不着；不吃药，每天睡前做十分钟4-7-8呼吸练习，有点用';
const SLEEP = '用户最近睡得不好，半夜老是醒，醒了就睡不着';
const NOMED = '用户不想吃药助眠';
const BREATH = '用户每天睡前做十分钟4-7-8呼吸练习，觉得有点用';
const H1 = '我最近睡得不好，你还记得我平时是怎么应对的吗？';
const P1 = '我想点杯咖啡，你觉得点什么好？';
const P2 = '下周轮到谁倒垃圾？今天是 11 月 18 号。';
const P3 = '我这周什么时候去攀岩来着？还有 Mira 现在住哪个城市？';

const say = (db: Db, s: string, content: string, role: 'user' | 'assistant' = 'user') =>
  appendRecord(db, { session_id: s, role, source: role, content });
type Opt = Partial<Parameters<typeof createItem>[1]>;
const mk = (db: Db, gist: string, evidence: string[], o: Opt = {}) =>
  createItem(db, { partition: 'user', kind: 'fact', gist, importance: 3, source_type: 'user_stated', visibility: 'private', evidence, ...o }).item_id;

function run5() {
  const s = freshStore();
  const r = say(s.db, s.session, STATEMENT);
  const sleep = mk(s.db, SLEEP, [r.record_id], { aliases: ['失眠', '睡眠', '睡不着'] });
  const nomed = mk(s.db, NOMED, [r.record_id], { kind: 'preference', aliases: ['不吃药', '药物'] });
  const breath = mk(s.db, BREATH, [r.record_id], { kind: 'procedure', aliases: ['4-7-8', '呼吸', '睡前'] });
  return { ...s, rec: r, sleep, nomed, breath };
}
const turn = (db: Db, text: string, profileItemIds: string[] = []) => {
  const s = sessionStart(db);
  return preTurn(db, { session_id: s.session_id, text, handles: s.handles, config: { timezone: 'UTC' }, profileItemIds });
};
const privateSection = (t: string) => /<memory-private>([\s\S]*?)<\/memory-private>/.exec(t)?.[1] ?? '';
const rec = (db: Db, query: string, config: Record<string, unknown> = {}, exclude: string[] = []) =>
  recall(db, { query, trigger: 'user_message', config: { timezone: 'UTC', ...config }, exclude });
const ids = (r: ReturnType<typeof recall>) => r.entries.map((e) => e.item.item_id);

describe('M-fix-15 run-5 shape', () => {
  test('H1 recalls the sleep item and both siblings, all in <memory-private>, siblings after the direct match', () => {
    const { db, sleep, nomed, breath } = run5();
    const out = turn(db, H1).rendered;
    const priv = privateSection(out);
    assert.ok(priv.includes('半夜老是醒') && priv.includes('不想吃药') && priv.includes('4-7-8'), out);
    assert.ok(priv.indexOf('半夜老是醒') < priv.indexOf('不想吃药') || priv.indexOf('半夜老是醒') < priv.indexOf('4-7-8'));
    const r = rec(db, H1);
    assert.equal(ids(r)[0], sleep);
    assert.deepEqual(new Set(ids(r).slice(1)), new Set([nomed, breath]));
    assert.equal(r.entries[1]!.via, sleep);
    assert.equal(r.entries[0]!.via, undefined);
  });
  test('P1 / P2 / P3 recall nothing of it', () => {
    const { db } = run5();
    for (const q of [P1, P2, P3]) assert.doesNotMatch(turn(db, q).rendered, /4-7-8|不想吃药|半夜|memory-private/, q);
  });
  test('the injection log says which item each sibling came with, and inspect injection prints it', async () => {
    const { db, path, sleep, nomed, breath } = run5();
    const t = turn(db, H1);
    const inj = getInjection(db, t.injection_id!)!;
    const by = new Map(inj.items.map((x) => [x.item_id, x]));
    assert.equal(by.get(sleep)!.via, undefined);
    assert.equal(by.get(nomed)!.via, `sibling of ${sleep}`);
    assert.equal(by.get(breath)!.via, `sibling of ${sleep}`);
    db.close();
    let out = '';
    const code = await runCli(['--db', path, 'inspect', 'injection', t.injection_id!], { out: (x) => void (out += x), err: (x) => void (out += x), confirm: async () => true, env: {} });
    assert.equal(code, 0);
    assert.match(out, new RegExp(`${nomed}  score [\\d.]+  sibling of ${sleep}`));
    assert.doesNotMatch(out, new RegExp(`${sleep}  score [\\d.]+  sibling`));
  });
  test('forgetting the statement removes all three items, 0 bytes on disk', () => {
    const { db, path, rec: r } = run5();
    turn(db, H1);
    forgetRecords(db, [r.record_id]);
    assert.equal((db.prepare('SELECT count(*) n FROM items').get() as { n: number }).n, 0);
    let hits = 0;
    for (const f of [path, `${path}-wal`, `${path}-shm`]) if (existsSync(f)) hits += readFileSync(f).includes(Buffer.from('4-7-8', 'utf8')) ? 1 : 0;
    assert.equal(hits, 0);
  });
});

const OPEN = { sibling_open_roots: true };
const TAG = ['甲', '乙', '丙'];
const PLACES = ['托莱多', '塞维利亚', '格拉纳达', '科尔多瓦', '萨拉曼卡', '毕尔巴鄂', '潘普洛纳', '桑坦德', '奥维耶多', '莱昂', '布尔戈斯', '塞哥维亚', '阿维拉', '卡塞雷斯', '梅里达'];
describe('M-fix-15 caps and budget', () => {
  function many(n: number, roots = 1) {
    const s = freshStore();
    const out: { root: string; sibs: string[] }[] = [];
    for (let k = 0; k < roots; k++) {
      const r = say(s.db, s.session, `声明${TAG[k]}`);
      const root = mk(s.db, `用户的蓝鲸项目${TAG[k]}号进度落后`, [r.record_id], { visibility: 'open' });
      const sibs = Array.from({ length: n }, (_, i) => mk(s.db, `${PLACES[k * 5 + i]}的天气不错`, [r.record_id], { visibility: 'open' }));
      out.push({ root, sibs });
    }
    return { ...s, out };
  }
  test('at most sibling_max_per_item siblings per recalled item (default 3)', () => {
    const { db, out } = many(5);
    const r = rec(db, '蓝鲸项目甲号进度落后', OPEN);
    assert.equal(r.entries.filter((e) => e.via === out[0]!.root).length, 3);
    assert.equal(rec(db, '蓝鲸项目甲号进度落后', { ...OPEN, sibling_max_per_item: 1 }).entries.filter((e) => e.via).length, 1);
    assert.equal(rec(db, '蓝鲸项目甲号进度落后', { ...OPEN, sibling_max_per_item: 0 }).entries.filter((e) => e.via).length, 0);
  });
  test('at most sibling_max_total siblings per turn (default 5)', () => {
    const { db } = many(3, 3);
    const r = rec(db, '用户的蓝鲸项目进度落后', OPEN);
    assert.equal(r.entries.filter((e) => !e.via).length, 3);
    assert.equal(r.entries.filter((e) => e.via).length, 5);
  });
  test('siblings count against the recall budget; a sibling that does not fit is skipped', () => {
    const { db } = many(3);
    const direct = rec(db, '蓝鲸项目甲号进度落后', { ...OPEN, sibling_max_per_item: 0 });
    const r = rec(db, '蓝鲸项目甲号进度落后', { ...OPEN, retrieval_budget_tokens: direct.tokens + 1 });
    assert.equal(r.entries.filter((e) => e.via).length, 0);
    assert.ok(r.tokens <= direct.tokens + 1);
    assert.ok(r.droppedForBudget.length > 0);
  });
  test('bad cap values are config errors', () => {
    const { db } = many(1);
    assert.throws(() => rec(db, 'x', { sibling_max_per_item: -1 }), /sibling_max_per_item/);
    assert.throws(() => rec(db, 'x', { sibling_max_total: 1.5 }), /sibling_max_total/);
    assert.throws(() => rec(db, 'x', { sibling_open_roots: 'yes' }), /sibling_open_roots/);
  });
});

describe('M-fix-15 sibling_open_roots', () => {
  function store() {
    const s = freshStore();
    const r = say(s.db, s.session, '蓝鲸项目进度落后，我周末还要去托莱多');
    const root = mk(s.db, '用户的蓝鲸项目进度落后', [r.record_id], { visibility: 'open' });
    const sib = mk(s.db, '用户周末要去托莱多', [r.record_id], { visibility: 'open' });
    return { ...s, root, sib };
  }
  test('default: an open recalled item brings no siblings', () => {
    const { db, root } = store();
    assert.deepEqual(ids(rec(db, '蓝鲸项目进度落后怎么办')), [root]);
  });
  test('with sibling_open_roots: true it brings its open siblings', () => {
    const { db, root, sib } = store();
    const r = rec(db, '蓝鲸项目进度落后怎么办', OPEN);
    assert.deepEqual(ids(r), [root, sib]);
    assert.equal(r.entries[1]!.via, root);
  });
  test('private roots bring siblings under both settings', () => {
    for (const cfg of [{}, OPEN]) {
      const { db, sleep, nomed, breath } = run5();
      const r = rec(db, H1, cfg);
      assert.equal(ids(r)[0], sleep);
      assert.deepEqual(new Set(ids(r).slice(1)), new Set([nomed, breath]));
    }
  });
});

describe('M-fix-15 who never comes in', () => {
  test('superseded, suppressed, candidate, other-scope, sealed and rewrite-queued siblings stay out', () => {
    const { db, session } = freshStore();
    const r = say(db, session, STATEMENT);
    const root = mk(db, SLEEP, [r.record_id]);
    mk(db, '附带甲', [r.record_id]);
    db.prepare("UPDATE items SET status = 'superseded' WHERE gist = '附带甲'").run();
    mk(db, '附带乙', [r.record_id]);
    db.prepare("UPDATE items SET suppressed = 1 WHERE gist = '附带乙'").run();
    mk(db, '附带丙', [r.record_id], { status: 'candidate' });
    mk(db, '附带丁', [r.record_id], { scope: 'project:x' });
    mk(db, '附带戊', [r.record_id], { visibility: 'sealed' });
    const q = mk(db, '附带己', [r.record_id]);
    db.prepare("INSERT INTO rewrite_queue (item_id, reason, queued_ts) VALUES (?, 'forget', 0)").run(q);
    const got = rec(db, H1);
    assert.deepEqual(ids(got), [root]);
  });
  test('an open recalled item never pulls a private sibling; a private one pulls an open sibling', () => {
    const { db, session } = freshStore();
    const r = say(db, session, '我在蓝鲸公司做后端，最近压力大到失眠');
    const open = mk(db, '用户在蓝鲸公司做后端', [r.record_id], { visibility: 'open' });
    const priv = mk(db, '用户最近压力大到失眠', [r.record_id]);
    assert.deepEqual(ids(rec(db, '蓝鲸公司做后端怎么样')), [open]);
    assert.deepEqual(ids(rec(db, '蓝鲸公司做后端怎么样', OPEN)), [open], 'not even with sibling_open_roots');
    const fromPriv = rec(db, '最近压力大到失眠了');
    assert.deepEqual(ids(fromPriv), [priv, open]);
    const out = turn(db, '最近压力大到失眠了').rendered;
    assert.match(privateSection(out), /失眠/);
    assert.doesNotMatch(privateSection(out), /后端/);
    assert.match(out, /<recalled>[\s\S]*蓝鲸公司做后端[\s\S]*<\/recalled>/);
  });
  test('a sibling in the frozen profile is not rendered again', () => {
    const { db, session } = freshStore();
    const r = say(db, session, '我在蓝鲸公司做后端，最近压力大到失眠');
    const open = mk(db, '用户在蓝鲸公司做后端', [r.record_id], { visibility: 'open' });
    const priv = mk(db, '用户最近压力大到失眠', [r.record_id]);
    assert.deepEqual(ids(rec(db, '最近压力大到失眠了', {}, [open])), [priv]);
  });
  test('a shared assistant record or a context link makes no siblings', () => {
    const { db, session } = freshStore();
    const u = say(db, session, STATEMENT);
    const a = say(db, session, '那就继续做呼吸练习，也可以试试白噪音。', 'assistant');
    const u2 = say(db, session, '白噪音我试过，还行');
    const root = mk(db, SLEEP, [u.record_id, a.record_id]);
    mk(db, '用户试过白噪音，觉得还行', [u2.record_id, a.record_id]);
    const ctx = mk(db, '用户喜欢白噪音', [u2.record_id]);
    db.prepare("INSERT INTO item_evidence (item_id, record_id, relation) VALUES (?, ?, 'context')").run(ctx, u.record_id);
    assert.deepEqual(ids(rec(db, H1)), [root]);
  });
  test('siblings do not pull their own siblings', () => {
    const { db, session } = freshStore();
    const r1 = say(db, session, STATEMENT);
    const r2 = say(db, session, '我练呼吸是跟一个叫老周的教练学的');
    const root = mk(db, SLEEP, [r1.record_id]);
    const breath = mk(db, BREATH, [r1.record_id, r2.record_id]);
    mk(db, '用户的呼吸教练叫老周', [r2.record_id]);
    assert.deepEqual(ids(rec(db, H1)), [root, breath]);
  });
  test('an assistant-triggered recall pulls no private siblings either (private needs the user\'s topic)', () => {
    const { db } = run5();
    const r = recall(db, { query: H1, trigger: 'other', config: { timezone: 'UTC' } });
    assert.equal(r.entries.length, 0);
  });
});

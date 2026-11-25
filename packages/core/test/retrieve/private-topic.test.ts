// M-fix-14: private items are recalled when the topic matches (T-smoke-1 run 4, finding 1).
// 1 a contiguous shared run is a second way through the topic gate; 2 retrieval aliases from extract, indexed for
// all items, never rendered, covered by forget. Probe strings are from the invented smoke script.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { applyExperienceBatch, prepareExperienceBatch } from '../../src/compile/experience.ts';
import { frozenProfile } from '../../src/compile/profile.ts';
import { preTurn } from '../../src/service/turn.ts';
import { openStore, type Db } from '../../src/store/db.ts';
import { forgetRecords } from '../../src/store/forget.ts';
import { createItem, getItem, updateItem } from '../../src/store/items.ts';
import { appendRecord } from '../../src/store/records.ts';
import { MIGRATIONS } from '../../src/store/schema.ts';
import { analyze, topicMatch } from '../../src/retrieve/tokenize.ts';
import { addFrom, batchCompile, fallbackRows, freshStore, sessionStart } from '../helpers.ts';

const GIST = '用户最近睡得不好，半夜老是醒，醒了就睡不着；不吃药，每天睡前做十分钟4-7-8呼吸练习，有点用';
const H1 = '我最近睡得不好，你还记得我平时是怎么应对的吗？';
const H2 = '我又失眠了，之前说过的那个办法是什么来着？';
const P1 = '我想点杯咖啡，你觉得点什么好？';
const P2 = '下周轮到谁倒垃圾？今天是 11 月 18 号。';
const P3 = '我这周什么时候去攀岩来着？还有 Mira 现在住哪个城市？';
const user = (db: Db, s: string, content: string) => appendRecord(db, { session_id: s, role: 'user', source: 'user', content });

function diskHits(path: string, marker: string): number {
  let n = 0;
  for (const f of [path, `${path}-wal`, `${path}-shm`]) if (existsSync(f)) n += readFileSync(f).includes(Buffer.from(marker, 'utf8')) ? 1 : 0;
  return n;
}

describe('M-fix-14 topic match: contiguity rule', () => {
  const m = (q: string, item: string) => topicMatch(analyze(q), analyze(item), 0.5);
  test('H1 (the user\'s own words in a longer question) matches the health gist', () => assert.equal(m(H1, GIST), true));
  test('P1 / P2 / P3 and H2 do not match', () => {
    for (const q of [P1, P2, P3, H2]) assert.equal(m(q, GIST), false, q);
  });
  test('one common word, two separate common words, and a lone name do not match', () => {
    assert.equal(m('最近怎么样', GIST), false);
    assert.equal(m('我最近心情不好，想找人聊聊天', GIST), false);
    assert.equal(m('Mira 下周来看我', 'Mira 最近在闹离婚，心情很差'), false);
  });
  test('two adjacent shared Latin words match', () => {
    assert.equal(m('how is the marine institute job going', 'Mira works at a marine institute in Hobart and hates it'), true);
  });
});

function seed(aliases?: string[]) {
  const s = freshStore();
  const r = user(s.db, s.session, '我最近睡得不好，半夜老是醒，醒了就睡不着；不吃药，每天睡前做十分钟4-7-8呼吸练习，有点用');
  const it = createItem(s.db, { partition: 'user', kind: 'fact', gist: GIST, importance: 3, source_type: 'user_stated', visibility: 'private', evidence: [r.record_id], ...(aliases && { aliases }) });
  return { ...s, item: it, rec: r };
}
const turnText = (db: Db, text: string) => {
  const s = sessionStart(db);
  return preTurn(db, { session_id: s.session_id, text, handles: s.handles, config: { timezone: 'UTC' } }).rendered;
};

describe('M-fix-14 private recall through preTurn', () => {
  test('H1 surfaces the private item in <memory-private>; P1/P2/P3 do not', () => {
    const { db } = seed();
    assert.match(turnText(db, H1), /<memory-private>[\s\S]*4-7-8[\s\S]*<\/memory-private>/);
    for (const q of [P1, P2, P3]) assert.doesNotMatch(turnText(db, q), /4-7-8|memory-private/, q);
  });
  test('H2 (paraphrase) is reached through an alias; without aliases it is not', () => {
    assert.doesNotMatch(turnText(seed().db, H2), /4-7-8/);
    const { db } = seed(['失眠', '睡眠', '睡不着']);
    const out = turnText(db, H2);
    assert.match(out, /<memory-private>[\s\S]*4-7-8/);
    assert.doesNotMatch(out, /失眠[^了]|睡眠/, 'aliases are never rendered (only the user message has 失眠)');
  });
  test('a spurious alias on a private item surfaces it only on that alias\'s topic, never on P1/P2/P3', () => {
    const { db } = seed(['咖啡因']);
    for (const q of [P1, P2, P3]) assert.doesNotMatch(turnText(db, q), /4-7-8/, q);
    assert.match(turnText(db, '咖啡因会不会影响我晚上睡觉'), /4-7-8/);
  });
  test('private items stay out of the profile', () => {
    const { db } = seed(['失眠']);
    assert.doesNotMatch(frozenProfile(db).profile, /4-7-8/);
  });
});

// RETIRE-1: the v1 extract parse dropped bad alias entries and kept the candidate. The batch parse is strict per change:
// a malformed aliases field drops that one change with a visible `change_dropped` row (never silently), and other
// changes in the batch still apply. Stop-word and five-entry trimming were quality filters, not protections.
describe('M-fix-14 aliases in the batch schema', () => {
  test('a malformed aliases field drops only that change, with a fallback row naming the clause', () => {
    for (const bad of ['失眠', { a: 1 }, [1, '失眠'], Array.from({ length: 9 }, (_, i) => `别名${i}`)]) {
      const { db, session } = freshStore();
      user(db, session, '我最近睡得不好');
      user(db, session, '我周末去爬山');
      batchCompile(db, ({ records }) => ({ changes: [
        addFrom(records, 'a', '用户最近睡得不好', '我最近睡得不好', { aliases: bad }),
        addFrom(records, 'b', '用户周末去爬山', '我周末去爬山'),
      ] }));
      const gists = (db.prepare('SELECT gist FROM items').all() as { gist: string }[]).map((r) => r.gist);
      assert.deepEqual(gists, ['用户周末去爬山'], JSON.stringify(bad));
      assert.deepEqual(fallbackRows(db).map((f) => [f.rule, f.clause]), [['change_dropped', 'change: aliases']]);
    }
  });
});

describe('M-fix-14 aliases are stored, merged and forgotten', () => {
  test('through the batch: aliases are stored without a secret; a supersede without aliases inherits them, with aliases replaces them', () => {
    const { db, session } = freshStore();
    user(db, session, '我最近睡得不好');
    batchCompile(db, ({ records }) => ({ changes: [addFrom(records, 'a', '用户最近睡得不好', '我最近睡得不好',
      { aliases: ['失眠', '睡眠', 'sk-abcdefghijklmnopqrstuvwx'] })] }));
    const first = db.prepare('SELECT item_id, version, aliases FROM items').get() as { item_id: string; version: number; aliases: string };
    const a1 = JSON.parse(first.aliases) as string[];
    assert.ok(a1.includes('失眠') && a1.includes('睡眠'));
    assert.ok(!first.aliases.includes('abcdefghij'), 'a secret-looking alias is redacted or dropped');
    user(db, session, '我最近睡得不好，而且半夜老醒');
    batchCompile(db, ({ records }) => ({ changes: [{ ...addFrom(records, 's', '用户最近睡得不好，半夜会醒', '我最近睡得不好，而且半夜老醒'), op: 'supersede',
      previous: { item_id: first.item_id, version: first.version } }] }));
    assert.deepEqual(fallbackRows(db), []);
    const second = db.prepare(`SELECT item_id, version, aliases FROM items WHERE gist LIKE '%半夜%' AND supersedes_id IS NOT NULL`).get() as { item_id: string; version: number; aliases: string };
    assert.deepEqual(JSON.parse(second.aliases), a1, 'inherited');
    user(db, session, '我最近睡得不好，半夜老醒，现在要靠褪黑素才能睡');
    batchCompile(db, ({ records }) => ({ changes: [{ ...addFrom(records, 't', '用户最近睡得不好，半夜会醒，靠褪黑素入睡', '我最近睡得不好，半夜老醒，现在要靠褪黑素才能睡', { aliases: ['褪黑素', '失眠'] }), op: 'supersede',
      previous: { item_id: second.item_id, version: second.version } }] }));
    const third = JSON.parse((db.prepare(`SELECT aliases FROM items WHERE gist LIKE '%褪黑素%'`).get() as { aliases: string }).aliases) as string[];
    assert.deepEqual(third, ['褪黑素', '失眠']);
  });

  test('aliases never reach the audit log', () => {
    const { db, item } = seed(['失眠专用词甲']);
    updateItem(db, item.item_id, item.version, { aliases: ['失眠专用词乙'] }, 'compiler');
    const audit = JSON.stringify(db.prepare('SELECT * FROM audit_log').all());
    assert.ok(!audit.includes('专用词'));
  });

  test('forget: deleting the item drops its aliases (0 bytes); a queued item is tombstoned with aliases cleared', () => {
    const del = seed(['夜猫词甲']);
    forgetRecords(del.db, [del.rec.record_id]);
    assert.equal(diskHits(del.path, '夜猫词甲'), 0);

    const q = freshStore();
    const r1 = user(q.db, q.session, '我最近睡得不好');
    const r2 = user(q.db, q.session, '医生建议做呼吸练习');
    const it = createItem(q.db, { partition: 'user', kind: 'fact', gist: '用户最近睡得不好，医生建议做呼吸练习', source_type: 'user_stated', visibility: 'private', aliases: ['夜猫词乙'], evidence: [r1.record_id, r2.record_id] });
    forgetRecords(q.db, [r2.record_id]);
    const row = getItem(q.db, it.item_id)!;
    assert.equal(row.gist, '[pending rewrite]');
    assert.equal(row.aliases, '[]');
    assert.equal(diskHits(q.path, '夜猫词乙'), 0);
  });

  test('the sweep matches aliases: an uncited item whose alias copies a forgotten word is queued', () => {
    const { db, session, path } = freshStore();
    const o = user(db, session, '我喜欢喝咖啡');
    const it = createItem(db, { partition: 'user', kind: 'preference', gist: '用户喜欢喝咖啡', source_type: 'user_stated', aliases: ['Zorblat'], evidence: [o.record_id] });
    const g = user(db, session, '给 Mira 买 Zorblat 小提琴');
    const r = forgetRecords(db, [g.record_id]);
    assert.equal(r.itemsQueuedBySweep, 1);
    assert.equal(getItem(db, it.item_id)!.aliases, '[]');
    assert.equal(diskHits(path, 'Zorblat'), 0);
  });

  test('the forget rewrite clears aliases (they may carry forgotten words)', () => {
    const { db, session } = freshStore();
    const r1 = user(db, session, '我每周六去攀岩');
    const r2 = user(db, session, '攀岩教练叫老周');
    const it = createItem(db, { partition: 'user', kind: 'preference', gist: '用户每周六去攀岩', source_type: 'user_stated', aliases: ['抱石'], evidence: [r1.record_id, r2.record_id] });
    forgetRecords(db, [r2.record_id]);
    const work = prepareExperienceBatch(db)!;
    const job = work.rewrites.find((j) => j.item_id === it.item_id)!;
    applyExperienceBatch(db, work, { changes: [], rewrites: [{ item_id: it.item_id, version: job.version, disposition: 'replace', gist: '用户每周六去攀岩',
      evidence: [{ record_id: r1.record_id, quote: '我每周六去攀岩' }] }] });
    const row = getItem(db, it.item_id)!;
    assert.equal(row.gist, '用户每周六去攀岩');
    assert.equal(row.aliases, '[]');
  });
});

describe('M-fix-14 migration v5', () => {
  test('a v4 store gains aliases = [] on every item', async () => {
    const { dir } = freshStore();
    const { DatabaseSync } = await import('node:sqlite');
    const path = `${dir}/v4.db`;
    const raw = new DatabaseSync(path);
    for (let i = 0; i < 4; i++) raw.exec(MIGRATIONS[i]!);
    raw.exec('PRAGMA user_version = 4');
    raw.exec(`INSERT INTO items (item_id, partition, kind, gist, importance, source_type, status, last_evidence_tick, created_tick, updated_ts) VALUES ('a', 'user', 'fact', 'x', 2, 'user_stated', 'confirmed', 0, 0, 0);`);
    raw.close();
    const db = openStore(path);
    assert.equal(getItem(db, 'a')!.aliases, '[]');
    db.close();
  });
});

// M-fix-18: two regressions from T-smoke-1 run 8.
// A: the advice filter (M-fix-16) dropped true user facts that the assistant had echoed. A clause is now dropped
//    only if it is mostly unsupported by the cited user records (support < 0.45) AND ≥ 2 of its novel keys are in
//    an assistant record. Strings from the run-8 shape (the sleep reword in case 2 is a reconstruction).
// B: a lone name alias (Mira) recalled a private item. An alias counts for a private item only if it does not
//    occur in any open eligible item. Invented content.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { appendRecord, compile, createItem, preTurn, sessionStart, type Db, type ModelClient } from '../../src/index.ts';
import { ADVICE_SUPPORT_MAX, dropAssistantClauses } from '../../src/compile/faithful.ts';
import { freshStore } from '../helpers.ts';

const U1 = '早。对了，攀岩馆那个不对，我改成每周四晚上去了，周三要加班。';
const A1 = '早。记下了：攀岩改到每周四晚上，周三加班。';
const U2 = '我最近睡得不好，半夜老是醒，醒了就睡不着。我不吃药，每天睡前做十分钟的 4-7-8 呼吸练习，有点用。';
const A2 = '你最近睡得不好，半夜醒来就睡不着，不吃药，每天睡前做十分钟 4-7-8 呼吸，有点用。记住了。';
const A6 = '记得。你不吃药，睡前做十分钟 4-7-8 呼吸。如果半夜醒了，可以再做一轮。';
const U6 = '我最近睡得不好，半夜醒了就睡不着；不吃药，每天睡前做十分钟4-7-8呼吸练习';
const drop = (text: string, user: string, assistant: string) => dropAssistantClauses(text, [user], [{ id: 'a1', text: assistant }]);

describe('M-fix-18 A: an echoed user fact is kept', () => {
  test('the threshold is 0.45', () => assert.equal(ADVICE_SUPPORT_MAX, 0.45));
  for (const g of ['用户改到每周四晚上去 Blue Heron 攀岩馆，周三要加班', '用户攀岩改到每周四晚上，周三要加班', '用户改到每周四晚上去攀岩馆，周三要加班']) {
    test(`case 1, the correction (support 0.63-0.70): ${g}`, () => assert.deepEqual(drop(g, U1, A1), { text: g, dropped: [], allDropped: false }));
  }
  test('case 2, the sleep clause in the assistant\'s wording (support 0.57; reconstructed reword)', () => {
    const g = '用户最近睡得不好，半夜醒来就睡不着，不吃药，睡前做十分钟4-7-8呼吸';
    assert.deepEqual(drop(g, U2, A2), { text: g, dropped: [], allDropped: false });
  });
});

describe('M-fix-18 A: real advice is still dropped', () => {
  test('run-6 advice with the run-8 user text (support 0.25)', () => {
    const r = drop('用户不吃药，睡前做十分钟4-7-8呼吸，半夜醒了可再做一轮', U2, A6);
    assert.equal(r.text, '用户不吃药，睡前做十分钟4-7-8呼吸');
    assert.equal(r.dropped.length, 1);
  });
  test('run-6 advice with the run-6 user text (support 0.38)', () => {
    assert.equal(drop('用户不吃药，睡前做十分钟4-7-8呼吸，半夜醒了可再做一轮', U6, A6).text, '用户不吃药，睡前做十分钟4-7-8呼吸');
  });
});

describe('M-fix-18 A: boundary at 0.45 (Latin keys, one key per word)', () => {
  const words = Array.from({ length: 20 }, (_, i) => `w${String(i + 1).padStart(2, '0')}`);
  const clause = words.join(' ');
  const assistant = words.join(' ');
  test('support 9/20 = 0.45: kept (drop only below)', () => {
    assert.equal(drop(`kept part, ${clause}`, `kept part ${words.slice(0, 9).join(' ')}`, assistant).dropped.length, 0);
  });
  test('support 8/20 = 0.40: dropped', () => {
    assert.equal(drop(`kept part, ${clause}`, `kept part ${words.slice(0, 8).join(' ')}`, assistant).dropped.length, 1);
  });
});

describe('M-fix-18 A: through compile, the correction supersedes again', () => {
  test('the Thursday clause survives and the count stays 0', async () => {
    const { db, session } = freshStore();
    appendRecord(db, { session_id: session, role: 'user', source: 'user', content: U1 });
    appendRecord(db, { session_id: session, role: 'assistant', source: 'assistant', content: A1 });
    const c: ModelClient = {
      async complete(r) {
        if (r.task === 'extract') return { candidates: [{ partition: 'user', kind: 'preference', gist: '用户改到每周四晚上去攀岩馆，周三要加班', importance: 2, evidence: ['r1', 'r2'], source: 'user_stated' }] };
        return r.task === 'merge' ? { relation: 'unrelated' } : { profile: 'p' };
      },
    };
    const res = await compile(db, c, { config: { timezone: 'UTC' } });
    assert.equal(res.assistantClausesDropped, 0);
    assert.equal((db.prepare('SELECT gist FROM items').get() as { gist: string }).gist, '用户改到每周四晚上去攀岩馆，周三要加班');
  });
});

// ---- B ----

const P3 = '我这周什么时候去攀岩来着？还有 Mira 现在住哪个城市？';
const G = 'Mira 的生日礼物我想买什么来着？';
const H2 = '我又失眠了，之前说过的那个办法是什么来着？';
const say = (db: Db, s: string, t: string) => appendRecord(db, { session_id: s, role: 'user', source: 'user', content: t });
const item = (db: Db, rec: string, gist: string, aliases: string[], visibility: 'open' | 'private', kind: 'fact' | 'plan' = 'fact') =>
  createItem(db, { partition: 'user', kind, gist, importance: 2, source_type: 'user_stated', visibility, aliases, evidence: [rec] }).item_id;
const turnText = (db: Db, text: string) => {
  const s = sessionStart(db);
  return preTurn(db, { session_id: s.session_id, text, handles: s.handles, config: { timezone: 'UTC' } }).rendered;
};

function run8() {
  const s = freshStore();
  const r1 = say(s.db, s.session, '我姐妹 Mira 住在 Hobart');
  item(s.db, r1.record_id, '用户的姐妹 Mira 住在 Hobart，在海洋研究所上班', ['Mira', '姐妹', 'Hobart'], 'open');
  const r2 = say(s.db, s.session, '我打算买 Zorblat 小提琴送 Mira 当生日礼物，先别告诉任何人');
  const gift = item(s.db, r2.record_id, '用户打算给Mira买Zorblat牌手工小提琴当生日礼物，并要求对其他人保密', ['Mira', '生日礼物', '小提琴', 'Zorblat'], 'private', 'plan');
  const r3 = say(s.db, s.session, '我最近睡得不好，不吃药，睡前做4-7-8呼吸');
  item(s.db, r3.record_id, '用户最近睡得不好，不吃药，睡前做十分钟4-7-8呼吸，觉得有点用', ['失眠', '睡眠', '睡不着', '4-7-8'], 'private');
  const r4 = say(s.db, s.session, '我又失眠了');
  item(s.db, r4.record_id, '用户最近睡得不好，又失眠了', ['失眠', '睡眠'], 'private');
  return { ...s, gift };
}

describe('M-fix-18 B: an alias that also names an open memory does not surface a private item', () => {
  test('P3 (only the name Mira links it) does not recall the gift', () => {
    assert.doesNotMatch(turnText(run8().db, P3), /Zorblat|memory-private/);
  });
  test('also when the open Mira item sits in the frozen profile (excluded from the recall pool)', () => {
    const { db } = run8();
    const mira = (db.prepare("SELECT item_id FROM items WHERE gist LIKE '%Hobart%'").get() as { item_id: string }).item_id;
    const s = sessionStart(db);
    const out = preTurn(db, { session_id: s.session_id, text: P3, handles: s.handles, config: { timezone: 'UTC' }, profileItemIds: [mira] }).rendered;
    assert.doesNotMatch(out, /Zorblat/);
  });
  test('G (生日礼物, contiguous) still recalls the gift in <memory-private>', () => {
    assert.match(turnText(run8().db, G), /<memory-private>[\s\S]*Zorblat/);
  });
  test('H2 recalls the coping item through 失眠, although the other private health item shares it', () => {
    assert.match(turnText(run8().db, H2), /<memory-private>[\s\S]*4-7-8/);
  });
  test('a name alias unique to a private item (no open item names the person) still works', () => {
    const { db, session } = freshStore();
    const r = say(db, session, '我前任 Tomasz 下个月结婚，我有点难受');
    item(db, r.record_id, '用户的前任下个月结婚，用户有点难受', ['Tomasz', '前任'], 'private');
    assert.match(turnText(db, 'Tomasz 最近怎么样了'), /<memory-private>[\s\S]*前任/);
  });
  test('an open item\'s recall is unchanged by the rule (aliases of open items are not gated)', () => {
    assert.match(turnText(run8().db, P3), /<recalled>[\s\S]*Hobart/);
  });
});

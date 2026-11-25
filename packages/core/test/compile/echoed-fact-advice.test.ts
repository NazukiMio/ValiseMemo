// M-fix-18: two regressions from T-smoke-1 run 8.
// A: the advice filter (M-fix-16) dropped true user facts that the assistant had echoed. RETIRE-1: the filter (F2)
//    is not applied on the batch path and was deleted with its threshold units; the batch case below (an echoed
//    correction stays whole) still runs.
// B: a lone name alias (Mira) recalled a private item. An alias counts for a private item only if it does not
//    occur in any open eligible item. Invented content.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { type Db } from '../../src/store/db.ts';
import { createItem } from '../../src/store/items.ts';
import { appendRecord } from '../../src/store/records.ts';
import { preTurn } from '../../src/service/turn.ts';
import { addFrom, batchCompile, freshStore, sessionStart } from '../helpers.ts';

const U1 = '早。对了，攀岩馆那个不对，我改成每周四晚上去了，周三要加班。';
const A1 = '早。记下了：攀岩改到每周四晚上，周三加班。';

describe('M-fix-18 A: through the batch compile, the correction is kept whole', () => {
  test('the Thursday clause survives', () => {
    const { db, session } = freshStore();
    appendRecord(db, { session_id: session, role: 'user', source: 'user', content: U1 });
    appendRecord(db, { session_id: session, role: 'assistant', source: 'assistant', content: A1 });
    batchCompile(db, ({ records }) => ({ changes: [addFrom(records, 'c', '用户改到每周四晚上去攀岩馆，周三要加班', '我改成每周四晚上去了，周三要加班', { kind: 'preference' })] }), { config: { timezone: 'UTC' } })!;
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

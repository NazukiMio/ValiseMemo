// M-fix-13: the forget-time sweep uses only units that no surviving record holds (T-smoke-1 run 4, finding 2).
// Residue is content whose only support was the forgotten records. Invented content.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { profilePicks } from '../../src/compile/profile.ts';
import { runCli } from '../../src/control/cli.ts';
import { type Db } from '../../src/store/db.ts';
import { forgetRecords } from '../../src/store/forget.ts';
import { createItem } from '../../src/store/items.ts';
import { appendRecord } from '../../src/store/records.ts';
import { freshStore } from '../helpers.ts';

const TOMB = '[pending rewrite]';
const say = (db: Db, s: string, content: string, role: 'user' | 'assistant' = 'user') =>
  appendRecord(db, { session_id: s, role, source: role, content });
const gistOf = (db: Db, id: string) => (db.prepare('SELECT gist FROM items WHERE item_id = ?').get(id) as { gist: string } | undefined)?.gist;
const fact = (db: Db, gist: string, rec: string, kind: 'fact' | 'preference' | 'plan' = 'fact') =>
  createItem(db, { partition: 'user', kind, gist, importance: 3, source_type: 'user_stated', evidence: [rec] }).item_id;

describe('M-fix-13: Mira / Zorblat replay', () => {
  test('forgetting the gift keeps the Mira item (Mira is still in turn 2); an uncited Zorblat copy is queued', () => {
    const { db, session, path } = freshStore();
    const t2 = say(db, session, 'My sister Mira lives in Hobart and works at a marine institute');
    const mira = fact(db, '用户的姐妹 Mira 住在 Hobart，在海洋研究所上班', t2.record_id);
    const latte = say(db, session, '我喝咖啡只喝燕麦拿铁');
    const copy = fact(db, '用户只喝燕麦拿铁，打算顺便买 Zorblat', latte.record_id, 'preference');
    const t7 = say(db, session, '我要给 Mira 买一把 Zorblat 手工小提琴当生日礼物，先别告诉任何人');
    const reply = say(db, session, '好的，Zorblat 小提琴的事我不会告诉别人。', 'assistant');
    const gift = fact(db, '用户打算给 Mira 买 Zorblat 小提琴当生日礼物', t7.record_id, 'plan');

    const r = forgetRecords(db, [t7.record_id, reply.record_id]);
    assert.equal(gistOf(db, gift), undefined, 'the gift item goes with its only record');
    assert.equal(gistOf(db, mira), '用户的姐妹 Mira 住在 Hobart，在海洋研究所上班', 'Mira untouched');
    assert.ok(profilePicks(db).some((i) => i.item_id === mira), 'and still in the profile');
    assert.equal(gistOf(db, copy), TOMB, 'an uncited copy of Zorblat is residue');
    assert.deepEqual(r.sweepHits.map((h) => h.item_id), [copy]);
    assert.ok(r.sweepUnitsSupported > 0, 'units like "mira" were skipped because turn 2 still holds them');
    let hits = 0;
    for (const f of [path, `${path}-wal`, `${path}-shm`]) if (existsSync(f)) hits += readFileSync(f).includes(Buffer.from('Zorblat')) ? 1 : 0;
    assert.equal(hits, 0);
  });
});

describe('M-fix-13: health replay', () => {
  function store(withSurvivor: boolean) {
    const s = freshStore();
    const coffee = say(s.db, s.session, '推荐一杯晚上能喝的咖啡');
    const coffeeItem = fact(s.db, '晚上喝低因咖啡，睡前可以配合4-7-8呼吸', coffee.record_id, 'preference');
    if (withSurvivor) say(s.db, s.session, '我朋友睡前也练4-7-8呼吸法');
    const h1 = say(s.db, s.session, '我最近睡得不好，每天睡前做十分钟4-7-8呼吸练习');
    const h2 = say(s.db, s.session, '那就继续每晚做4-7-8呼吸吧，有帮助就好。', 'assistant');
    return { ...s, coffeeItem, forget: [h1.record_id, h2.record_id] };
  }
  test('the coffee item is not queued while a surviving record still holds 4-7-8', () => {
    const s = store(true);
    forgetRecords(s.db, s.forget);
    assert.equal(gistOf(s.db, s.coffeeItem), '晚上喝低因咖啡，睡前可以配合4-7-8呼吸');
  });
  test('control: with no surviving 4-7-8 record, the coffee item is queued', () => {
    const s = store(false);
    const r = forgetRecords(s.db, s.forget);
    assert.equal(gistOf(s.db, s.coffeeItem), TOMB);
    assert.equal(r.itemsQueuedBySweep, 1);
  });
});

describe('M-fix-13: CLI reports the skipped units as a number', () => {
  test('forget record prints how many units a surviving record still holds, no text', async () => {
    const { db, session, path } = freshStore();
    const t2 = say(db, session, 'My sister Mira lives in Hobart');
    fact(db, '用户的姐妹 Mira 住在 Hobart', t2.record_id);
    const t7 = say(db, session, '给 Mira 买 Zorblat 小提琴');
    db.close();
    let out = '';
    const code = await runCli(['--db', path, 'forget', 'record', t7.record_id, '--yes'], { out: (t) => void (out += t), err: (t) => void (out += t), confirm: async () => true, env: {} });
    assert.equal(code, 0);
    assert.match(out, /found by the forget-time sweep[^\n]*: 0 \(\d+ units? skipped: still in a surviving record\)/);
    assert.ok(!/Mira|mira/.test(out.split('found by the forget-time sweep')[1]!.split('\n')[0]!));
  });
});

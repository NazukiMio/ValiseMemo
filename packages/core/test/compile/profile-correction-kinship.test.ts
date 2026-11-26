// M-fix-11: findings of the first complete real-model smoke (handoff/reports/T-smoke-1.md, Part 2 run 2).
// 1 the frozen profile is rebuilt when a compile touches an item in it (or eligible for it);
// 2 an elder/younger kinship term the user never said is neutralized, the fact kept;
// 5 forget says that host copies are not touched. RETIRE-1: items 1 and 2 run on the batch path; item 3 went with the
// v1 prompt (see below). Scripted replies; invented content.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { neutralizeKinship } from '../../src/compile/faithful.ts';
import { frozenProfile } from '../../src/compile/profile.ts';
import { runCli } from '../../src/control/cli.ts';
import { MemoryService } from '../../src/service/api.ts';
import { type Db } from '../../src/store/db.ts';
import { latestSnapshot } from '../../src/store/injections.ts';
import { createItem } from '../../src/store/items.ts';
import { appendRecord } from '../../src/store/records.ts';
import { addFrom, batchCompile, freshStore } from '../helpers.ts';

const user = (db: Db, s: string, content: string) => appendRecord(db, { session_id: s, role: 'user', source: 'user', content });

const batchProfile = (db: Db) => frozenProfile(db).profile;

describe('M-fix-11 item 1: the profile follows a correction (batch path)', () => {
  test('run-2 replay: Wednesday climbing in the profile, then a correction → the next session\'s profile says Thursday', () => {
    const { db, session } = freshStore();
    const svc = new MemoryService(db);
    user(db, session, '我每周三晚上去 Blue Heron 攀岩');
    batchCompile(db, ({ records }) => ({ changes: [addFrom(records, 'w', '用户每周三晚上去 Blue Heron 攀岩', '我每周三晚上去 Blue Heron 攀岩', { kind: 'plan' })], profile: ['w'] }));
    assert.match(latestSnapshot(db)!.content, /周三/);
    const wed = db.prepare("SELECT item_id, version FROM items WHERE gist LIKE '%周三%'").get() as { item_id: string; version: number };
    user(db, session, '更正一下，攀岩改到每周四晚上了，周三我要加班');
    batchCompile(db, ({ records }) => ({ changes: [{ op: 'supersede', id: 't', kind: 'plan', status: 'confirmed', gist: '用户每周四晚上去 Blue Heron 攀岩',
      previous: wed, evidence: [{ record_id: records.at(-1)!.record_id, quote: '攀岩改到每周四晚上了' }] }] }));
    const next = svc.sessionOpen({ agent: 'claude-code', host_session_id: 'next' }).context;
    assert.match(next, /周四/);
    assert.doesNotMatch(next, /每周三晚上去/);
  });

  test('a supplement (a supersede that adds a detail) to a low-importance profiled item reaches the profile', () => {
    const { db, session } = freshStore();
    user(db, session, '我喝咖啡只喝燕麦拿铁');
    batchCompile(db, ({ records }) => ({ changes: [addFrom(records, 'o', '用户只喝燕麦拿铁', '我喝咖啡只喝燕麦拿铁', { kind: 'preference', importance: 1 })], profile: ['o'] }));
    const oat = db.prepare('SELECT item_id, version FROM items').get() as { item_id: string; version: number };
    user(db, session, '燕麦拿铁而且不加糖');
    batchCompile(db, ({ records }) => ({ changes: [{ op: 'supersede', id: 's', kind: 'preference', status: 'confirmed', gist: '用户只喝燕麦拿铁，不加糖',
      previous: oat, evidence: [{ record_id: records.at(-1)!.record_id, quote: '燕麦拿铁而且不加糖' }] }] }));
    assert.match(batchProfile(db), /不加糖/);
  });

  test('controls: nothing created, only a private item, or only a tentative item → the profile text is unchanged', () => {
    const { db, session } = freshStore();
    user(db, session, '我住在里斯本');
    batchCompile(db, ({ records }) => ({ changes: [addFrom(records, 'l', '用户住在里斯本', '我住在里斯本')], profile: ['l'] }));
    const before = batchProfile(db);
    for (const [line, change] of [
      ['今天天气不错', null],
      ['我最近在看心理医生', { gist: '用户在看心理医生', category: 'health' }],
      ['我可能会去学钢琴吧', { gist: '用户可能想学钢琴', status: 'tentative' }],
    ] as [string, Record<string, string> | null][]) {
      user(db, session, line);
      batchCompile(db, ({ records }) => ({ changes: change ? [addFrom(records, 'x', change.gist!, line, change)] : [] }));
      assert.equal(batchProfile(db), before, line);
    }
  });
});

describe('M-fix-11 item 2: kinship terms the user never said', () => {
  const KEEP: [string, string][] = [
    ['我姐下个月来马德里', '用户的姐姐下个月来马德里'],
    ['我妹妹在读大学', '用户的妹妹在读大学'],
    ['我哥刚换了工作', '用户的哥哥刚换了工作'],
    ['我弟今年考研', '用户的弟弟今年考研'],
    ['我姐和我弟都在上海', '用户的姐姐和弟弟都在上海'],
    ['my big sister lives in Hobart', '用户的姐姐住在 Hobart'],
    ['my big sister lives in Hobart', "The user's older sister lives in Hobart"],
    ['我妹说她下周来', "The user's younger sister visits next week"],
    ['My sister Mira lives in Hobart', '用户的姐妹 Mira 住在 Hobart'],
  ];
  for (const [rec, gist] of KEEP) {
    test(`keep: ${rec} → ${gist}`, () => assert.deepEqual(neutralizeKinship(gist, [rec]), { text: gist, count: 0 }));
  }
  const FIX: [string, string, string][] = [
    ['My sister Mira lives in Hobart', '用户的姐姐 Mira 住在 Hobart', '用户的姐妹 Mira 住在 Hobart'],
    ['我妹下周生日', '用户的姐姐下周生日', '用户的姐妹下周生日'],
    ['我有个弟弟在读高中', '用户的哥哥在读高中', '用户的兄弟在读高中'],
    ['我和兄弟一起开店', '用户和弟弟一起开店', '用户和兄弟一起开店'],
    ['I called my brother', 'The user called their younger brother', 'The user called their brother'],
    ['my sister is a nurse', "The user's big sister is a nurse", "The user's sister is a nurse"],
  ];
  for (const [rec, gist, want] of FIX) {
    test(`neutralize: ${rec} → ${gist}`, () => assert.deepEqual(neutralizeKinship(gist, [rec]), { text: want, count: 1 }));
  }

  test('through the batch compile: the Mira fact is kept with a neutral term (F1; more cases in faithful-guards.test.ts)', () => {
    const { db, session } = freshStore();
    user(db, session, 'My sister Mira lives in Hobart, 在海洋研究所上班');
    const res = batchCompile(db, ({ records }) => ({ changes: [addFrom(records, 'm', '用户的姐姐 Mira 住在 Hobart，在海洋研究所上班', 'My sister Mira lives in Hobart')] }))!;
    assert.equal(res.faithful.neutralized, 1);
    assert.deepEqual((db.prepare('SELECT gist FROM items').all() as { gist: string }[]).map((i) => i.gist), ['用户的姐妹 Mira 住在 Hobart，在海洋研究所上班']);
  });

  test('only cited user records count: the assistant saying 姐姐 does not license it', () => {
    assert.equal(neutralizeKinship('用户的姐姐 Mira 在 Hobart', ['my sister Mira is in Hobart']).count, 1);
  });
});

// Item 3 (the v1 extract prompt's faithfulness and confidentiality rules) went with the v1 prompt. The batch prompt
// is pinned by experience-labels.test.ts ("prompt defines each category … hash pinned"); kinship is enforced in
// code (F1) and secrecy by the backstop (secrecy-request.test.ts).

describe('M-fix-11 item 5: forget says host copies are not touched', () => {
  test('preview and result both carry the one-line notice', async () => {
    const { db, session, path } = freshStore();
    const r = user(db, session, '我在准备一个惊喜');
    createItem(db, { partition: 'user', kind: 'plan', gist: '用户在准备惊喜', source_type: 'user_stated', evidence: [r.record_id] });
    db.close();
    let out = '';
    const code = await runCli(['--db', path, 'delete', 'record', r.record_id, '--yes'], { out: (t) => void (out += t), err: (t) => void (out += t), confirm: async () => true, env: {} });
    assert.equal(code, 0);
    const lines = out.split('\n').filter((l) => /copies kept by the host/i.test(l));
    assert.equal(lines.length, 2, out);
    assert.match(lines[0]!, /host session transcripts/);
  });
});

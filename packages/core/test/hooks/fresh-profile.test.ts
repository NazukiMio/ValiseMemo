// M-fix-12: a new session never gets a stale profile (T-smoke-1 run 3, finding 1). When the latest snapshot is
// no longer valid (profile dirty, or an item in it is no longer eligible), the frozen profile is a deterministic
// render of the current eligible items, with no model call. Scripted models; invented content.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  appendRecord, createItem, endSession, forgetRecords, frozenProfile, latestSnapshot, runCli, saveSnapshot, startSession, turn,
  type Db, type ModelClient, type ModelRequest,
} from '../../src/index.ts';
import { estimateTokens } from '../../src/retrieve/tokens.ts';
import { freshStore } from '../helpers.ts';

const user = (db: Db, s: string, content: string) => appendRecord(db, { session_id: s, role: 'user', source: 'user', content });

/** extract: a candidate for every user line containing a needle; merge: time_update when the candidate says 周四; profile: gists joined. */
function scripted(facts: [string, string][]): ModelClient & { calls: ModelRequest[] } {
  const calls: ModelRequest[] = [];
  return {
    calls,
    async complete(r) {
      calls.push(r);
      if (r.task === 'extract') {
        const lines = [...r.user.matchAll(/^\[(r\d+)\] user\/user: (.*)$/gm)];
        return {
          candidates: lines.flatMap((l) => facts.filter(([needle]) => l[2]!.includes(needle)).map(([, gist]) => ({ partition: 'user', kind: 'fact', gist, importance: 2, evidence: [l[1]], source: 'user_stated' }))),
        };
      }
      if (r.task === 'merge') {
        const cand = r.user.split('Existing memories')[0]!;
        const wed = /\[(m\d+)\][^\n]*周三晚上去/.exec(r.user);
        return /周四/.test(cand) && wed ? { relation: 'time_update', target: wed[1], gist: '用户每周四晚上去 Blue Heron 攀岩' } : { relation: 'unrelated', target: null };
      }
      if (r.task === 'profile') return { profile: `MODEL: ${[...r.user.matchAll(/^\[[a-z]+, \d\] (.*)$/gm)].map((x) => x[1]).join('。')}` };
      throw new Error(r.task);
    },
  };
}
const FACTS: [string, string][] = [
  ['周三晚上去', '用户每周三晚上去 Blue Heron 攀岩'],
  ['燕麦拿铁', '用户只喝燕麦拿铁'],
  ['每周四', '用户每周四晚上去 Blue Heron 攀岩'],
  ['Zorblat', '用户要给 Mira 买 Zorblat 小提琴当生日礼物'],
  ['吉他', '用户在学吉他'],
];
const noModel: ModelClient & { calls: number } = {
  calls: 0,
  async complete() {
    noModel.calls++;
    throw new Error('the model must not be called');
  },
};

/** Run 3: Wednesday (session 1); the correction to Thursday and the gift (session 2), both in session 2's snapshot. */
async function run3(db: Db) {
  const s1 = await startSession(db);
  await turn(db, { session_id: s1.session_id, text: '我每周三晚上去 Blue Heron 攀岩', handles: s1.handles });
  await turn(db, { session_id: s1.session_id, text: '我喝咖啡只喝燕麦拿铁', handles: s1.handles });
  await endSession(db, {}, { compiler: scripted(FACTS) });
  const first = latestSnapshot(db)!.snapshot_id;
  const s2 = await startSession(db);
  await turn(db, { session_id: s2.session_id, text: '更正：攀岩改到每周四晚上了', handles: s2.handles });
  // No secrecy phrase here: since M-fix-17 a 先别告诉任何人 gift is private and never reaches the profile, and this
  // test needs the gift in session 2's snapshot to check that forgetting removes it.
  const gift = await turn(db, { session_id: s2.session_id, text: '我要给 Mira 买一把 Zorblat 小提琴当生日礼物', handles: s2.handles });
  await endSession(db, {}, { compiler: scripted(FACTS) });
  return { first, gift };
}

describe('M-fix-12: the run-3 sequence', () => {
  test('after forgetting the gift, a new session gets Thursday, no Wednesday, no gift, and no model call', async () => {
    const { db, path } = freshStore();
    const { first, gift } = await run3(db);
    assert.match(latestSnapshot(db)!.content, /周四[\s\S]*Zorblat|Zorblat[\s\S]*周四/, 'session 2 snapshot holds Thursday and the gift');

    const r = forgetRecords(db, [gift.record.record_id]);
    assert.ok(r.snapshotsDropped >= 1);
    assert.equal(latestSnapshot(db)?.snapshot_id, first, 'only the stale Wednesday snapshot is left');

    const next = await startSession(db, {}, { compiler: noModel });
    assert.equal(noModel.calls, 0);
    assert.match(next.profile, /周四/);
    assert.doesNotMatch(next.profile, /每周三/);
    assert.doesNotMatch(next.profile, /Zorblat|小提琴/);
    assert.doesNotMatch(next.profile, /MODEL:/, 'a render, not the old model text');
    assert.equal(next.snapshot_id, null);
    assert.ok(next.profileItemIds.length >= 2);

    // inspect profile says what a new session gets.
    db.close();
    let out = '';
    await runCli(['--db', path, 'inspect', 'profile'], { out: (t) => void (out += t), err: (t) => void (out += t), confirm: async () => false, env: {} });
    assert.match(out, /deterministic render/i);
    assert.match(out, /周四/);
    assert.doesNotMatch(out, /每周三/);
  });

  test('the next compile writes a model snapshot again, and new sessions use it', async () => {
    const { db } = freshStore();
    const { gift } = await run3(db);
    forgetRecords(db, [gift.record.record_id]);
    const s = await startSession(db);
    await turn(db, { session_id: s.session_id, text: '我最近在学吉他', handles: s.handles });
    const c = scripted(FACTS);
    await endSession(db, {}, { compiler: c });
    assert.ok(c.calls.some((x) => x.task === 'profile'));
    const next = await startSession(db);
    assert.match(next.profile, /^MODEL:/);
    assert.match(next.profile, /周四/);
    assert.equal(next.snapshot_id, latestSnapshot(db)!.snapshot_id);
  });
});

describe('M-fix-12: when the snapshot counts as stale', () => {
  test('the flag is clear but an item in the snapshot was superseded → render', async () => {
    const { db } = freshStore();
    await run3(db);
    // Simulate an old snapshot that still holds the superseded Wednesday item, with the flag cleared.
    const wed = db.prepare("SELECT item_id FROM items WHERE gist LIKE '%周三%'").get() as { item_id: string };
    saveSnapshot(db, 'MODEL: 用户每周三晚上去 Blue Heron 攀岩', [wed.item_id], 10);
    db.prepare("DELETE FROM flags WHERE name = 'profile_dirty'").run();
    const p = frozenProfile(db);
    assert.equal(p.snapshot_id, null);
    assert.match(p.profile, /周四/);
    assert.doesNotMatch(p.profile, /周三/);
  });

  test('control: a valid snapshot is used as it is', async () => {
    const { db } = freshStore();
    await run3(db);
    const snap = latestSnapshot(db)!;
    const p = frozenProfile(db);
    assert.equal(p.snapshot_id, snap.snapshot_id);
    assert.equal(p.profile, snap.content);
    assert.match(p.profile, /^MODEL:/);
  });

  test('a rollover inside turn() freezes the same way (render when stale)', async () => {
    const { db } = freshStore();
    const { gift } = await run3(db);
    forgetRecords(db, [gift.record.record_id]);
    const s = await startSession(db);
    const t1 = await turn(db, { session_id: s.session_id, text: '你好', handles: s.handles });
    const t2 = await turn(db, { session_id: s.session_id, text: '换个话题，周末去哪', handles: t1.handles }, { compiler: noModel });
    assert.ok(t2.rolledOver);
    assert.ok(t2.profile);
    assert.equal(t2.profile!.snapshot_id, null);
    assert.match(t2.profile!.profile, /周四/);
  });

  test('the render keeps to the budget', () => {
    const { db, session } = freshStore();
    for (let i = 0; i < 40; i++) {
      const r = user(db, session, `我的第${i}个习惯是早上六点起床跑步五公里`);
      createItem(db, { partition: 'user', kind: 'fact', gist: `用户的第${i}个习惯是早上六点起床跑步五公里`, importance: 3, source_type: 'user_stated', evidence: [r.record_id] });
    }
    const p = frozenProfile(db, 60);
    assert.equal(p.snapshot_id, null);
    assert.ok(estimateTokens(p.profile) <= 60, `${estimateTokens(p.profile)} tokens`);
    assert.ok(p.profileItemIds.length >= 1 && p.profileItemIds.length < 40);
  });
});

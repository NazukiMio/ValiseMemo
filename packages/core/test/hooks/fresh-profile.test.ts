// M-fix-12: a new session never gets a stale profile (T-smoke-1 run 3, finding 1). When the latest snapshot is
// no longer valid (profile dirty, or an item in it is no longer eligible), the frozen profile is a deterministic
// render of the current eligible items, with no model call. RETIRE-1: the sessions run on the service (sessionOpen,
// turnUser, the #frozen profile) and each compile is one scripted batch; the service never calls a model. Invented content.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { frozenProfile } from '../../src/compile/profile.ts';
import { runCli } from '../../src/control/cli.ts';
import { MemoryService } from '../../src/service/api.ts';
import { type Db } from '../../src/store/db.ts';
import { forgetRecords } from '../../src/store/forget.ts';
import { latestSnapshot, saveSnapshot } from '../../src/store/injections.ts';
import { createItem } from '../../src/store/items.ts';
import { appendRecord } from '../../src/store/records.ts';
import { estimateTokens } from '../../src/retrieve/tokens.ts';
import { addFrom, batchCompile, freshStore, type BatchRecordView } from '../helpers.ts';

const user = (db: Db, s: string, content: string) => appendRecord(db, { session_id: s, role: 'user', source: 'user', content });

const FACTS: [string, string][] = [
  ['周三晚上去', '用户每周三晚上去 Blue Heron 攀岩'],
  ['燕麦拿铁', '用户只喝燕麦拿铁'],
  ['每周四', '用户每周四晚上去 Blue Heron 攀岩'],
  ['Zorblat', '用户要给 Mira 买 Zorblat 小提琴当生日礼物'],
  ['吉他', '用户在学吉他'],
];

/** One batch: an add for every user line holding a needle (a supersede of the Wednesday item for 周四), all in the profile. */
function compileScripted(db: Db) {
  return batchCompile(db, ({ records, items }) => {
    const changes = records.filter((r: BatchRecordView) => r.source === 'user').flatMap((r) => FACTS.filter(([needle]) => r.text.includes(needle)).map(([needle, gist], n) => {
      const id = `${r.record_id}-${n}`;
      const wed = needle === '每周四' && items.find((i) => i.gist.includes('周三晚上去'));
      return wed ? { ...addFrom(records, id, gist, r.text), op: 'supersede', previous: { item_id: wed.item_id, version: wed.version } } : addFrom(records, id, gist, r.text);
    }));
    const kept = items.filter((i) => !changes.some((c) => (c as { previous?: { item_id: string } }).previous?.item_id === i.item_id)).map((i) => i.item_id);
    return { changes, profile: [...kept, ...changes.map((c) => c.id)] };
  });
}

function service(db: Db) {
  return new MemoryService(db, {}, {});
}
const open = (svc: MemoryService, host: string) => svc.sessionOpen({ agent: 'claude-code', host_session_id: host });

/** Run 3: Wednesday (session 1); the correction to Thursday and the gift (session 2), both in session 2's snapshot. */
function run3(db: Db) {
  const svc = service(db);
  const s1 = open(svc, 'h1');
  svc.turnUser({ session_id: s1.session_id, text: '我每周三晚上去 Blue Heron 攀岩' });
  svc.turnUser({ session_id: s1.session_id, text: '我喝咖啡只喝燕麦拿铁' });
  compileScripted(db);
  const first = latestSnapshot(db)!.snapshot_id;
  const s2 = open(svc, 'h2');
  svc.turnUser({ session_id: s2.session_id, text: '更正：攀岩改到每周四晚上了' });
  // No secrecy phrase here: since M-fix-17 a 先别告诉任何人 gift is private and never reaches the profile, and this
  // test needs the gift in session 2's snapshot to check that forgetting removes it.
  svc.turnUser({ session_id: s2.session_id, text: '我要给 Mira 买一把 Zorblat 小提琴当生日礼物' });
  compileScripted(db);
  const gift = db.prepare(`SELECT record_id FROM records WHERE content LIKE '%Zorblat%'`).get() as { record_id: string };
  return { svc, first, gift };
}

describe('M-fix-12: the run-3 sequence', () => {
  test('after forgetting the gift, a new session gets Thursday, no Wednesday, no gift (a render, not the snapshot)', async () => {
    const { db, path } = freshStore();
    const { svc, first, gift } = run3(db);
    assert.match(latestSnapshot(db)!.content, /周四[\s\S]*Zorblat|Zorblat[\s\S]*周四/, 'session 2 snapshot holds Thursday and the gift');

    const r = forgetRecords(db, [gift.record_id]);
    assert.ok(r.snapshotsDropped >= 1);
    assert.equal(latestSnapshot(db)?.snapshot_id, first, 'only the stale Wednesday snapshot is left');

    const next = open(svc, 'h3');
    assert.match(next.context, /周四/);
    assert.doesNotMatch(next.context, /每周三/);
    assert.doesNotMatch(next.context, /Zorblat|小提琴/);
    const row = db.prepare('SELECT snapshot_id, profile_items FROM v2_sessions ORDER BY rowid DESC LIMIT 1').get() as { snapshot_id: string | null; profile_items: string };
    assert.equal(row.snapshot_id, null, 'a render, not the old snapshot');
    assert.ok((JSON.parse(row.profile_items) as string[]).length >= 2);

    // inspect profile says what a new session gets.
    db.close();
    let out = '';
    await runCli(['--db', path, 'inspect', 'profile'], { out: (t) => void (out += t), err: (t) => void (out += t), confirm: async () => false, env: {} });
    assert.match(out, /deterministic render/i);
    assert.match(out, /周四/);
    assert.doesNotMatch(out, /每周三/);
  });

  test('the next compile writes a snapshot again, and new sessions use it', () => {
    const { db } = freshStore();
    const { svc, gift } = run3(db);
    forgetRecords(db, [gift.record_id]);
    const s = open(svc, 'h3');
    svc.turnUser({ session_id: s.session_id, text: '我最近在学吉他' });
    assert.ok(compileScripted(db)?.snapshot_id);
    const next = open(svc, 'h4');
    assert.match(next.context, /周四/);
    assert.match(next.context, /吉他/);
    const row = db.prepare('SELECT snapshot_id FROM v2_sessions ORDER BY rowid DESC LIMIT 1').get() as { snapshot_id: string | null };
    assert.equal(row.snapshot_id, latestSnapshot(db)!.snapshot_id);
  });
});

describe('M-fix-12: when the snapshot counts as stale', () => {
  test('the flag is clear but an item in the snapshot was superseded → render', () => {
    const { db } = freshStore();
    run3(db);
    // Simulate an old snapshot that still holds the superseded Wednesday item, with the flag cleared.
    const wed = db.prepare("SELECT item_id FROM items WHERE gist LIKE '%周三%'").get() as { item_id: string };
    saveSnapshot(db, 'MODEL: 用户每周三晚上去 Blue Heron 攀岩', [wed.item_id], 10);
    db.prepare("DELETE FROM flags WHERE name = 'profile_dirty'").run();
    const p = frozenProfile(db);
    assert.equal(p.snapshot_id, null);
    assert.match(p.profile, /周四/);
    assert.doesNotMatch(p.profile, /周三/);
  });

  test('control: a valid snapshot is used as it is', () => {
    const { db } = freshStore();
    run3(db);
    const snap = latestSnapshot(db)!;
    const p = frozenProfile(db);
    assert.equal(p.snapshot_id, snap.snapshot_id);
    assert.equal(p.profile, snap.content);
  });

  test('a rollover inside the service turn freezes the same way (render when stale)', () => {
    const { db } = freshStore();
    const { svc, gift } = run3(db);
    forgetRecords(db, [gift.record_id]);
    const s = open(svc, 'h3');
    svc.turnUser({ session_id: s.session_id, text: '你好' });
    const before = (db.prepare('SELECT count(*) n FROM v2_sessions').get() as { n: number }).n;
    svc.turnUser({ session_id: s.session_id, text: '换个话题，周末去哪' });
    assert.equal((db.prepare('SELECT count(*) n FROM v2_sessions').get() as { n: number }).n, before + 1, 'rolled over');
    const row = db.prepare('SELECT snapshot_id, profile FROM v2_sessions ORDER BY rowid DESC LIMIT 1').get() as { snapshot_id: string | null; profile: string };
    assert.equal(row.snapshot_id, null);
    assert.match(row.profile, /周四/);
    assert.doesNotMatch(row.profile, /每周三|Zorblat/);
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

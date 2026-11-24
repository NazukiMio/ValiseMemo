import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  addEvidence, addStaging, appendRecord, compile, createItem, evidenceOf, forgetRecords, frozenProfile,
  getFlag, getItem, getRecord, latestSnapshot, PENDING_REWRITE, PROFILE_DIRTY,
  type Db, type ModelClient, type ModelRequest, type ModelLocation,
} from '../../src/index.ts';
import { freshStore } from '../helpers.ts';

const config = (model_location: ModelLocation) => ({ privacy_mode: 'strict' as const, model_location });

function user(db: Db, session_id: string, content: string, sensitive = false) {
  return appendRecord(db, { session_id, role: 'user', source: 'user', content, sensitivity: sensitive ? 'sensitive' : 'normal' });
}

function stub(fact?: { needle: string; gist: string }): ModelClient & { calls: ModelRequest[] } {
  const calls: ModelRequest[] = [];
  return {
    calls,
    async complete(req) {
      calls.push(req);
      switch (req.task) {
        case 'extract': {
          const line = [...req.user.matchAll(/^\[(r\d+)\] user\/user: (.*)$/gm)].find((m) => fact && m[2]!.includes(fact.needle));
          return { candidates: line && fact ? [{
            partition: 'user', kind: 'fact', gist: fact.gist, importance: 3, evidence: [line[1]], source: 'user_stated',
          }] : [] };
        }
        case 'merge': return { relation: 'unrelated', target: null };
        case 'profile': return { profile: [...req.user.matchAll(/^\[[a-z]+, \d\] (.*)$/gm)].map((m) => m[1]).join('\n') };
        case 'rewrite': return { gist: req.user.includes('木刻工作坊') ? '用户参加木刻工作坊' : '用户在排练室练习单簧管' };
      }
    },
  };
}

function assertAbsent(calls: ModelRequest[], ...markers: string[]) {
  for (const { task, system, user } of calls) {
    for (const marker of markers) assert.ok(!system.includes(marker) && !user.includes(marker), `${task} contains ${marker}`);
  }
}

function stagedCompiled(db: Db, id: string): number {
  return (db.prepare('SELECT compiled FROM staging WHERE staging_id = ?').get(id) as { compiled: number }).compiled;
}

function storedFact(db: Db, gist: string, evidence: string[], importance: 1 | 4 = 4) {
  return createItem(db, { partition: 'user', kind: 'fact', source_type: 'user_stated', gist, importance, evidence });
}

test('strict cloud defers marked staging and still compiles ordinary facts and directives; local resumes it', async () => {
  const { db, session } = freshStore();
  const marked = user(db, session, '以后提醒我查看绯云档案。', true);
  const markedStage = addStaging(db, marked.record_id, marked.content);
  const ordinary = user(db, session, '以后回答先给结论。');
  const ordinaryStage = addStaging(db, ordinary.record_id, ordinary.content);
  user(db, session, '我每周去陶艺工作室上釉。');

  const cloud = stub({ needle: '陶艺工作室', gist: '用户每周去陶艺工作室上釉' });
  const result = await compile(db, cloud, { config: config('cloud') });
  assertAbsent(cloud.calls, '绯云档案');
  const extract = cloud.calls.find((req) => req.task === 'extract')!;
  assert.match(extract.user, /- \[r\d+\] 以后回答先给结论/);
  assert.match(extract.user, /陶艺工作室/);
  assert.equal(result.created, 2);
  assert.equal(result.fallbacks, 1);
  assert.equal(stagedCompiled(db, markedStage), 0);
  assert.equal(stagedCompiled(db, ordinaryStage), 1);
  assert.equal(getRecord(db, marked.record_id)?.content, marked.content);
  assert.equal(db.prepare("SELECT 1 FROM items WHERE gist LIKE '%绯云档案%'").get(), undefined);

  // A previously stored item citing the record must not consume its pending staging row.
  storedFact(db, '用户安排了查档时间', [marked.record_id]);
  user(db, session, '我周三会到图书馆还书。');
  const secondCloud = stub();
  await compile(db, secondCloud, { config: config('cloud') });
  assertAbsent(secondCloud.calls, '绯云档案');
  assert.equal(stagedCompiled(db, markedStage), 0);

  const local = stub();
  user(db, session, '我打算在周日去公园。');
  const next = await compile(db, local, { config: config('local') });
  assert.equal(next.fallbacks, 1);
  assert.equal(stagedCompiled(db, markedStage), 1);
  assert.match(local.calls.find((req) => req.task === 'profile')!.user, /绯云档案/);
});

test('strict local can include marked staging in both extract sections and deterministic fallback', async () => {
  const { db, session } = freshStore();
  const marked = user(db, session, '以后提醒我查看绯云档案。', true);
  const stage = addStaging(db, marked.record_id, marked.content);

  const local = stub();
  const result = await compile(db, local, { config: config('local') });
  const extract = local.calls.find((req) => req.task === 'extract')!;
  assert.match(extract.user, /- \[r1\] 以后提醒我查看绯云档案/);
  assert.match(extract.user, /\[r1\] user\/user: 以后提醒我查看绯云档案/);
  assert.equal(result.fallbacks, 1);
  assert.equal(stagedCompiled(db, stage), 1);
});

test('strict cloud skips a marked forget rewrite and drains the next entry; local can resume the marked rewrite', async () => {
  const { db, session } = freshStore();
  const removed = user(db, session, '我把纸质乐谱遗落在绿桥车站。');
  const surviving = user(db, session, '我在雾松排练室练习单簧管。', true);
  const protectedItem = storedFact(db, '用户在雾松排练室练习单簧管，纸质乐谱遗落在绿桥车站', [removed.record_id, surviving.record_id]);
  const removedOrdinary = user(db, session, '我周六会带黄色帆布包。');
  const survivingOrdinary = user(db, session, '我参加木刻工作坊。');
  const ordinaryItem = storedFact(db, '用户参加木刻工作坊，会带黄色帆布包', [removedOrdinary.record_id, survivingOrdinary.record_id]);

  forgetRecords(db, [removed.record_id]);
  forgetRecords(db, [removedOrdinary.record_id]);
  assert.equal(getItem(db, protectedItem.item_id)?.gist, PENDING_REWRITE);
  assert.equal(getItem(db, ordinaryItem.item_id)?.gist, PENDING_REWRITE);

  const cloud = stub();
  const result = await compile(db, cloud, { config: config('cloud') });
  assertAbsent(cloud.calls, '雾松排练室');
  assert.equal(result.rewritten, 1);
  const rewrites = cloud.calls.filter((req) => req.task === 'rewrite');
  assert.equal(rewrites.length, 1);
  assert.match(rewrites[0]!.user, /木刻工作坊/);
  assert.equal(getItem(db, protectedItem.item_id)?.gist, PENDING_REWRITE);
  assert.equal(getItem(db, ordinaryItem.item_id)?.gist, '用户参加木刻工作坊');
  assert.deepEqual(db.prepare('SELECT item_id FROM rewrite_queue').all().map((row) => row.item_id), [protectedItem.item_id]);
  assert.equal(getRecord(db, surviving.record_id)?.content, surviving.content);

  const local = stub();
  const next = await compile(db, local, { config: config('local') });
  assert.equal(next.rewritten, 1);
  assert.match(local.calls.find((req) => req.task === 'rewrite')!.user, /雾松排练室/);
  assert.equal(getItem(db, protectedItem.item_id)?.gist, '用户在排练室练习单簧管');
  assert.equal(db.prepare('SELECT 1 FROM rewrite_queue').get(), undefined);
});

test('strict cloud excludes marked origin, support and context before choosing five merge alternatives', async () => {
  const markers = ['霞羽笔记', '栖虹草稿', '青筠图册', '鹭洲索引', '织岚目录'];
  for (const location of ['cloud', 'local'] as const) {
    const { db, session } = freshStore();
    const ordinary = user(db, session, '我会给社区天文展介绍太阳系。');
    const lowerRank = '用户会给社区天文展介绍太阳系';
    storedFact(db, lowerRank, [ordinary.record_id], 1);
    for (const [n, marker] of markers.entries()) {
      const marked = user(db, session, `我为社区天文展准备了${marker}。`, true);
      const relation = (['origin', 'supports', 'context'] as const)[n % 3]!;
      const item = storedFact(db, `用户为社区天文展准备了${marker}`, [relation === 'origin' ? marked.record_id : ordinary.record_id]);
      if (relation !== 'origin') addEvidence(db, item.item_id, marked.record_id, relation);
      assert.ok(evidenceOf(db, item.item_id).some((e) => e.record_id === marked.record_id && e.relation === relation));
    }
    await compile(db, stub(), { config: config('local') });
    user(db, session, '我会为社区天文展安排观测活动。');

    const client = stub({ needle: '观测活动', gist: '用户会为社区天文展安排观测活动' });
    const result = await compile(db, client, { config: { ...config(location), w_imp: 1, w_ev: 0, w_rel: 0 } });
    assert.equal(result.created, 1);
    const extract = client.calls.find((req) => req.task === 'extract')!;
    assertAbsent([extract], ...markers);
    const merge = client.calls.find((req) => req.task === 'merge')!;
    if (location === 'cloud') {
      assertAbsent(client.calls, ...markers);
      assert.ok(merge.user.includes(lowerRank));
      assert.equal([...merge.user.matchAll(/^\[m\d+\]/gm)].length, 1);
    } else {
      for (const marker of markers) assert.ok(merge.user.includes(marker), marker);
      assert.ok(!merge.user.includes(lowerRank));
      assert.equal([...merge.user.matchAll(/^\[m\d+\]/gm)].length, 5);
    }
  }
});

test('local-to-cloud switch keeps a marked-derived profile rebuild pending and uses the existing fallback', async () => {
  const { db, session } = freshStore();
  const marked = user(db, session, '我的球拍袋贴了玄绒标签。', true);
  const ordinary = user(db, session, '我每周日去打羽毛球。');
  const oldGist = '用户每周日去打羽毛球，球拍袋贴了玄绒标签';
  const initial = stub({ needle: '打羽毛球', gist: oldGist });
  await compile(db, initial, { config: config('local') });
  const old = db.prepare('SELECT item_id, visibility FROM items WHERE gist = ?').get(oldGist) as { item_id: string; visibility: string };
  assert.equal(old.visibility, 'open');
  assert.deepEqual(evidenceOf(db, old.item_id).map(({ record_id, relation }) => [record_id, relation]).sort(), [
    [ordinary.record_id, 'origin'], [marked.record_id, 'context'],
  ].sort());
  assert.match(initial.calls.find((req) => req.task === 'profile')!.user, /玄绒标签/);
  const snapshot = latestSnapshot(db)!.snapshot_id;

  user(db, session, '我周五去海边灯塔散步。');
  const cloud = stub({ needle: '海边灯塔', gist: '用户周五去海边灯塔散步' });
  const result = await compile(db, cloud, { config: config('cloud') });
  assertAbsent(cloud.calls, '玄绒标签');
  assert.equal(result.created, 1);
  assert.equal(result.profileWritten, false);
  assert.ok(!cloud.calls.some((req) => req.task === 'profile'));
  assert.equal(latestSnapshot(db)?.snapshot_id, snapshot);
  assert.equal(getFlag(db, PROFILE_DIRTY), '1');

  const fallback = frozenProfile(db);
  assert.equal(fallback.snapshot_id, null);
  assert.match(fallback.profile, /海边灯塔/);
  assert.match(fallback.profile, /玄绒标签/);
  const local = stub();
  const rebuilt = await compile(db, local, { config: config('local') });
  assert.equal(rebuilt.profileWritten, true);
  assert.match(local.calls.find((req) => req.task === 'profile')!.user, /玄绒标签/);
  assert.equal(getFlag(db, PROFILE_DIRTY), undefined);
});

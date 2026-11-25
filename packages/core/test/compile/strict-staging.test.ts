// Strict mode with a cloud model: records the user marked sensitive (and items derived from them) never reach the
// request; their staged directives and forget rewrites wait for a local batch. RETIRE-1 ported these cases from the v1
// extract/merge/rewrite/profile calls onto the one batch request. Scripted replies only; all content is invented.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyExperienceBatch, prepareExperienceBatch, type PreparedExperienceBatch } from '../../src/compile/experience.ts';
import { type ModelLocation } from '../../src/retrieve/config.ts';
import { type Db } from '../../src/store/db.ts';
import { forgetRecords } from '../../src/store/forget.ts';
import { addEvidence, createItem, getItem, PENDING_REWRITE } from '../../src/store/items.ts';
import { addStaging, appendRecord, getRecord } from '../../src/store/records.ts';
import { addFrom, fallbackRows, freshStore, type BatchRecordView } from '../helpers.ts';

const config = (model_location: ModelLocation) => ({ privacy_mode: 'strict' as const, model_location });

function user(db: Db, session_id: string, content: string, sensitive = false) {
  return appendRecord(db, { session_id, role: 'user', source: 'user', content, sensitivity: sensitive ? 'sensitive' : 'normal' });
}

function stagedCompiled(db: Db, id: string): number {
  return (db.prepare('SELECT compiled FROM staging WHERE staging_id = ?').get(id) as { compiled: number }).compiled;
}

function storedFact(db: Db, gist: string, evidence: string[], importance: 1 | 4 = 4) {
  return createItem(db, { partition: 'user', kind: 'fact', source_type: 'user_stated', gist, importance, evidence });
}

const recordsOf = (work: PreparedExperienceBatch) => (JSON.parse(work.request.user) as { records: BatchRecordView[] }).records;

function assertAbsent(work: PreparedExperienceBatch, ...markers: string[]) {
  for (const marker of markers) assert.ok(!work.request.system.includes(marker) && !work.request.user.includes(marker), `request contains ${marker}`);
}

test('strict cloud defers marked staging and still compiles ordinary facts and directives; local resumes it', () => {
  const { db, session } = freshStore();
  const marked = user(db, session, '以后提醒我查看绯云档案。', true);
  const markedStage = addStaging(db, marked.record_id, marked.content);
  const ordinary = user(db, session, '以后回答先给结论。');
  const ordinaryStage = addStaging(db, ordinary.record_id, ordinary.content);
  user(db, session, '我每周去陶艺工作室上釉。');

  const cloud = prepareExperienceBatch(db, { config: config('cloud') })!;
  assertAbsent(cloud, '绯云档案');
  assert.match(cloud.request.user, /以后回答先给结论/);
  assert.match(cloud.request.user, /陶艺工作室/);
  const result = applyExperienceBatch(db, cloud, { changes: [addFrom(recordsOf(cloud), 'a', '用户每周去陶艺工作室上釉', '我每周去陶艺工作室上釉')] });
  assert.equal(result.created.length, 2, 'the fact and the deterministic directive');
  assert.equal(result.faithful.directive_fallbacks, 1);
  assert.equal(stagedCompiled(db, markedStage), 0);
  assert.equal(stagedCompiled(db, ordinaryStage), 1);
  assert.equal(getRecord(db, marked.record_id)?.content, marked.content);
  assert.equal(db.prepare("SELECT 1 FROM items WHERE gist LIKE '%绯云档案%'").get(), undefined);

  // A previously stored item citing the record must not consume its pending staging row.
  storedFact(db, '用户安排了查档时间', [marked.record_id]);
  user(db, session, '我周三会到图书馆还书。');
  const second = prepareExperienceBatch(db, { config: config('cloud') })!;
  assertAbsent(second, '绯云档案');
  applyExperienceBatch(db, second, { changes: [] });
  assert.equal(stagedCompiled(db, markedStage), 0);

  user(db, session, '我打算在周日去公园。');
  const local = prepareExperienceBatch(db, { config: config('local') })!;
  assert.match(local.request.user, /绯云档案/);
  const next = applyExperienceBatch(db, local, { changes: [] });
  assert.equal(next.faithful.directive_fallbacks, 1);
  assert.equal(stagedCompiled(db, markedStage), 1);
  assert.ok(db.prepare("SELECT 1 FROM items WHERE gist LIKE '%绯云档案%' AND kind = 'directive'").get());
});

test('strict local includes marked staging in the request and in the deterministic fallback', () => {
  const { db, session } = freshStore();
  const marked = user(db, session, '以后提醒我查看绯云档案。', true);
  const stage = addStaging(db, marked.record_id, marked.content);
  const local = prepareExperienceBatch(db, { config: config('local') })!;
  assert.match(local.request.user, /以后提醒我查看绯云档案/);
  const result = applyExperienceBatch(db, local, { changes: [] });
  assert.equal(result.faithful.directive_fallbacks, 1);
  assert.equal(stagedCompiled(db, stage), 1);
});

test('strict cloud skips a marked forget rewrite and drains the next entry; local can resume the marked rewrite', () => {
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

  const cloud = prepareExperienceBatch(db, { config: config('cloud') })!;
  assertAbsent(cloud, '雾松排练室');
  assert.deepEqual(cloud.rewrites.map((job) => job.item_id), [ordinaryItem.item_id]);
  applyExperienceBatch(db, cloud, { changes: [], rewrites: [{ item_id: ordinaryItem.item_id, version: cloud.rewrites[0]!.version, disposition: 'replace',
    gist: '用户参加木刻工作坊', evidence: [{ record_id: survivingOrdinary.record_id, quote: '我参加木刻工作坊' }] }] });
  assert.equal(getItem(db, protectedItem.item_id)?.gist, PENDING_REWRITE);
  assert.equal(getItem(db, ordinaryItem.item_id)?.gist, '用户参加木刻工作坊');
  assert.deepEqual(db.prepare('SELECT item_id FROM rewrite_queue').all().map((row) => row.item_id), [protectedItem.item_id]);
  assert.equal(getRecord(db, surviving.record_id)?.content, surviving.content);

  const local = prepareExperienceBatch(db, { config: config('local') })!;
  assert.deepEqual(local.rewrites.map((job) => job.item_id), [protectedItem.item_id]);
  assert.match(local.request.user, /雾松排练室/);
  applyExperienceBatch(db, local, { changes: [], rewrites: [{ item_id: protectedItem.item_id, version: local.rewrites[0]!.version, disposition: 'replace',
    gist: '用户在排练室练习单簧管', evidence: [{ record_id: surviving.record_id, quote: '我在雾松排练室练习单簧管' }] }] });
  assert.equal(getItem(db, protectedItem.item_id)?.gist, '用户在排练室练习单簧管');
  assert.equal(db.prepare('SELECT 1 FROM rewrite_queue').get(), undefined);
});

test('strict cloud excludes items with a marked origin, support or context from the request items; local includes them', () => {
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
    }
    applyExperienceBatch(db, prepareExperienceBatch(db, { config: config('local') })!, { changes: [] });
    user(db, session, '我会为社区天文展安排观测活动。');

    const work = prepareExperienceBatch(db, { config: config(location) })!;
    const itemGists = work.items.map((i) => i.gist).join('\n');
    if (location === 'cloud') {
      assertAbsent(work, ...markers);
      assert.ok(itemGists.includes(lowerRank));
    } else {
      for (const marker of markers) assert.ok(itemGists.includes(marker), marker);
    }
    const result = applyExperienceBatch(db, work, { changes: [addFrom(recordsOf(work), 'a', '用户会为社区天文展安排观测活动', '我会为社区天文展安排观测活动')] });
    assert.equal(result.created.length, 1);
  }
});

// v1 kept the old snapshot pending when a cloud run could not see a marked-derived profile item. On the batch path the
// privacy half is the same (the item never reaches the cloud request and a reply cannot pick it); see RETIRE-1 report.
test('local-to-cloud switch: a marked-derived item stays out of the cloud request and a cloud profile cannot pick it', () => {
  const { db, session } = freshStore();
  const marked = user(db, session, '我的球拍袋贴了玄绒标签。', true);
  const ordinary = user(db, session, '我每周日去打羽毛球。');
  const old = storedFact(db, '用户每周日去打羽毛球，球拍袋贴了玄绒标签', [ordinary.record_id]);
  addEvidence(db, old.item_id, marked.record_id, 'context');
  applyExperienceBatch(db, prepareExperienceBatch(db, { config: config('local') })!, { changes: [], profile: [old.item_id] });

  user(db, session, '我周五去海边灯塔散步。');
  const cloud = prepareExperienceBatch(db, { config: config('cloud') })!;
  assertAbsent(cloud, '玄绒标签');
  const result = applyExperienceBatch(db, cloud, { changes: [addFrom(recordsOf(cloud), 'a', '用户周五去海边灯塔散步', '我周五去海边灯塔散步')], profile: [old.item_id, 'a'] });
  assert.equal(result.created.length, 1);
  assert.ok(fallbackRows(db).some((f) => f.rule === 'profile_id_dropped' && f.clause === 'profile: unknown'));
});

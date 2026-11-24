import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  compile, createItem, forgetGeneration, forgetItem, forgetRecords, latestSnapshot, openStore, PROFILE_DIRTY, runCli,
  saveSnapshot, sessionStart, setFlag, setStatus, turn, type Db, type TurnResult,
} from '../../src/index.ts';
import { freshStore, userSays } from '../helpers.ts';

const forgotten = '我最近在学银纹小提琴';
const safe = '我每天早上喝燕麦拿铁';
const newFact = '我的登山杖长度是九十厘米';
const question = '登山杖的长度应该怎么选？';

function addFact(db: Db, sessionId: string, gist: string) {
  const record = userSays(db, sessionId, gist);
  const item = createItem(db, {
    partition: 'user', kind: 'fact', gist, importance: 3, source_type: 'user_stated', evidence: [record.record_id],
  });
  return { item, record };
}

function assertTurnSaved(db: Db, result: TurnResult, snapshotId: string | null) {
  const row = db.prepare(
    'SELECT i.session_id, i.snapshot_id, r.record_id, r.content FROM injections i JOIN records r ON r.record_id = i.record_id WHERE i.injection_id = ?',
  ).get(result.injection_id);
  assert.ok(row, 'the user record and its injection were committed');
  assert.equal(row.session_id, result.session_id);
  assert.equal(row.record_id, result.record.record_id);
  assert.equal(row.content, result.record.content);
  assert.equal(row.snapshot_id, snapshotId);
}

for (const hasSnapshot of [true, false]) {
  test('a cross-connection forget refreshes an active ' + (hasSnapshot ? 'model snapshot' : 'deterministic profile'), async () => {
    const { db, path, session } = freshStore();
    const toForget = addFact(db, session, forgotten);
    const keep = addFact(db, session, safe);
    const snapshot = hasSnapshot
      ? saveSnapshot(db, [forgotten, safe].join('。'), [toForget.item.item_id, keep.item.item_id], 40)
      : null;
    const active = sessionStart(db);
    assert.equal(active.snapshot_id, snapshot);
    assert.match(active.profile, /银纹小提琴/);
    assert.match(active.profile, /燕麦拿铁/);

    const later = addFact(db, active.session_id, newFact);
    const before = await turn(db, { ...active, text: question });
    assert.equal(before.profile, null);
    assert.match(before.rendered, /登山杖长度是九十厘米/);
    const handle = before.handles.handleOf(later.item.item_id);
    assert.ok(handle);

    const other = openStore(path);
    try {
      const change = hasSnapshot
        ? forgetRecords(other, [toForget.record.record_id])
        : forgetItem(other, toForget.item.item_id);
      assert.equal(change.itemsDeleted, 1);
      assert.equal(change.snapshotsDropped, Number(hasSnapshot));
    } finally {
      other.close();
    }

    const next = await turn(db, { ...active, text: '想再问问登山杖的长度。' });
    assert.equal(next.session_id, active.session_id);
    assert.equal(next.rolledOver, null);
    assert.equal(next.handles, before.handles);
    assert.equal(next.handles.handleOf(later.item.item_id), handle);
    assert.ok(next.profile);
    assert.equal(next.profile.snapshot_id, null);
    assert.equal(next.profile.profileForgetGeneration, active.profileForgetGeneration + 1);
    assert.deepEqual(new Set(next.profile.profileItemIds), new Set([keep.item.item_id, later.item.item_id]));
    assert.match(next.profile.profile, /燕麦拿铁/);
    assert.match(next.profile.profile, /登山杖长度是九十厘米/);
    assert.doesNotMatch(next.profile.profile, /银纹小提琴/);
    assert.doesNotMatch(next.rendered, /银纹小提琴|登山杖长度是九十厘米/, 'recall uses the refreshed profile exclusions');
    assertTurnSaved(db, next, null);

    const following = await turn(db, { ...active, ...next.profile, text: '午饭吃什么？' });
    assert.equal(following.profile, null, 'the refreshed profile is now frozen');
    assertTurnSaved(db, following, null);
  });
}

test('an absent carried snapshot is replaced even without a forget generation change', async () => {
  const { db, path, session } = freshStore();
  const keep = addFact(db, session, safe);
  const original = saveSnapshot(db, 'MODEL: ' + safe, [keep.item.item_id], 20);
  const active = sessionStart(db);
  assert.equal(active.snapshot_id, original);
  const other = openStore(path);
  let replacement: string;
  try {
    other.prepare('DELETE FROM profile_snapshots WHERE snapshot_id = ?').run(original);
    replacement = saveSnapshot(other, 'MODEL UPDATED: ' + safe, [keep.item.item_id], 20);
    assert.equal(forgetGeneration(other), active.profileForgetGeneration);
  } finally {
    other.close();
  }

  const next = await turn(db, { ...active, text: '早餐配什么咖啡？' });
  assert.equal(next.session_id, active.session_id);
  assert.equal(next.profile?.snapshot_id, replacement);
  assert.match(next.profile?.profile ?? '', /MODEL UPDATED:.*燕麦拿铁/);
  assertTurnSaved(db, next, replacement);
});


test('a forget committed during a catch-up compile is visible to the same turn', async () => {
  const { db, path, session } = freshStore();
  const toForget = addFact(db, session, forgotten);
  const keep = addFact(db, session, safe);
  saveSnapshot(db, [forgotten, safe].join('。'), [toForget.item.item_id, keep.item.item_id], 40);
  const active = sessionStart(db);
  const other = openStore(path);
  let deleted = 0;
  try {
    const next = await turn(db, { ...active, text: '午饭吃什么？' }, {
      compiler: {
        async complete(request) {
          assert.equal(request.task, 'extract');
          deleted = forgetRecords(other, [toForget.record.record_id]).itemsDeleted;
          return { candidates: [] };
        },
      },
    });
    assert.equal(deleted, 1);
    assert.equal(next.session_id, active.session_id);
    assert.match(next.profile?.profile ?? '', /燕麦拿铁/);
    assert.doesNotMatch(next.profile?.profile ?? '', /银纹小提琴/);
    assertTurnSaved(db, next, null);
  } finally {
    other.close();
  }
});

for (const tier of ['private', 'sealed']) {
  test('the tier command removes a ' + tier + ' fact from the active system profile', async () => {
    const { db, path, session } = freshStore();
    const restricted = addFact(db, session, forgotten);
    const keep = addFact(db, session, safe);
    saveSnapshot(db, [forgotten, safe].join('。'), [restricted.item.item_id, keep.item.item_id], 40);
    const active = sessionStart(db);
    assert.match(active.profile, /银纹小提琴/);
    assert.equal(await runCli(['--db', path, 'tier', restricted.item.item_id, tier], { out() {} }), 0);
    assert.equal(forgetGeneration(db), active.profileForgetGeneration);

    const next = await turn(db, { ...active, text: '下午有空，适合去哪散步？' });
    assert.equal(next.session_id, active.session_id);
    assert.ok(next.profile);
    assert.deepEqual(next.profile.profileItemIds, [keep.item.item_id]);
    assert.match(next.profile.profile, /燕麦拿铁/);
    assert.doesNotMatch(next.profile.profile, /银纹小提琴/);
    assert.doesNotMatch(next.rendered, /银纹小提琴/);
    assertTurnSaved(db, next, null);
  });
}

test('an ordinary compile that writes a new snapshot leaves the active profile frozen', async () => {
  const { db, path, session } = freshStore();
  const keep = addFact(db, session, safe);
  const snapshot = saveSnapshot(db, safe, [keep.item.item_id], 20);
  const active = sessionStart(db);
  const other = openStore(path);
  try {
    addFact(other, active.session_id, newFact);
    setStatus(other, keep.item.item_id, 'superseded', 'compiler');
    setFlag(other, PROFILE_DIRTY, '1');
    const compiled = await compile(other, {
      async complete(request) {
        if (request.task === 'extract') return { candidates: [] };
        assert.equal(request.task, 'profile');
        return { profile: newFact };
      },
    });
    assert.equal(compiled.profileWritten, true);
    assert.notEqual(latestSnapshot(other)?.snapshot_id, snapshot);
  } finally {
    other.close();
  }

  const next = await turn(db, { ...active, text: question });
  assert.equal(next.profile, null);
  assert.match(next.rendered, /登山杖长度是九十厘米/, 'an item added to the latest snapshot is still recalled in the active session');
  assertTurnSaved(db, next, snapshot);
});

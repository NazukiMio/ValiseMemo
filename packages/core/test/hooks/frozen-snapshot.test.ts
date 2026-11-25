// The session's frozen profile (fix21), on the service (RETIRE-1: ported from the v1 `turn()` hook onto
// MemoryService `#frozen`). A forget from another connection refreshes it on the next turn; the tier command removes a
// restricted fact; an ordinary compile that writes a new snapshot leaves it frozen. Invented content.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { applyExperienceBatch, prepareExperienceBatch } from '../../src/compile/experience.ts';
import { PROFILE_DIRTY } from '../../src/compile/profile.ts';
import { runCli } from '../../src/control/cli.ts';
import { MemoryService, type TurnContextResult } from '../../src/service/api.ts';
import { openStore, setFlag, type Db } from '../../src/store/db.ts';
import { forgetGeneration, forgetItem, forgetRecords } from '../../src/store/forget.ts';
import { latestSnapshot, saveSnapshot } from '../../src/store/injections.ts';
import { createItem, setStatus } from '../../src/store/items.ts';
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

interface Frozen { session_id: string; snapshot_id: string | null; profile: string; profile_items: string; handles: string; generation: number }
const frozen = (db: Db, handle: string) => db.prepare('SELECT * FROM v2_sessions WHERE handle = ?').get(handle) as unknown as Frozen;

function assertTurnSaved(db: Db, result: TurnContextResult, sessionId: string, text: string, snapshotId: string | null) {
  const row = db.prepare(
    'SELECT i.session_id, i.snapshot_id, r.content FROM injections i JOIN records r ON r.record_id = i.record_id WHERE i.injection_id = ?',
  ).get(result.injection_id) as { session_id: string; snapshot_id: string | null; content: string } | undefined;
  assert.ok(row, 'the user record and its injection were committed');
  assert.equal(row.session_id, sessionId);
  assert.equal(row.content, text);
  assert.equal(row.snapshot_id, snapshotId);
}

function openActive(db: Db) {
  const svc = new MemoryService(db, {}, {});
  const s = svc.sessionOpen({ agent: 'claude-code', host_session_id: 'h' });
  return { svc, handle: s.session_id, context: s.context };
}

for (const hasSnapshot of [true, false]) {
  test('a cross-connection forget refreshes an active ' + (hasSnapshot ? 'model snapshot' : 'deterministic profile'), () => {
    const { db, path, session } = freshStore();
    const toForget = addFact(db, session, forgotten);
    const keep = addFact(db, session, safe);
    const snapshot = hasSnapshot
      ? saveSnapshot(db, [forgotten, safe].join('。'), [toForget.item.item_id, keep.item.item_id], 40)
      : null;
    const { svc, handle, context } = openActive(db);
    const active = frozen(db, handle);
    assert.equal(active.snapshot_id, snapshot);
    assert.match(context, /银纹小提琴/);
    assert.match(context, /燕麦拿铁/);

    const later = addFact(db, active.session_id, newFact);
    const before = svc.turnUser({ session_id: handle, text: question });
    assert.match(before.context, /登山杖长度是九十厘米/);
    const handlesBefore = JSON.parse(frozen(db, handle).handles) as string[];
    assert.ok(handlesBefore.includes(later.item.item_id));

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

    const text = '想再问问登山杖的长度。';
    const next = svc.turnUser({ session_id: handle, text });
    const after = frozen(db, handle);
    assert.equal(after.session_id, active.session_id, 'no rollover');
    assert.equal(JSON.parse(after.handles).indexOf(later.item.item_id), handlesBefore.indexOf(later.item.item_id), 'handles kept');
    assert.equal(after.snapshot_id, null);
    assert.equal(after.generation, active.generation + 1);
    assert.deepEqual(new Set(JSON.parse(after.profile_items)), new Set([keep.item.item_id, later.item.item_id]));
    assert.match(after.profile, /燕麦拿铁/);
    assert.match(after.profile, /登山杖长度是九十厘米/);
    assert.doesNotMatch(after.profile, /银纹小提琴/);
    assert.doesNotMatch(next.context, /银纹小提琴|登山杖长度是九十厘米/, 'recall uses the refreshed profile exclusions');
    assertTurnSaved(db, next, active.session_id, text, null);

    const following = svc.turnUser({ session_id: handle, text: '午饭吃什么？' });
    assert.equal(frozen(db, handle).profile, after.profile, 'the refreshed profile is now frozen');
    assertTurnSaved(db, following, active.session_id, '午饭吃什么？', null);
  });
}

// v1 swapped in a replacement when a carried snapshot id had been deleted elsewhere. On the service the only code that
// deletes a snapshot is forget (store/forget.ts), which bumps the generation, and the v2_forget triggers clear every
// session's carried snapshot in the same transaction: a session row can never point at a deleted snapshot.
test('a forget that drops the carried snapshot clears it on every session row in the same transaction', () => {
  const { db, path, session } = freshStore();
  const toForget = addFact(db, session, forgotten);
  const keep = addFact(db, session, safe);
  const original = saveSnapshot(db, [forgotten, safe].join('。'), [toForget.item.item_id, keep.item.item_id], 40);
  const { svc, handle } = openActive(db);
  assert.equal(frozen(db, handle).snapshot_id, original);
  const other = openStore(path);
  try {
    assert.equal(forgetRecords(other, [toForget.record.record_id]).snapshotsDropped, 1);
    const row = other.prepare('SELECT snapshot_id, generation FROM v2_sessions WHERE handle = ?').get(handle) as { snapshot_id: string | null; generation: number };
    assert.deepEqual([row.snapshot_id, row.generation], [null, -1]);
  } finally {
    other.close();
  }
  const text = '早餐配什么咖啡？';
  const next = svc.turnUser({ session_id: handle, text });
  assertTurnSaved(db, next, frozen(db, handle).session_id, text, null);
});

for (const tier of ['private', 'sealed']) {
  test('the tier command removes a ' + tier + ' fact from the active system profile', async () => {
    const { db, path, session } = freshStore();
    const restricted = addFact(db, session, forgotten);
    const keep = addFact(db, session, safe);
    saveSnapshot(db, [forgotten, safe].join('。'), [restricted.item.item_id, keep.item.item_id], 40);
    const { svc, handle, context } = openActive(db);
    assert.match(context, /银纹小提琴/);
    const active = frozen(db, handle);
    assert.equal(await runCli(['--db', path, 'tier', restricted.item.item_id, tier], { out() {} }), 0);

    const text = '下午有空，适合去哪散步？';
    const next = svc.turnUser({ session_id: handle, text });
    const after = frozen(db, handle);
    assert.equal(after.session_id, active.session_id);
    assert.deepEqual(JSON.parse(after.profile_items), [keep.item.item_id]);
    assert.match(after.profile, /燕麦拿铁/);
    assert.doesNotMatch(after.profile, /银纹小提琴/);
    assert.doesNotMatch(next.context, /银纹小提琴/);
    assertTurnSaved(db, next, active.session_id, text, null);
  });
}

test('an ordinary compile that writes a new snapshot leaves the active profile frozen', () => {
  const { db, path, session } = freshStore();
  const keep = addFact(db, session, safe);
  const snapshot = saveSnapshot(db, safe, [keep.item.item_id], 20);
  const { svc, handle } = openActive(db);
  const active = frozen(db, handle);
  const other = openStore(path);
  try {
    const added = addFact(other, active.session_id, newFact);
    setStatus(other, keep.item.item_id, 'superseded', 'compiler');
    setFlag(other, PROFILE_DIRTY, '1');
    const result = applyExperienceBatch(other, prepareExperienceBatch(other)!, { changes: [], profile: [added.item.item_id] });
    assert.ok(result.snapshot_id);
    assert.notEqual(latestSnapshot(other)?.snapshot_id, snapshot);
  } finally {
    other.close();
  }

  const next = svc.turnUser({ session_id: handle, text: question });
  assert.equal(frozen(db, handle).snapshot_id, snapshot);
  assert.equal(frozen(db, handle).profile, active.profile);
  assert.match(next.context, /登山杖长度是九十厘米/, 'an item added to the latest snapshot is still recalled in the active session');
  assertTurnSaved(db, next, active.session_id, question, snapshot);
});

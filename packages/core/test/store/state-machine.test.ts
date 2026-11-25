import { test } from 'node:test';
import assert from 'node:assert/strict';
import { auditFor } from '../../src/store/audit.ts';
import {
  createItem, setStatus, canTransition, supersede, discardCandidate, updateItem, addEvidence, markUsed, getItem, initialStatus, isInjectable, IllegalTransition, LockedItem, VersionConflict, type Status,
} from '../../src/store/items.ts';
import { freshStore, userSays } from '../helpers.ts';

const ALL: Status[] = ['candidate', 'tentative', 'confirmed', 'contested', 'superseded', 'archived'];
const ALLOWED = new Set([
  'candidate>tentative', 'candidate>confirmed', 'candidate>archived',
  'tentative>confirmed', 'tentative>superseded', 'tentative>archived',
  'confirmed>contested', 'confirmed>superseded', 'confirmed>archived',
  'contested>confirmed', 'contested>superseded', 'contested>archived',
  'superseded>archived',
  'archived>tentative', 'archived>confirmed',
]);

test('transition table matches 04 §4.5, including archived revive and the superseded shortcut (see M0-fix-2 report)', () => {
  for (const from of ALL) for (const to of ALL) {
    if (from === to) continue;
    assert.equal(canTransition(from, to), ALLOWED.has(`${from}>${to}`), `${from} -> ${to}`);
  }
});

test('every non-archived status can be archived', () => {
  for (const s of ALL) if (s !== 'archived') assert.ok(canTransition(s, 'archived'), s);
});

test('initial status by source type', () => {
  assert.equal(initialStatus('user_stated'), 'confirmed');
  assert.equal(initialStatus('user_confirmed'), 'confirmed');
  assert.equal(initialStatus('assistant_inferred'), 'tentative');
  assert.equal(initialStatus('subagent'), 'tentative');
});

test('injectable statuses', () => {
  assert.deepEqual(ALL.filter(isInjectable), ['tentative', 'confirmed', 'contested']);
});

test('compiler follows the machine; illegal moves throw and change nothing', () => {
  const { db } = freshStore();
  const it = createItem(db, { partition: 'user', kind: 'preference', gist: '喜欢深色主题', source_type: 'assistant_inferred' });
  assert.equal(it.status, 'tentative');
  assert.throws(() => setStatus(db, it.item_id, 'contested', 'compiler'), IllegalTransition);
  assert.equal(getItem(db, it.item_id)!.status, 'tentative');
  setStatus(db, it.item_id, 'confirmed', 'compiler');
  setStatus(db, it.item_id, 'contested', 'compiler');
  setStatus(db, it.item_id, 'confirmed', 'compiler');
  const final = setStatus(db, it.item_id, 'archived', 'compiler');
  assert.equal(final.version, 5);
  const changes = auditFor(db, it.item_id).filter((a) => a.action === 'status_change');
  assert.deepEqual(changes.map((a) => JSON.parse(a.after!).status), ['confirmed', 'contested', 'confirmed', 'archived']);
});

test('user may set any status directly', () => {
  const { db } = freshStore();
  const it = createItem(db, { partition: 'user', kind: 'fact', gist: 'x', source_type: 'assistant_inferred' });
  assert.equal(setStatus(db, it.item_id, 'contested', 'user').status, 'contested');
});

test('subagent items cannot start confirmed', () => {
  const { db } = freshStore();
  assert.throws(() => createItem(db, { partition: 'user', kind: 'preference', gist: 'x', source_type: 'subagent', status: 'confirmed' }));
});

test('supersede: old gets valid_to_ts, new points back', () => {
  const { db } = freshStore();
  const old = createItem(db, { partition: 'user', kind: 'fact', gist: '在 A 公司上班', source_type: 'user_stated' }, 'user');
  const v0 = old.version;
  const neu = supersede(db, old.item_id, { partition: 'user', kind: 'fact', gist: '在 B 公司上班', source_type: 'user_stated' }, 'user', 1_800_000_000);
  const o = getItem(db, old.item_id)!;
  assert.equal(o.status, 'superseded');
  assert.equal(o.valid_to_ts, 1_800_000_000);
  // L1: valid_to_ts write bumps version and is audited
  assert.equal(o.version, v0 + 2);
  assert.ok(auditFor(db, old.item_id).some((a) => a.action === 'update' && a.after?.includes('1800000000')));
  assert.equal(neu.supersedes_id, old.item_id);
  assert.equal(neu.valid_from_ts, 1_800_000_000);
  assert.throws(() => supersede(db, old.item_id, { partition: 'user', kind: 'fact', gist: 'C', source_type: 'user_stated' }), IllegalTransition);
});

test('candidate discard deletes the item, keeps records', () => {
  const { db, session } = freshStore();
  const r = userSays(db, session, '今天好热');
  const c = createItem(db, { partition: 'user', kind: 'fact', gist: '今天热', source_type: 'user_stated', status: 'candidate', evidence: [r.record_id] });
  discardCandidate(db, c.item_id);
  assert.equal(getItem(db, c.item_id), undefined);
  assert.ok(db.prepare('SELECT 1 FROM records WHERE record_id = ?').get(r.record_id));
  const t = createItem(db, { partition: 'user', kind: 'fact', gist: 'y', source_type: 'user_stated' }, 'user');
  assert.throws(() => discardCandidate(db, t.item_id), IllegalTransition);
});

test('locked items: only the user can change them', () => {
  const { db } = freshStore();
  assert.throws(() => createItem(db, { partition: 'self', kind: 'persona', gist: 'p', source_type: 'user_stated', locked: true }), LockedItem);
  const it = createItem(db, { partition: 'self', kind: 'persona', gist: '说话简洁', source_type: 'user_stated', locked: true }, 'user');
  assert.throws(() => updateItem(db, it.item_id, 1, { gist: '话多' }, 'compiler'), LockedItem);
  assert.throws(() => setStatus(db, it.item_id, 'archived', 'compiler'), LockedItem);
  assert.equal(updateItem(db, it.item_id, 1, { gist: '说话简洁直接' }, 'user').version, 2);
});

test('optimistic lock rejects stale writers', () => {
  const { db } = freshStore();
  const it = createItem(db, { partition: 'user', kind: 'fact', gist: 'a', source_type: 'user_stated' }, 'user');
  updateItem(db, it.item_id, 1, { gist: 'b' }, 'compiler');
  assert.throws(() => updateItem(db, it.item_id, 1, { gist: 'c' }, 'compiler'), VersionConflict);
  assert.equal(getItem(db, it.item_id)!.gist, 'b');
});

test('gist length limit and redaction on items', () => {
  const { db } = freshStore();
  assert.throws(() => createItem(db, { partition: 'user', kind: 'fact', gist: '字'.repeat(121), source_type: 'user_stated' }));
  const it = createItem(db, { partition: 'procedural', kind: 'environment', gist: 'API key 是 sk-ant-xxxxxxxxxxxxxxxxxxxxxxxx', source_type: 'user_stated' }, 'user');
  assert.doesNotMatch(it.gist, /xxxx/);
});

test('evidence and use counters run on the tick clock', () => {
  const { db, session } = freshStore();
  const r1 = userSays(db, session, '我喜欢咖啡');
  const it = createItem(db, { partition: 'user', kind: 'preference', gist: '喜欢咖啡', source_type: 'user_stated', evidence: [r1.record_id] });
  assert.equal(it.evidence_count, 1);
  userSays(db, session, '...');
  const r3 = userSays(db, session, '又想喝咖啡了');
  addEvidence(db, it.item_id, r3.record_id, 'supports');
  addEvidence(db, it.item_id, r3.record_id, 'supports'); // duplicate ignored
  const r4 = userSays(db, session, '其实我不喝咖啡');
  addEvidence(db, it.item_id, r4.record_id, 'contradicts');
  markUsed(db, it.item_id);
  const got = getItem(db, it.item_id)!;
  assert.equal(got.evidence_count, 2);
  assert.equal(got.last_evidence_tick, 3);
  assert.equal(got.use_count, 1);
  assert.equal(got.last_used_tick, 4);
});

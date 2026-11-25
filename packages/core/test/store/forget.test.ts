import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { getFlag, type Db } from '../../src/store/db.ts';
import { forgetRecords, forgetItem, forgetRange } from '../../src/store/forget.ts';
import { saveSnapshot, logInjection, recordFeedback } from '../../src/store/injections.ts';
import { createItem, getItem, supersede } from '../../src/store/items.ts';
import { appendRecord, addStaging, searchRecords, closeSession } from '../../src/store/records.ts';
import { freshStore, userSays } from '../helpers.ts';

function count(db: Db, sql: string, ...args: (string | number)[]): number {
  return (db.prepare(sql).get(...args) as { n: number }).n;
}

test('item backed only by forgotten records is deleted; shared item is queued for rewrite', () => {
  const { db, session } = freshStore();
  const a = userSays(db, session, '我和前任分手了');
  const b = userSays(db, session, '最近心情不好');
  const only = createItem(db, { partition: 'user', kind: 'event', gist: '和前任分手', source_type: 'user_stated', evidence: [a.record_id] });
  const shared = createItem(db, { partition: 'user', kind: 'fact', gist: '最近情绪低落', source_type: 'user_stated', evidence: [a.record_id, b.record_id] });
  const other = createItem(db, { partition: 'user', kind: 'fact', gist: '无关', source_type: 'user_stated', evidence: [b.record_id] });

  const res = forgetRecords(db, [a.record_id]);
  assert.deepEqual([res.records, res.itemsDeleted, res.itemsQueuedForRewrite], [1, 1, 1]);
  assert.equal(getItem(db, only.item_id), undefined);
  assert.ok(getItem(db, shared.item_id));
  assert.ok(getItem(db, other.item_id));
  assert.equal(count(db, 'SELECT count(*) n FROM rewrite_queue WHERE item_id = ?', shared.item_id), 1);
  assert.equal(count(db, 'SELECT count(*) n FROM item_evidence WHERE record_id = ?', a.record_id), 0);
  assert.equal(searchRecords(db, '前任').length, 0);
});

test('M2: exception child with independent evidence survives its parent; supersedes links are cleared', () => {
  const { db, session } = freshStore();
  const r = userSays(db, session, '交付方案要分文档');
  const r2 = userSays(db, session, '随口问的直接答');
  const parent = createItem(db, { partition: 'user', kind: 'preference', gist: '方案分文档', source_type: 'user_stated', evidence: [r.record_id] });
  const child = createItem(db, { partition: 'user', kind: 'preference', gist: '随口问直接答', source_type: 'assistant_inferred', parent_id: parent.item_id, evidence: [r2.record_id] });
  const grandchild = createItem(db, { partition: 'user', kind: 'preference', gist: '更细的例外', source_type: 'assistant_inferred', parent_id: child.item_id });
  const r3 = userSays(db, session, '现在方案改成单文档');
  const newer = supersede(db, parent.item_id, { partition: 'user', kind: 'preference', gist: '方案单文档', source_type: 'user_stated', evidence: [r3.record_id] });

  const res = forgetRecords(db, [r.record_id]);
  assert.equal(res.itemsDeleted, 1);
  assert.equal(getItem(db, parent.item_id), undefined);
  // child has its own user evidence (r2): kept, detached from the parent, queued for rewrite (04 §4.6)
  const c = getItem(db, child.item_id)!;
  assert.equal(c.parent_id, null);
  assert.equal(count(db, "SELECT count(*) n FROM rewrite_queue WHERE item_id = ? AND reason = 'forget'", child.item_id), 1);
  // grandchild hangs off the surviving child and is untouched
  assert.equal(getItem(db, grandchild.item_id)!.parent_id, child.item_id);
  assert.equal(getItem(db, newer.item_id)!.supersedes_id, null);
  // child's own record survives: only lineage-derived items go
  assert.equal(count(db, 'SELECT count(*) n FROM records WHERE record_id = ?', r2.record_id), 1);
});

test('snapshots, injections, staging, handoff and audit content are cleaned', () => {
  const { db, session } = freshStore();
  const a = userSays(db, session, '记住我的生日是三月');
  addStaging(db, a.record_id, '生日三月');
  const it = createItem(db, { partition: 'user', kind: 'fact', gist: '生日在三月', source_type: 'user_stated', evidence: [a.record_id] });
  const keep = createItem(db, { partition: 'user', kind: 'fact', gist: '喜欢猫', source_type: 'user_stated' }, 'user');
  const snapTainted = saveSnapshot(db, '用户生日在三月', [it.item_id, keep.item_id], 10);
  const snapClean = saveSnapshot(db, '喜欢猫', [keep.item_id], 5);
  const b = userSays(db, session, '今天吃什么');
  const injA = logInjection(db, { session_id: session, record_id: a.record_id, rendered: '-', items: [], token_estimate: 1 });
  const injB = logInjection(db, { session_id: session, record_id: b.record_id, snapshot_id: snapTainted, rendered: '- 生日在三月', items: [{ item_id: it.item_id, score: 0.9 }], token_estimate: 5 });
  const injC = logInjection(db, { session_id: session, record_id: b.record_id, snapshot_id: snapClean, rendered: '- 喜欢猫', items: [{ item_id: keep.item_id, score: 0.5 }], token_estimate: 3 });
  const fb = recordFeedback(db, { session_id: session, text: '它记错了', injection_id: injB });
  closeSession(db, session, 'idle', '用户刚说生日在三月');

  const res = forgetItem(db, it.item_id);
  assert.equal(res.itemsDeleted, 1);
  assert.equal(res.snapshotsDropped, 1);
  assert.equal(res.injectionsDropped, 2);
  assert.equal(count(db, 'SELECT count(*) n FROM profile_snapshots WHERE snapshot_id = ?', snapClean), 1);
  assert.equal(count(db, 'SELECT count(*) n FROM injections WHERE injection_id IN (?, ?)', injA, injB), 0);
  assert.equal(count(db, 'SELECT count(*) n FROM injections WHERE injection_id = ?', injC), 1);
  // 04 §4.13: feedback on a dropped injection may quote the forgotten content, so user forgetting deletes it
  assert.equal(count(db, 'SELECT count(*) n FROM feedback WHERE feedback_id = ?', fb.feedback_id), 0);
  assert.equal(res.feedbackDropped, 1);
  assert.equal(count(db, 'SELECT count(*) n FROM staging'), 0);
  assert.equal(count(db, "SELECT count(*) n FROM sessions WHERE handoff IS NULL AND handoff_expired = 1"), 1);
  assert.equal(count(db, 'SELECT count(*) n FROM audit_log WHERE target = ?', it.item_id), 0);
  assert.equal(getFlag(db, 'profile_dirty'), '1');
  const forgetLog = db.prepare("SELECT after FROM audit_log WHERE action = 'forget'").get() as { after: string };
  assert.doesNotMatch(forgetLog.after, /三月/);
});

test('forgetRange removes records in [from, to)', () => {
  const { db, session } = freshStore();
  for (const ts of [100, 200, 300]) appendRecord(db, { session_id: session, role: 'user', source: 'user', content: `m${ts}`, ts });
  const res = forgetRange(db, 150, 300);
  assert.equal(res.records, 1);
  assert.deepEqual((db.prepare('SELECT ts FROM records ORDER BY ts').all() as { ts: number }[]).map((r) => r.ts), [100, 300]);
});

test('forget leaves zero plaintext residue in the db and WAL files', () => {
  const { db, path, session } = freshStore();
  const MARK = 'ZEBRAQUOKKA7731';
  for (let i = 0; i < 50; i++) userSays(db, session, `filler message number ${i} with some padding text`);
  const a = userSays(db, session, `secret story ${MARK} told once`);
  const it = createItem(db, { partition: 'user', kind: 'event', gist: `说过 ${MARK}`, source_type: 'user_stated', evidence: [a.record_id] });
  saveSnapshot(db, `profile mentions ${MARK}`, [it.item_id], 3);
  logInjection(db, { session_id: session, record_id: a.record_id, rendered: `- ${MARK}`, items: [{ item_id: it.item_id, score: 1 }], token_estimate: 1 });
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  const raw = () => {
    let s = readFileSync(path).toString('latin1');
    if (existsSync(path + '-wal')) s += readFileSync(path + '-wal').toString('latin1');
    return s;
  };
  assert.ok(raw().includes(MARK), 'marker should be on disk before forget');
  forgetItem(db, it.item_id);
  assert.ok(!raw().includes(MARK), 'marker must be gone from disk after forget');
});

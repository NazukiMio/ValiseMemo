// M1-1: host-agnostic turn hooks (03 §3.4) and the memory block shell (05 §5.2).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  sessionStart, preTurn, postTurn, renderProfile, sessionInjections, currentTick, saveSnapshot, createItem, recall,
  STATIC_INSTRUCTIONS, estimateTokens, type Db,
} from '../src/index.ts';
import { freshStore } from './helpers.ts';

function count(db: Db, sql: string, ...args: (string | number)[]): number {
  return (db.prepare(sql).get(...args) as { n: number }).n;
}

const NOW = Math.floor(Date.parse('2026-11-17T20:30:00Z') / 1000);

test('M1-1 block shape: time only; M1-2 renderer leaves the empty <recalled> out', () => {
  const { db } = freshStore();
  const s = sessionStart(db);
  const r = preTurn(db, { session_id: s.session_id, text: 'hi', now: NOW, timeZone: 'Europe/Madrid' });
  assert.equal(r.rendered, '<memory now="2026-11-17 21:30 Tue Europe/Madrid">\n</memory>');
});

test('profile section and static instructions are English shells around user content', () => {
  assert.equal(renderProfile(''), '<memory-profile>\n\n</memory-profile>');
  assert.equal(renderProfile('用户在马德里工作。\n'), '<memory-profile>\n用户在马德里工作。\n</memory-profile>');
  assert.doesNotMatch(STATIC_INSTRUCTIONS, /[\u3400-\u9fff]/);
});

test('sessionStart opens a logical session and freezes the latest profile snapshot', () => {
  const { db } = freshStore();
  const empty = sessionStart(db, { hostSessionId: 'pi-session-1' });
  assert.equal(empty.profile, '');
  assert.equal(empty.snapshot_id, null);
  assert.equal(empty.handoff, null);
  assert.equal(count(db, 'SELECT count(*) n FROM sessions WHERE session_id = ? AND host_session_id = ?', empty.session_id, 'pi-session-1'), 1);
  const snap = saveSnapshot(db, '用户喜欢简短回答。', [], 8);
  const s = sessionStart(db);
  assert.equal(s.profile, '用户喜欢简短回答。');
  assert.equal(s.snapshot_id, snap);
});

test('preTurn: one user record (redacted), tick +1, one injection row with the rendered block', () => {
  const { db } = freshStore();
  const s = sessionStart(db);
  const before = currentTick(db);
  const r = preTurn(db, { session_id: s.session_id, text: '我的新密码是 Tr0ub4dor&3，帮我记一下', now: NOW, timeZone: 'Europe/Madrid' });
  assert.equal(currentTick(db), before + 1);
  assert.equal(r.record.tick, before + 1);
  assert.equal(r.record.source, 'user');
  assert.doesNotMatch(r.record.content, /Tr0ub4dor/);
  const row = db.prepare('SELECT * FROM injections WHERE injection_id = ?').get(r.injection_id) as Record<string, unknown>;
  assert.equal(row.record_id, r.record.record_id);
  assert.equal(row.rendered, r.rendered);
  assert.equal(row.staging_ids, '[]');
  assert.equal(row.handoff_from, null);
  assert.equal(row.item_ids, '[]');
  assert.equal(row.token_estimate, estimateTokens(r.rendered));
});

test('preTurn renders a recall result through M1-2 and logs its items', () => {
  const { db } = freshStore();
  const s = sessionStart(db);
  const u = preTurn(db, { session_id: s.session_id, text: '我周末喜欢去爬山', now: NOW });
  const it = createItem(db, { partition: 'user', kind: 'preference', gist: '周末喜欢爬山', source_type: 'user_stated', evidence: [u.record.record_id] });
  const rec = recall(db, { query: '周末去哪爬山', trigger: 'user_message', now: NOW, config: { timezone: 'Europe/Madrid' } });
  const r = preTurn(db, { session_id: s.session_id, text: '周末去哪爬山', now: NOW, timeZone: 'Europe/Madrid', handles: s.handles, recalled: rec });
  assert.match(r.rendered, /<recalled>\n- #a1 \[preference\] 周末喜欢爬山\n<\/recalled>/);
  const row = db.prepare('SELECT item_ids FROM injections WHERE injection_id = ?').get(r.injection_id) as { item_ids: string };
  const logged = JSON.parse(row.item_ids) as { item_id: string; score: number }[];
  assert.deepEqual(logged.map((x) => x.item_id), [it.item_id]);
  assert.ok(logged[0]!.score > 0);
  assert.equal(s.handles.resolve('#a1'), it.item_id);
});

test('postTurn records assistant and tool events, redacted, without moving the tick', () => {
  const { db } = freshStore();
  const s = sessionStart(db);
  preTurn(db, { session_id: s.session_id, text: 'hi', now: NOW });
  const tick = currentTick(db);
  const rows = postTurn(db, {
    session_id: s.session_id,
    assistantText: '好的，已记下。token: ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789',
    toolEvents: [{ name: 'web_search', input: { q: 'weather', api_key: 'abcd1234efgh' }, output: 'sunny' }],
  });
  assert.equal(currentTick(db), tick);
  assert.deepEqual(rows.map((r) => [r.role, r.source, r.trust]), [['tool', 'tool:web_search', 'medium'], ['assistant', 'assistant', 'medium']]);
  assert.doesNotMatch(rows[1]!.content, /ghp_/);
  assert.doesNotMatch(rows[0]!.meta ?? '', /abcd1234efgh/);
  assert.deepEqual(postTurn(db, { session_id: s.session_id, assistantText: '   ' }), []);
});

test('sessionInjections lists turns in order with their trigger text (viewer data)', () => {
  const { db } = freshStore();
  const s = sessionStart(db);
  preTurn(db, { session_id: s.session_id, text: '第一句', now: NOW });
  postTurn(db, { session_id: s.session_id, assistantText: '回复一' });
  preTurn(db, { session_id: s.session_id, text: '第二句', now: NOW });
  const other = sessionStart(db);
  preTurn(db, { session_id: other.session_id, text: '别的会话', now: NOW });
  const v = sessionInjections(db, s.session_id);
  assert.deepEqual(v.map((x) => [x.turn, x.trigger]), [[1, '第一句'], [2, '第二句']]);
  assert.match(v[0]!.rendered, /^<memory now="/);
});

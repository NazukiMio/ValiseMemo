import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runCli } from '../../src/control/cli.ts';
import { MemoryService } from '../../src/service/api.ts';
import type { Db } from '../../src/store/db.ts';
import { createItem, getItem, type ItemRow } from '../../src/store/items.ts';
import { appendRecord, openSession } from '../../src/store/records.ts';
import { freshStore } from '../helpers.ts';

// C5: forget = the user-only notebook (keepsake, preset warm) or delete for good (simple); delete always purges,
// including the assistant's echo of the same turn.

const NOW = 1_790_000_000;

function seed(db: Db): { cat: ItemRow; tea: ItemRow; turn: { user: string; echo: string } } {
  const s = openSession(db, 'seed', NOW - 100);
  const u = appendRecord(db, { session_id: s, role: 'user', source: 'user', content: '我的猫叫年糕，是一只橘猫', ts: NOW - 100 });
  const echo = appendRecord(db, { session_id: s, role: 'assistant', source: 'assistant', content: '好的，记住了，年糕是橘猫。', ts: NOW - 99 });
  const cat = createItem(db, { partition: 'user', kind: 'fact', gist: '我的猫叫年糕，是一只橘猫', aliases: ['猫', '年糕'], source_type: 'user_stated',
    status: 'confirmed', importance: 3, evidence: [u.record_id] });
  const t = appendRecord(db, { session_id: s, role: 'user', source: 'user', content: '我喝无糖乌龙茶', ts: NOW - 90 });
  const tea = createItem(db, { partition: 'user', kind: 'preference', gist: '喝无糖乌龙茶', aliases: ['乌龙茶'], source_type: 'user_stated',
    status: 'confirmed', importance: 2, evidence: [t.record_id] });
  return { cat, tea, turn: { user: u.record_id, echo: echo.record_id } };
}

async function cli(path: string, args: string[], answer = false) {
  const r = { code: -1, out: '', err: '' };
  r.code = await runCli(['--db', path, ...args], { out: (t) => void (r.out += t), err: (t) => void (r.err += t), confirm: async () => answer, env: {} });
  return r;
}

const rowOf = (db: Db, id: string) => JSON.stringify(db.prepare('SELECT * FROM items WHERE item_id = ?').get(id));
const records = (db: Db) => JSON.stringify(db.prepare("SELECT record_id, content FROM records WHERE session_id IN (SELECT session_id FROM sessions WHERE host_session_id = 'seed') ORDER BY rowid").all());
const dumpHas = (db: Db, word: string) =>
  (db.prepare(`SELECT count(*) n FROM (SELECT content t FROM records UNION ALL SELECT gist FROM items UNION ALL SELECT coalesce(rendered, '') FROM injections)
    WHERE t LIKE ?`).get(`%${word}%`) as { n: number }).n;

function recallText(db: Db, text: string, host: string): string {
  const svc = new MemoryService(db, {}, { batchRecommended: () => {}, assistantTurn: () => {} });
  const s = svc.sessionOpen({ agent: 'claude-code', host_session_id: host, now: NOW });
  // The profile (session start) and the turn block together: everything the assistant would see.
  return `${s.context}\n${svc.turnUser({ session_id: s.session_id, text, now: NOW + 1 }).context}`;
}

test('keepsake (default): forget item goes to the notebook, is never shown, and restore brings back the exact rows', async () => {
  const { db, path } = freshStore();
  const { cat, tea } = seed(db);
  assert.match(recallText(db, '我的猫叫什么？年糕？', 'h0'), /橘猫/, 'shown before');
  const before = { cat: rowOf(db, cat.item_id), records: records(db) };

  const f = await cli(path, ['forget', 'item', cat.item_id]);
  assert.equal(f.code, 0, f.err);
  assert.match(f.out, /notebook/);
  assert.ok(getItem(db, cat.item_id), 'kept, not deleted');
  assert.doesNotMatch(recallText(db, '我的猫叫什么？年糕？', 'h1'), /橘猫/, 'never injected while in the notebook');
  assert.match(recallText(db, '推荐点喝的，乌龙茶？', 'h2'), /乌龙茶/, 'other memories unaffected');

  const list = await cli(path, ['notebook']);
  assert.equal(list.code, 0);
  assert.match(list.out, new RegExp(cat.item_id));
  assert.doesNotMatch(list.out, new RegExp(tea.item_id));

  const back = await cli(path, ['notebook', 'restore', cat.item_id]);
  assert.equal(back.code, 0, back.err);
  assert.equal(rowOf(db, cat.item_id), before.cat, 'item row unchanged');
  assert.equal(records(db), before.records, 'records unchanged');
  assert.equal((db.prepare('SELECT count(*) n FROM experience_forgotten_spans').get() as { n: number }).n, 0, 'no mask left');
  assert.match(recallText(db, '我的猫叫什么？年糕？', 'h3'), /橘猫/, 'shown again');
  assert.equal((await cli(path, ['notebook', 'restore', cat.item_id])).code, 2, 'not in the notebook any more');
});

test('delete item removes the memory, its record and the assistant echo of that turn: no copy left', async () => {
  const { db, path } = freshStore();
  const { cat, turn } = seed(db);
  recallText(db, '我的猫叫什么？年糕？', 'h0');
  const no = await cli(path, ['delete', 'item', cat.item_id], false);
  assert.equal(no.code, 1);
  assert.ok(getItem(db, cat.item_id), 'declined: nothing deleted');
  const r = await cli(path, ['delete', 'item', cat.item_id, '--yes']);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /Deleted for good\./);
  assert.equal(getItem(db, cat.item_id), undefined);
  for (const id of [turn.user, turn.echo]) assert.equal(db.prepare('SELECT 1 FROM records WHERE record_id = ?').get(id), undefined);
  assert.equal(dumpHas(db, '橘猫'), 0);
  assert.equal(dumpHas(db, '乌龙茶') > 0, true, 'the other turn stays');
});

test('notebook delete removes a notebook entry for good; simple mode makes forget item a delete that asks first', async () => {
  const { db, path, dir } = freshStore();
  const { cat, tea } = seed(db);
  await cli(path, ['forget', 'item', cat.item_id]);
  assert.equal((await cli(path, ['notebook', 'delete', cat.item_id], false)).code, 1, 'asks first');
  const d = await cli(path, ['notebook', 'delete', '--all', '--yes']);
  assert.equal(d.code, 0, d.err);
  assert.equal(dumpHas(db, '橘猫'), 0);
  assert.equal((await cli(path, ['notebook'])).code, 2, 'empty');

  writeFileSync(join(dir, 'valise.json'), JSON.stringify({ preset: 'light' }));
  const ask = await cli(path, ['forget', 'item', tea.item_id], false);
  assert.equal(ask.code, 1);
  assert.match(ask.out, /delete .* for good/);
  assert.ok(getItem(db, tea.item_id));
  assert.equal((await cli(path, ['forget', 'record', 'x'])).code, 1, 'forget record moved to delete record');
});

test('Claude Code memory_forget: keepsake hides at once when the user asked to forget; delete words keep the confirm flow', () => {
  const { db } = freshStore();
  const { cat, tea } = seed(db);
  const svc = new MemoryService(db, {}, { batchRecommended: () => {}, assistantTurn: () => {} });
  const s = svc.sessionOpen({ agent: 'claude-code', host_session_id: 'fgt', now: NOW });
  svc.bind('claude-code', 99, 'fgt');
  svc.turnUser({ session_id: s.session_id, text: '年糕今天好可爱', now: NOW + 1 });
  assert.equal((svc.forget('claude-code', 99, cat.item_id) as { status: string }).status, 'clarify', 'the user did not ask');
  svc.turnUser({ session_id: s.session_id, text: '请忘掉关于年糕的事', now: NOW + 2 });
  const r = svc.forget('claude-code', 99, cat.item_id) as { status: string; kept_in_notebook?: boolean };
  assert.deepEqual([r.status, r.kept_in_notebook], ['forgotten', true]);
  assert.ok(getItem(db, cat.item_id));
  assert.doesNotMatch(svc.turnUser({ session_id: s.session_id, text: '我的猫叫什么？年糕？', now: NOW + 3 }).context, /橘猫/);
  svc.turnUser({ session_id: s.session_id, text: '把乌龙茶这条记忆删掉', now: NOW + 4 });
  assert.equal((svc.forget('claude-code', 99, tea.item_id) as { status: string }).status, 'confirm_required');
});

// ---- C5 review fixes ----

test('notebook items are not found by memory_search', () => {
  const { db } = freshStore();
  const { cat } = seed(db);
  const svc = new MemoryService(db, {}, { batchRecommended: () => {}, assistantTurn: () => {} });
  const s = svc.sessionOpen({ agent: 'claude-code', host_session_id: 'srch', now: NOW });
  svc.bind('claude-code', 77, 'srch');
  const find = () => JSON.stringify((svc.search('claude-code', 77, '年糕 橘猫', NOW + 1) as { results?: unknown[] }).results ?? []);
  assert.match(find(), /橘猫/, 'found before');
  svc.turnUser({ session_id: s.session_id, text: '请忘掉关于年糕的事', now: NOW + 2 });
  assert.equal((svc.forget('claude-code', 77, cat.item_id) as { status: string }).status, 'forgotten');
  assert.doesNotMatch(find(), /橘猫/, 'hidden from search while in the notebook');
});

test('Claude Code keepsake forget only hides the memory the user named, and says which one', () => {
  const { db } = freshStore();
  const { cat, tea } = seed(db);
  const svc = new MemoryService(db, {}, { batchRecommended: () => {}, assistantTurn: () => {} });
  const s = svc.sessionOpen({ agent: 'claude-code', host_session_id: 'nm', now: NOW });
  svc.bind('claude-code', 88, 'nm');
  svc.turnUser({ session_id: s.session_id, text: '请忘掉关于年糕的事', now: NOW + 1 });
  assert.equal((svc.forget('claude-code', 88, tea.item_id) as { status: string }).status, 'clarify', 'tea was not named');
  const r = svc.forget('claude-code', 88, cat.item_id) as { status: string; forgot?: string };
  assert.equal(r.status, 'forgotten');
  assert.match(r.forgot ?? '', /年糕/);
});

test('delete removes the reply in its own session even when another session spoke in between (tick is global)', async () => {
  const { db, path } = freshStore();
  const svc = new MemoryService(db, {}, { batchRecommended: () => {}, assistantTurn: () => {} });
  const a = svc.sessionOpen({ agent: 'claude-code', host_session_id: 'A', now: NOW });
  const b = svc.sessionOpen({ agent: 'claude-code', host_session_id: 'B', now: NOW });
  svc.turnUser({ session_id: a.session_id, text: '以后推荐菜谱请避开花生', now: NOW + 1 });
  svc.turnUser({ session_id: b.session_id, text: '今天天气怎么样', now: NOW + 2 });
  svc.turnAssistant({ session_id: a.session_id, text: '好的，以后避开花生。', now: NOW + 3 });
  svc.turnAssistant({ session_id: b.session_id, text: '今天晴。', now: NOW + 4 });
  const rec = db.prepare("SELECT record_id FROM records WHERE source = 'user' AND content LIKE '%花生%'").get() as { record_id: string };
  const r = await cli(path, ['delete', 'record', rec.record_id, '--yes']);
  assert.equal(r.code, 0, r.err);
  assert.equal(dumpHas(db, '花生'), 0);
  assert.equal(dumpHas(db, '今天晴'), 1, 'the other session keeps its reply');
});

test('Claude Code: "把…记忆删掉" takes the delete flow (preview, then confirm)', () => {
  const { db } = freshStore();
  const { cat } = seed(db);
  const svc = new MemoryService(db, {}, { batchRecommended: () => {}, assistantTurn: () => {} });
  const s = svc.sessionOpen({ agent: 'claude-code', host_session_id: 'del', now: NOW });
  svc.bind('claude-code', 66, 'del');
  svc.turnUser({ session_id: s.session_id, text: '请把年糕这条记忆删掉', now: NOW + 1 });
  assert.equal((svc.forget('claude-code', 66, cat.item_id) as { status: string }).status, 'confirm_required');
  assert.ok(getItem(db, cat.item_id));
});

test('Claude Code keepsake forget: a shared function word or a single common word does not name a memory', () => {
  const cases: [string, string][] = [
    ['请忘掉我的猫叫什么', '我的牙医预约在周五'],
    ['please forget the trip to Rome', 'User prefers to drink oolong tea'],
    ['forget my address is 5 Elm St', 'User is allergic to peanuts'],
    ['请忘掉我喜欢猫这件事', '用户喜欢喝无糖乌龙茶'],
  ];
  for (const [said, gist] of cases) {
    const { db } = freshStore();
    const s0 = openSession(db, 'seed', NOW - 100);
    const r0 = appendRecord(db, { session_id: s0, role: 'user', source: 'user', content: gist, ts: NOW - 100 });
    const it = createItem(db, { partition: 'user', kind: 'fact', gist, source_type: 'user_stated', status: 'confirmed', importance: 2, evidence: [r0.record_id] });
    const svc = new MemoryService(db, {}, { batchRecommended: () => {}, assistantTurn: () => {} });
    const s = svc.sessionOpen({ agent: 'claude-code', host_session_id: 'w', now: NOW });
    svc.bind('claude-code', 55, 'w');
    svc.turnUser({ session_id: s.session_id, text: said, now: NOW + 1 });
    assert.equal((svc.forget('claude-code', 55, it.item_id) as { status: string }).status, 'clarify', `${said} / ${gist}`);
  }
});

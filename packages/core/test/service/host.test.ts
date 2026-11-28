// HERMES-V2 host additions to the v2 service, host-neutral: message idempotency, shadow capture, the entry-list
// owner lock, in-turn memory tools, transcript masks and the rollover handoff card.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { MemoryService } from '../../src/service/api.ts';
import { type Db } from '../../src/store/db.ts';
import { freshStore } from '../helpers.ts';

const NOW = 1_790_000_000;
const REMEMBER = '请长期记住，我喝茶不要糖。';

function setup(cfg = {}) {
  const { db, dir } = freshStore();
  const events = { batches: 0 };
  const svc = new MemoryService(db, cfg, { batchRecommended: () => events.batches++ }, { schedulePath: join(dir, 'schedule.md') });
  return { db, dir, svc, events };
}

const count = (db: Db, sql: string, ...args: (string | number)[]) => (db.prepare(sql).get(...args) as { n: number }).n;

test('a repeated host message id returns the same context and writes nothing', () => {
  const { db, svc } = setup();
  const s = svc.sessionOpen({ agent: 'hermes', host_session_id: 'cli:root-1', now: NOW });
  svc.turnUser({ session_id: s.session_id, text: REMEMBER, host_message_id: 'cli:m1', now: NOW + 1 });
  const first = svc.turnUser({ session_id: s.session_id, text: '我喝茶加糖吗？', host_message_id: 'cli:m2', now: NOW + 2 });
  const before = [count(db, 'SELECT count(*) n FROM records'), count(db, 'SELECT count(*) n FROM injections'), count(db, 'SELECT count(*) n FROM v2_turns')];
  const again = svc.turnUser({ session_id: s.session_id, text: '我喝茶加糖吗？', host_message_id: 'cli:m2', now: NOW + 30 });
  assert.equal(again.context, first.context);
  assert.equal(again.injection_id, first.injection_id);
  assert.deepEqual([count(db, 'SELECT count(*) n FROM records'), count(db, 'SELECT count(*) n FROM injections'), count(db, 'SELECT count(*) n FROM v2_turns')], before);

  svc.turnAssistant({ session_id: s.session_id, text: '不加糖。', host_message_ids: ['cli:a2'], now: NOW + 3 });
  svc.turnAssistant({ session_id: s.session_id, text: '不加糖。', host_message_ids: ['cli:a2'], now: NOW + 4 });
  assert.equal(count(db, "SELECT count(*) n FROM records WHERE role = 'assistant'"), 1);
  assert.equal(count(db, "SELECT count(*) n FROM host_messages WHERE host_message_id = 'cli:a2' AND record_id IS NOT NULL"), 1);
});

test('capture_only (shadow) writes the user record and a turn row, with no recall, injection or remember', () => {
  const { db, svc } = setup();
  const s = svc.sessionOpen({ agent: 'hermes', host_session_id: 'cli:root-2', mode: 'shadow', now: NOW });
  const r = svc.turnUser({ session_id: s.session_id, text: REMEMBER, host_message_id: 'cli:s1', capture_only: true, now: NOW + 1 });
  assert.deepEqual(r, { context: '', injection_id: null });
  assert.equal(count(db, "SELECT count(*) n FROM records WHERE role = 'user' AND source_agent = 'hermes'"), 1);
  assert.equal(count(db, 'SELECT count(*) n FROM v2_turns WHERE injection_id IS NULL'), 1);
  assert.equal(count(db, 'SELECT count(*) n FROM injections'), 0);
  assert.equal(count(db, 'SELECT count(*) n FROM items'), 0, 'no auto-remember in shadow');
  // Shadow denies the in-turn tools, and the mode is visible to `valise status`.
  assert.deepEqual(svc.control({ session_id: s.session_id, name: 'memory_view' }), { status: 'denied' });
  assert.deepEqual(svc.summary().hosts.hermes, { entries: null, mode: 'shadow' });
});

test('the entry list is an owner lock: first list kept, a different list or an unbound entry is refused, bind rebinds', () => {
  const { db, svc } = setup();
  const entries = ['telegram:1:2', 'cli'];
  svc.sessionOpen({ agent: 'hermes', host_session_id: 'telegram:1:2:r', entry: 'telegram:1:2', entries, mode: 'active', now: NOW });
  svc.sessionOpen({ agent: 'hermes', host_session_id: 'cli:r', entry: 'cli', entries: ['cli', 'telegram:1:2'], now: NOW });
  assert.throws(() => svc.sessionOpen({ agent: 'hermes', host_session_id: 'telegram:9:9:r', entry: 'telegram:9:9', entries: ['telegram:9:9', 'cli'], now: NOW }),
    { name: 'EntryMismatch' });
  assert.throws(() => svc.sessionOpen({ agent: 'hermes', host_session_id: 'x:r', entry: 'telegram:3:3', entries, now: NOW }), { name: 'EntryNotBound' });
  assert.equal(count(db, "SELECT count(*) n FROM v2_sessions WHERE host_session_id LIKE 'telegram:9%'"), 0);
  // Another agent keeps its own list.
  svc.sessionOpen({ agent: 'claude-code', host_session_id: 'cc', now: NOW });
  svc.setEntries('hermes', ['telegram:9:9', 'cli']);
  svc.sessionOpen({ agent: 'hermes', host_session_id: 'telegram:9:9:r', entry: 'telegram:9:9', entries: ['telegram:9:9', 'cli'], now: NOW });
  assert.deepEqual(svc.summary().hosts.hermes, { entries: ['cli', 'telegram:9:9'], mode: 'active' });
  assert.equal(count(db, "SELECT count(*) n FROM audit_log WHERE action = 'host_entries_set'"), 1);
});

test('control: tools act for the latest user turn; memory_view hides private memory on a cloud model; unknown is denied', () => {
  const { svc } = setup();
  const s = svc.sessionOpen({ agent: 'hermes', host_session_id: 'cli:root-3', now: NOW });
  assert.deepEqual(svc.control({ session_id: 'nope', name: 'memory_view' }), { status: 'denied' });
  assert.deepEqual(svc.control({ session_id: s.session_id, name: 'memory_view' }), { status: 'denied' }, 'no turn yet');
  svc.turnUser({ session_id: s.session_id, text: REMEMBER, host_message_id: 'cli:c1', now: NOW + 1 });
  assert.deepEqual(svc.control({ session_id: s.session_id, name: 'rm -rf' }), { status: 'denied' });
  // The remember receipt of this turn: the tool says so instead of writing twice.
  assert.equal((svc.control({ session_id: s.session_id, name: 'memory_remember', args: { evidence: REMEMBER, memory: '喝茶不要糖' } }) as { status: string }).status, 'remembered');
  svc.turnAssistant({ session_id: s.session_id, text: '记下了。', now: NOW + 2 });
  svc.turnUser({ session_id: s.session_id, text: '我喝茶加糖吗？', host_message_id: 'cli:c2', now: NOW + 3 });
  const view = svc.control({ session_id: s.session_id, name: 'memory_view', args: { turn: 'current' } }) as { status: string; memory?: string };
  assert.equal(view.status, 'found');
  assert.match(view.memory!, /喝茶不要糖/);
  assert.doesNotMatch(view.memory!, /<memory-private>/);
  const lookup = svc.control({ session_id: s.session_id, name: 'archive_lookup', args: { query: '喝茶' } });
  assert.ok(Array.isArray(lookup) && lookup.length > 0, JSON.stringify(lookup));
});

test('forget through control masks the span in the host transcript across rollovers; erased host messages are listed', () => {
  const { db, svc } = setup();
  const s = svc.sessionOpen({ agent: 'hermes', host_session_id: 'telegram:1:2:root', now: NOW });
  svc.turnUser({ session_id: s.session_id, text: REMEMBER, host_message_id: 'telegram:1:2:10', now: NOW + 1 });
  svc.turnAssistant({ session_id: s.session_id, text: '记下了。', host_message_ids: ['telegram:1:2:a10'], now: NOW + 2 });
  const forget = '请忘掉喝茶不要糖这件事。';
  svc.turnUser({ session_id: s.session_id, text: forget, host_message_id: 'telegram:1:2:11', now: NOW + 3 });
  const out = svc.control({ session_id: s.session_id, name: 'memory_forget', args: { target: '喝茶不要糖', evidence: forget } }) as { status: string };
  assert.equal(out.status, 'forgotten', JSON.stringify(out));
  // A rollover keeps the host session; the masks still cover the earlier logical session.
  svc.turnUser({ session_id: s.session_id, text: '新的一天', host_message_id: 'telegram:1:2:12', now: NOW + 86_400 });
  assert.equal(count(db, "SELECT count(*) n FROM v2_sessions WHERE host_session_id = 'telegram:1:2:root'"), 2);
  const masks = svc.historyMasks(s.session_id);
  assert.ok(masks.spans.some((span) => span.includes('喝茶不要糖')), JSON.stringify(masks));
  assert.deepEqual(masks.erased, []);
  // A physically deleted record leaves its host id with no record (ON DELETE SET NULL): the host hides that message.
  db.prepare("UPDATE host_messages SET record_id = NULL WHERE host_message_id = 'telegram:1:2:a10'").run();
  assert.deepEqual(svc.historyMasks(s.session_id).erased, ['telegram:1:2:a10']);
  assert.deepEqual(svc.historyMasks('unknown'), { spans: [], erased: [] });
});

test('schedule through control writes schedule.md next to the store and marks the user record', () => {
  const { dir, svc } = setup({ timezone: 'Europe/Madrid' });
  const s = svc.sessionOpen({ agent: 'hermes', host_session_id: 'cli:root-4', now: NOW });
  const text = '陶艺课固定在周四晚上七点';
  svc.turnUser({ session_id: s.session_id, text, host_message_id: 'cli:k1', now: NOW + 1 });
  const out = svc.control({ session_id: s.session_id, name: 'schedule', args: { action: 'set_recurring', title: '陶艺课', evidence: text, day: '周四', time: '晚上七点' } }) as { status: string };
  assert.equal(out.status, 'updated', JSON.stringify(out));
  const path = join(dir, 'schedule.md');
  assert.ok(existsSync(path));
  assert.match(readFileSync(path, 'utf8'), /陶艺课/);
  const noFile = new MemoryService(freshStore().db);
  const t = noFile.sessionOpen({ agent: 'hermes', host_session_id: 'cli:x', now: NOW });
  noFile.turnUser({ session_id: t.session_id, text, now: NOW + 1 });
  assert.deepEqual(noFile.control({ session_id: t.session_id, name: 'schedule', args: { action: 'list' } }), { status: 'unavailable' });
});

test('a size rollover carries a handoff card (last request, stated next action, active instruction) into the next session', () => {
  const { db, svc } = setup();
  const s = svc.sessionOpen({ agent: 'hermes', host_session_id: 'telegram:1:2:long', now: NOW });
  svc.turnUser({ session_id: s.session_id, text: '帮我核对月桂民宿的预约。以后请先说结论。', host_message_id: 'h1', now: NOW + 1, context_tokens: 10, context_window: 1000 });
  svc.turnAssistant({ session_id: s.session_id, text: '好的。下一步，我会核对预约编号。', now: NOW + 2 });
  const next = svc.turnUser({ session_id: s.session_id, text: '继续', host_message_id: 'h2', now: NOW + 3, context_tokens: 700, context_window: 1000 });
  assert.equal(count(db, "SELECT count(*) n FROM sessions WHERE end_reason = 'hard_tokens'"), 1);
  assert.match(next.context, /<handoff>/);
  assert.match(next.context, /Last user request \[[^\]]+\]: 帮我核对月桂民宿的预约/);
  assert.match(next.context, /Previously stated next action \[[^\]]+\]: .*核对预约编号/);
  assert.match(next.context, /Active instruction \[[^\]]+\]: .*先说结论/);
  // Only on the first turn after the rollover, and never for an idle or day rollover.
  const later = svc.turnUser({ session_id: s.session_id, text: '再继续', host_message_id: 'h3', now: NOW + 4 });
  assert.doesNotMatch(later.context, /<handoff>/);
  svc.turnUser({ session_id: s.session_id, text: '明天再说', host_message_id: 'h4', now: NOW + 86_400 });
  assert.equal(count(db, "SELECT count(*) n FROM v2_turns WHERE handoff_record IS NOT NULL"), 1);
});

test('a handoff card never carries a sensitive or secret request', () => {
  const { svc } = setup();
  const s = svc.sessionOpen({ agent: 'hermes', host_session_id: 'telegram:1:2:secret', now: NOW });
  svc.turnUser({ session_id: s.session_id, text: '这件事别告诉别人：我在松针理疗室做康复。', host_message_id: 'p1', now: NOW + 1 });
  svc.turnAssistant({ session_id: s.session_id, text: '明白。', now: NOW + 2 });
  const next = svc.turnUser({ session_id: s.session_id, text: '继续', host_message_id: 'p2', now: NOW + 3, context_tokens: 900, context_window: 1000 });
  assert.doesNotMatch(next.context, /<handoff>/);
  assert.doesNotMatch(next.context, /松针理疗室/);
});

test('shadow sends nothing to the compile route (batch, cue, use); switching to active compiles the backlog', async () => {
  const { BatchDriver, compileRoute, COMPILE_STATE_FLAG, shadowHold } = await import('../../src/service/batch-compile.ts');
  const { getFlag } = await import('../../src/store/db.ts');
  const { db, svc, events } = setup();
  const seen: string[] = [];
  const fetchImpl = (async (_u: unknown, init?: RequestInit) => {
    const user = JSON.parse(String(init!.body)).messages[1].content as string;
    seen.push(user);
    const body = JSON.parse(user) as { turns?: { turn: number }[] };
    const reply = body.turns ? { turns: body.turns.map((t) => ({ turn: t.turn, used: [] })) } : { changes: [] };
    return new Response(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(reply) } }] }), { status: 200 });
  }) as typeof fetch;
  const route = compileRoute({ base_url: 'https://compile.example.test/v1', model: 'm', api_key_env: 'K' }, { K: 'k' })!;
  const driver = new BatchDriver(db, { route, retrieveConfig: {}, minTurns: 1, cues: true, use: true, fetchImpl, setTimer: () => ({ cancel() {} }) });

  const s = svc.sessionOpen({ agent: 'hermes', host_session_id: 'cli:shadow', mode: 'shadow', now: NOW });
  svc.turnUser({ session_id: s.session_id, text: '以后开会固定在周二。', host_message_id: 'cli:x1', capture_only: true, now: NOW + 1 });
  svc.turnAssistant({ session_id: s.session_id, text: '好的。', now: NOW + 2 });
  // A shared store: an active host's later turn waits behind the held records too.
  const cc = svc.sessionOpen({ agent: 'claude-code', host_session_id: 'cc', now: NOW + 3 });
  svc.turnUser({ session_id: cc.session_id, text: 'Prefer short replies from now on.', now: NOW + 4 });
  assert.deepEqual(shadowHold(db), ['hermes']);
  await driver.runNow(true);
  await driver.runNow(true);
  assert.equal(seen.length, 0, 'no request in shadow');
  assert.equal(JSON.parse(getFlag(db, COMPILE_STATE_FLAG)!).state, 'held');
  assert.equal(getFlag(db, 'compiled_through_rowid') ?? '0', '0', 'the watermark did not move past the held records');

  const before = events.batches;
  svc.sessionOpen({ agent: 'hermes', host_session_id: 'cli:shadow', mode: 'active', now: NOW + 5 });
  assert.equal(events.batches, before + 1, 'activation schedules a compile');
  assert.deepEqual(shadowHold(db), []);
  await driver.runNow(true);
  assert.ok(seen.some((u) => u.includes('以后开会固定在周二')), 'the shadow backlog is compiled after activation');
  assert.ok(seen.some((u) => u.includes('Prefer short replies')));
  assert.equal(JSON.parse(getFlag(db, COMPILE_STATE_FLAG)!).state === 'held', false);
});

test('a shadow host with nothing uncompiled holds nothing', () => {
  const { db, svc } = setup();
  svc.sessionOpen({ agent: 'hermes', host_session_id: 'cli:s', mode: 'shadow', now: NOW });
  return import('../../src/service/batch-compile.ts').then(({ shadowHold }) => assert.deepEqual(shadowHold(db), []));
});

test('turnUser dedupe_session skips previously injected items and resets after markCompacted', () => {
  const { svc } = setup();
  const s = svc.sessionOpen({ agent: 'claude-code', host_session_id: 'cc-dedupe-unit', now: NOW });
  svc.turnUser({ session_id: s.session_id, text: '请记住：我周末常去玉渊潭公园散步', now: NOW + 1, dedupe_session: true });

  const t1 = svc.turnUser({ session_id: s.session_id, text: '周末去玉渊潭公园带水吗？', now: NOW + 2, dedupe_session: true });
  assert.match(t1.context, /玉渊潭公园/);

  const t2 = svc.turnUser({ session_id: s.session_id, text: '去玉渊潭公园穿什么鞋好？', now: NOW + 3, dedupe_session: true });
  assert.equal(t2.context, '', 'already injected item should be skipped while session is uncompacted');

  // Default behavior without dedupe_session stays unchanged.
  const tLegacy = svc.turnUser({ session_id: s.session_id, text: '再去玉渊潭公园一次', now: NOW + 4 });
  assert.match(tLegacy.context, /玉渊潭公园/);

  svc.markCompacted(s.session_id);
  const t3 = svc.turnUser({ session_id: s.session_id, text: '玉渊潭公园早上开门吗？', now: NOW + 5, dedupe_session: true });
  assert.match(t3.context, /玉渊潭公园/, 'markCompacted allows recalled facts back in');
});

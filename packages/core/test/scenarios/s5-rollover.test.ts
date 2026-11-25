// Scenario 5: an idle gap rolls the logical session over; the new session's first injection has a fresh
// `now`, fresh handles, and none of the closed session's directives (compile, M2, is what carries them on).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { prefixRule } from '../../src/capture/host.ts';
import { sessionInjections } from '../../src/service/turn.ts';
import { assertWellFormed, madrid, nowStamp, section, seed, startChat } from './harness.ts';

test('S5 idle rollover: new session, fresh now, handles restart, old session closed with end_reason idle', async () => {
  const T0 = madrid(2026, 11, 17, 9);
  const chat = startChat(T0 - 60);
  seed(chat.db, 'preference', '喜欢晚上八点后不被工作消息打扰');
  seed(chat.db, 'fact', 'works at a small design studio in Madrid');

  const first = chat.sid();
  const a1 = await chat.say('以后回答先给结论', T0, { reply: '好。' });
  const a2 = await chat.say('晚上八点后别发工作消息提醒我', T0 + 600, { reply: '好的。' });
  assert.equal(a2.session_id, first);
  assert.ok(section(a2.rendered, 'directives')!.length >= 1);
  assert.equal(nowStamp(a1.rendered), '2026-11-17 09:00 Tue Europe/Madrid');

  // 3 h 59 m of quiet: still the same session (idle_rollover_seconds = 4 h).
  const quiet = await chat.say('我还在，工作消息提醒的事再确认下', T0 + 600 + 3 * 3600 + 59 * 60);
  assert.equal(quiet.rolledOver, null);

  // Past the idle limit, and still the same Madrid day (17:09, after the 04:00 boundary).
  const backAt = T0 + 600 + 3 * 3600 + 59 * 60 + 4 * 3600 + 1;
  const back = await chat.say('回来了，工作消息提醒还是按之前的来', backAt);
  assert.deepEqual(back.rolledOver, { from: first, reason: 'idle' });
  assert.notEqual(back.session_id, first);
  assert.equal(chat.sid(), back.session_id);

  // First injection of the new session: fresh clock stamp, no old directives, handles restart at #a1.
  assert.equal(nowStamp(back.rendered), '2026-11-17 17:09 Tue Europe/Madrid');
  assert.notEqual(nowStamp(back.rendered), nowStamp(a1.rendered));
  assert.equal(section(back.rendered, 'directives'), null);
  const recalled = section(back.rendered, 'recalled')!;
  assert.deepEqual(recalled, ['- #a1 [preference] 喜欢晚上八点后不被工作消息打扰']);
  assert.equal(back.directive, null);

  // The injection log keeps the two sessions apart, and the closed session is marked.
  assert.equal(sessionInjections(chat.db, first).length, 3);
  assert.equal(sessionInjections(chat.db, back.session_id).length, 1);
  const closed = chat.db.prepare('SELECT end_reason, end_ts, handoff FROM sessions WHERE session_id = ?').get(first) as {
    end_reason: string; end_ts: number; handoff: string | null;
  };
  assert.equal(closed.end_reason, 'idle');
  assert.equal(closed.end_ts, backAt);
  assert.equal(closed.handoff, null, 'no handoff card until M2');

  // The user keeps talking: no second rollover, and the new session gets its own directive list.
  const next = await chat.say('以后回复尽量短一点', backAt + 60);
  assert.equal(next.rolledOver, null);
  assert.deepEqual(section(next.rendered, 'directives'), ['- this session: 以后回复尽量短一点']);

  for (const id of [first, back.session_id]) for (const blk of chat.blocks(id)) assertWellFormed(blk);
});

test('S5b a heartbeat-style host message after an idle gap does not roll the session over', async () => {
  const T0 = madrid(2026, 11, 17, 9);
  const chat = startChat(T0 - 60);
  const sid = chat.sid();
  await chat.say('早上好', T0);
  // Host text (prefix rule) is not the user's activity (05 §5.11): it neither rolls over nor counts as a user turn.
  const r = await chat.say('[heartbeat] still alive', T0 + 6 * 3600, {
    input: { hostRules: [prefixRule('heartbeat', '[heartbeat]')] },
  });
  assert.equal(r.source, 'host');
  assert.equal(r.rolledOver, null);
  assert.equal(r.session_id, sid);
});

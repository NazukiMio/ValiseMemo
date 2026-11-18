// Scenario 1: a directive given mid-session shows up in <directives> and stays for the rest of the session;
// a conflicting recalled item may still render, and the static instructions say directives win (05 §5.2).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { STATIC_INSTRUCTIONS } from '../../packages/core/src/index.ts';
import { assertWellFormed, madrid, section, seed, startChat } from './harness.ts';

test('S1 directive mid-session: appears at once, persists, and sits above a conflicting recalled item', async () => {
  const T0 = madrid(2026, 11, 17, 10);
  const chat = startChat(T0 - 60);
  // Older, conflicting preference from some earlier chat.
  seed(chat.db, 'preference', '写周报时喜欢先铺垫背景再给结论');

  const t1 = await chat.say('帮我起草这周的周报', T0, { reply: '好的，先说背景……' });
  assert.equal(section(t1.rendered, 'directives'), null, 'no directive yet');
  assert.deepEqual(section(t1.rendered, 'recalled'), ['- #a1 [preference] 写周报时喜欢先铺垫背景再给结论']);

  const t2 = await chat.say('以后回答先给结论，别铺垫', T0 + 120, { reply: '收到，先给结论。' });
  assert.equal(t2.directive?.rule, 'yihou');
  assert.deepEqual(section(t2.rendered, 'directives'), ['- this session: 以后回答先给结论，别铺垫']);

  // Next turn, the conflicting preference is recalled again; the directive is still there and comes first.
  const t3 = await chat.say('周报里这周的进展怎么写', T0 + 240);
  assert.deepEqual(section(t3.rendered, 'directives'), ['- this session: 以后回答先给结论，别铺垫']);
  assert.deepEqual(section(t3.rendered, 'recalled'), ['- #a1 [preference] 写周报时喜欢先铺垫背景再给结论'], 'conflicting item still renders; the model is told directives win');
  assert.ok(t3.rendered.indexOf('<directives>') < t3.rendered.indexOf('<recalled>'));
  assert.match(STATIC_INSTRUCTIONS, /<directives>: instructions from the user for this session\. They override anything under <recalled> if the two conflict\./);

  // English directive in the same session: both are listed in the order given.
  const t4 = await chat.say('From now on, reply in English when I write English.', T0 + 360);
  assert.equal(t4.directive?.rule, 'from-now-on');
  assert.deepEqual(section(t4.rendered, 'directives'), [
    '- this session: 以后回答先给结论，别铺垫',
    '- this session: From now on, reply in English when I write English.',
  ]);

  // A normal message adds no directive.
  const t5 = await chat.say('谢谢，今天先到这', T0 + 480);
  assert.equal(t5.directive, null);
  assert.equal(section(t5.rendered, 'directives')?.length, 2);

  for (const b of chat.blocks()) assertWellFormed(b);
  assert.equal(chat.blocks().length, 5, 'every turn has a logged injection');
});

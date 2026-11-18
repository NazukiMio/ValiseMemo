// Scenario 2: a tentative exception renders under its parent with `tentative` and `| if:` (05 §5.2).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setStatus } from '../../packages/core/src/index.ts';
import { assertWellFormed, madrid, section, seed, startChat } from './harness.ts';

test('S2 tentative exception renders nested under its parent, and drops out when the parent is archived', async () => {
  const T0 = madrid(2026, 11, 17, 15);
  const chat = startChat(T0 - 60);
  const parent = seed(chat.db, 'preference', '交付设计方案时分文档输出，正文不铺垫');
  seed(chat.db, 'preference', '设计方案的交付日期一般定在周五', { importance: 1 });
  seed(chat.db, 'preference', 'prefers short slide titles', { importance: 1 });
  const ex = seed(chat.db, 'preference', '随口提问时直接在对话里回答', {
    parent_id: parent.item_id,
    condition: '用户没有要交付物',
    source_type: 'assistant_inferred',
  });
  assert.equal(ex.status, 'tentative', 'inferred items start tentative');

  // The user asks in passing: the exception matches, so its parent comes with it.
  const t1 = await chat.say('随口问一下，设计方案一般怎么交付', T0);
  const recalled = section(t1.rendered, 'recalled')!;
  const parentLine = recalled.findIndex((l) => /^- #a\d \[preference\] 交付设计方案时分文档输出，正文不铺垫$/.test(l));
  assert.ok(parentLine !== -1, `parent line present: ${recalled.join(' / ')}`);
  assert.match(
    recalled[parentLine + 1]!,
    /^ {2}- #a\d \[exception, tentative\] 随口提问时直接在对话里回答 \| if: 用户没有要交付物$/,
    'the exception is indented right under its parent, tagged tentative, with its condition',
  );
  assert.equal(recalled.filter((l) => l.includes('随口提问时直接在对话里回答')).length, 1, 'rendered once, not also as a top-level item');
  assert.ok(!recalled.some((l) => /^- .*\[exception/.test(l)), 'never top-level');

  // Once the user confirms the exception, `tentative` goes away; the condition stays. The item was inferred
  // by the assistant, so it keeps the `source: assistant` marker (05 §5.2) even though it is confirmed.
  setStatus(chat.db, ex.item_id, 'confirmed', 'user');
  const t2 = await chat.say('随口问一下，设计方案一般怎么交付', T0 + 60);
  assert.match(section(t2.rendered, 'recalled')!.join('\n'), /\n {2}- #a\d \[exception \| source: assistant\] 随口提问时直接在对话里回答 \| if: 用户没有要交付物/);

  // Parent archived: an orphaned exception is never shown.
  setStatus(chat.db, parent.item_id, 'archived', 'user');
  const t3 = await chat.say('随口问一下，设计方案一般怎么交付', T0 + 120);
  assert.ok(!t3.rendered.includes('随口提问时直接在对话里回答'));
  assert.ok(!t3.rendered.includes('[exception'));

  for (const b of chat.blocks()) assertWellFormed(b);
});

// Scenario 3: an `environment` item renders with `verify` and its noted date (05 §5.2).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { STATIC_INSTRUCTIONS } from '../../packages/core/src/index.ts';
import { assertWellFormed, madrid, section, seed, startChat } from './harness.ts';

test('S3 environment item: [environment, verify, noted MM-DD]; a year shows only when it is not this year', async () => {
  const T0 = madrid(2026, 11, 17, 21, 30);
  const chat = startChat(T0 - 60);
  const model = seed(chat.db, 'environment', '在用模型：Gemma 小模型，本地跑', { partition: 'procedural' });
  const phone = seed(chat.db, 'environment', 'phone runs the beta firmware build', { partition: 'procedural' });
  // The `noted` date is the item's last update; seed it directly (the fake clock is the scenario's, not the store's).
  const setNoted = (id: string, ts: number) => chat.db.prepare('UPDATE items SET updated_ts = ? WHERE item_id = ?').run(ts, id);
  setNoted(model.item_id, madrid(2026, 11, 6, 9));
  setNoted(phone.item_id, madrid(2025, 12, 30, 9));

  const t1 = await chat.say('我现在在用什么模型来着', T0);
  assert.deepEqual(section(t1.rendered, 'recalled'), ['- #a1 [environment, verify, noted 11-06] 在用模型：Gemma 小模型，本地跑']);

  const t2 = await chat.say('does my phone still run the beta firmware', T0 + 60);
  assert.deepEqual(section(t2.rendered, 'recalled'), ['- #a2 [environment, verify, noted 2025-12-30] phone runs the beta firmware build']);
  assert.equal(t2.session_id, t1.session_id, 'handles are stable within the session: the second item is #a2');

  // Unrelated chat does not pull environment items in.
  const t3 = await chat.say('今晚吃什么好呢', T0 + 120);
  assert.equal(section(t3.rendered, 'recalled'), null);

  // The block tells the model what `verify` means.
  assert.match(STATIC_INSTRUCTIONS, /verify: a state that may have changed; check it with a tool before relying on it\./);

  for (const b of chat.blocks()) assertWellFormed(b);
});

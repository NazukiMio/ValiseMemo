// Scenario 4: a rotation `rule` renders the right `=> today:` value across a day boundary (05 §5.2).
// The store keeps the rule and its anchor, never the computed value; the program computes it per turn.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getItem } from '../../packages/core/src/index.ts';
import { assertWellFormed, madrid, section, seed, startChat } from './harness.ts';

const SHIFT = JSON.stringify({
  shape: 'rotation', anchor: '2026-10-19', unit_days: 7,
  phases: [{ label: '晚班', units: 2 }, { label: '早班', units: 2 }, { label: '午班', units: 2 }],
});

test('S4 rotation rule: the value follows the program day (boundary 04:00) and the session rolls over on the day change', async () => {
  const sun = madrid(2026, 11, 15, 22); // Sunday evening: week 4 of the cycle, 早班 week 2
  const chat = startChat(sun - 60);
  const rule = seed(chat.db, 'rule', '六周轮班：晚班两周、早班两周、午班两周，10-19 为晚班第 1 周', { partition: 'procedural', detail: SHIFT });

  const a = await chat.say('六周轮班我这周是什么班', sun);
  assert.deepEqual(section(a.rendered, 'recalled'), [
    '- #a1 [rule] 六周轮班：晚班两周、早班两周、午班两周，10-19 为晚班第 1 周 => today: 早班 (week 2 of 2)',
  ]);

  // 02:00 Monday is still "Sunday" for the program (day_boundary_hour 4): same value, same logical session.
  const b = await chat.say('六周轮班明早要几点起', madrid(2026, 11, 16, 2), { input: { rollover: { idle_rollover_seconds: 999_999 } } });
  assert.equal(b.rolledOver, null);
  assert.match(section(b.rendered, 'recalled')![0]!, /=> today: 早班 \(week 2 of 2\)$/);

  // 05:00 Monday: past the boundary. The session rolls over (day_boundary) and the rule now says 午班.
  const c = await chat.say('六周轮班今天是什么班', madrid(2026, 11, 16, 5), { input: { rollover: { idle_rollover_seconds: 999_999 } } });
  assert.equal(c.rolledOver?.reason, 'day_boundary');
  assert.match(section(c.rendered, 'recalled')![0]!, /^- #a1 \[rule\] .* => today: 午班 \(week 1 of 2\)$/, 'handles restart at #a1 in the new session');

  // Two weeks on, the cycle wraps back to 晚班.
  const d = await chat.say('六周轮班现在轮到什么班', madrid(2026, 11, 30, 12));
  assert.match(section(d.rendered, 'recalled')![0]!, /=> today: 晚班 \(week 1 of 2\)$/);

  // Only the rule and anchor are stored; no derived value leaks into the item.
  const stored = getItem(chat.db, rule.item_id)!;
  assert.ok(!/早班 \(week|午班 \(week|晚班 \(week/.test(stored.gist + (stored.detail ?? '')));

  for (const id of [a.session_id, c.session_id, d.session_id]) for (const blk of chat.blocks(id)) assertWellFormed(blk);
});

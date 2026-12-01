// AG-2 Chinese scenarios (docs/13 §13.5, invented content). One store with timeline rows and a schedule file; the
// service runs with `compile.agenda` on and each turn is a fresh session at 2026-11-29 (Sun) 10:00 in Shanghai.
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { MemoryService } from '../../src/service/api.ts';
import type { ServiceConfig } from '../../src/service/config.ts';
import type { Db } from '../../src/store/db.ts';
import { forgetItem } from '../../src/store/forget.ts';
import { createItem, getItem, supersede, type CreateItemInput, type ItemRow } from '../../src/store/items.ts';
import { appendRecord, openSession } from '../../src/store/records.ts';
import { parseLocalDateToNoonTs } from '../../src/retrieve/time.ts';
import { freshStore } from '../helpers.ts';

const TZ = 'Asia/Shanghai';
const NOW = Date.UTC(2026, 10, 29, 2, 0, 0) / 1000; // 2026-11-29 Sun 10:00 local
const day = (ymd: string) => parseLocalDateToNoonTs(ymd, TZ)!;

const SCHEDULE = `# Schedule

## Recurring

| ID | Arrangement | Day | Time | From | Through | Receipt |
| --- | --- | --- | --- | --- | --- | --- |

## Date overrides

| ID | Original date | Date | Time | Status | Receipt |
| --- | --- | --- | --- | --- | --- |

## History

| At | Record | Receipt | Operation | ID | Original date | Before | After |
| --- | --- | --- | --- | --- | --- | --- | --- |

## Dated events

| ID | Arrangement | Date | Time | Receipt |
| --- | --- | --- | --- | --- |
| dentist | 看牙医 | 2026-12-03 | 15:00 | |
`;

interface World { db: Db; ids: Record<string, string>; schedulePath: string; svc: (cfg?: ServiceConfig) => MemoryService }

function world(): World {
  const { db, dir } = freshStore();
  const s = openSession(db, 'seed', NOW - 86_400 * 30);
  const ids: Record<string, string> = {};
  let n = 0;
  const say = (text: string) => appendRecord(db, { session_id: s, role: 'user', source: 'user', content: text, ts: NOW - 86_400 * 20 + n++ }).record_id;
  const agenda = (key: string, text: string, input: Partial<CreateItemInput> & Pick<CreateItemInput, 'gist' | 'kind'>, from: string, to: string, precision: ItemRow['occurs_precision']) => {
    const row = createItem(db, {
      partition: 'user', source_type: 'user_stated', status: 'confirmed', importance: 2, visibility: 'open', tier: 'agenda',
      occurs_from_ts: day(from), occurs_to_ts: day(to), occurs_precision: precision!, evidence: [say(text)], ...input,
    } as CreateItemInput);
    ids[key] = row.item_id;
    return row;
  };
  agenda('picnic', '上周末和朋友去湖边公园野餐了。', { gist: '和朋友去湖边公园野餐', kind: 'event' }, '2026-11-21', '2026-11-22', 'weekend');
  agenda('trip', '下个月八号到十号要去杭州出差。', { gist: '去杭州出差', kind: 'plan' }, '2026-12-08', '2026-12-10', 'day');
  agenda('hospital', '这个月十号去医院复查了甲状腺，别跟别人说。', { gist: '去医院复查甲状腺', kind: 'event', visibility: 'private', category: 'health' }, '2026-11-10', '2026-11-10', 'day');
  agenda('therapy', '下个月二十号我要去做心理咨询。', { gist: '去做心理咨询', kind: 'plan', visibility: 'private', category: 'health' }, '2026-12-20', '2026-12-20', 'day');
  // A reschedule: only the current version may show.
  const concert = agenda('concert-old', '十二月五号去看演唱会。', { gist: '去看周末演唱会', kind: 'plan' }, '2026-12-05', '2026-12-05', 'day');
  ids['concert'] = supersede(db, concert.item_id, {
    partition: 'user', source_type: 'user_stated', status: 'confirmed', importance: 2, visibility: 'open', tier: 'agenda', kind: 'plan',
    gist: '去看改期后的演唱会', occurs_from_ts: day('2026-12-19'), occurs_to_ts: day('2026-12-19'), occurs_precision: 'day',
    evidence: [say('演唱会改到十九号了。')],
  }).item_id;
  // A cancelled plan keeps its dates; the gist says so (AG-1).
  const retreat = agenda('retreat-old', '十二月十二号去山里参加瑜伽静修。', { gist: '去山里参加瑜伽静修', kind: 'plan' }, '2026-12-12', '2026-12-13', 'weekend');
  ids['retreat'] = supersede(db, retreat.item_id, {
    partition: 'user', source_type: 'user_stated', status: 'confirmed', importance: 2, visibility: 'open', tier: 'agenda', kind: 'plan',
    gist: '山里瑜伽静修（已取消）', occurs_from_ts: day('2026-12-12'), occurs_to_ts: day('2026-12-13'), occurs_precision: 'weekend',
    evidence: [say('瑜伽静修取消了。')],
  }).item_id;
  agenda('forgotten', '十二月十五号去拍证件照。', { gist: '去照相馆拍证件照', kind: 'plan' }, '2026-12-15', '2026-12-15', 'day');
  agenda('dentist', '十二月三号下午去看牙医。', { gist: '去看牙医', kind: 'plan' }, '2026-12-03', '2026-12-03', 'day');
  agenda('month', '十二月要准备年终总结。', { gist: '准备年终总结', kind: 'plan' }, '2026-12-01', '2026-12-31', 'month');
  forgetItem(db, ids['forgotten']!, 'user');
  const schedulePath = join(dir, 'schedule.md');
  writeFileSync(schedulePath, SCHEDULE);
  const svc = (cfg: ServiceConfig = {}) => new MemoryService(db, { timezone: TZ, compile: { agenda: true }, ...cfg }, {}, { schedulePath });
  return { db, ids, schedulePath, svc };
}

let host = 0;
// AG-3 round 3: one-to-one turns (`dm`) unless a test passes another occasion; `null` sends none.
function ask(svc: MemoryService, text: string, agent = 'hermes', occasion: 'dm' | 'shared' | null = 'dm'): string {
  const s = svc.sessionOpen({ agent, host_session_id: `agenda-${++host}`, now: NOW });
  return svc.turnUser({ session_id: s.session_id, text, now: NOW + 1, ...(occasion && { occasion }) }).context;
}
const agendaOf = (context: string) => /<agenda>\n[\s\S]*?\n<\/agenda>/.exec(context)?.[0] ?? '';

test('scenario: 下个月有什么安排 lists next month, the schedule entry once, and the countdowns', () => {
  const w = world();
  const block = agendaOf(ask(w.svc(), '下个月有什么安排？'));
  assert.ok(block, 'agenda block rendered');
  assert.match(block, /^<agenda>\nDated timeline for this time question\. Statuses are computed from the memory's now/u);
  assert.ok(block.includes('- [2026-12-03 15:00, schedule, in 4 days] 看牙医'), block);
  assert.ok(!block.includes('] 去看牙医'), 'the agenda duplicate of the schedule entry is dropped');
  assert.ok(block.includes('- [2026-12-08 ~ 12-10, plan, in 9 days] 去杭州出差'), block);
  assert.ok(block.includes('- [2026-12, plan, upcoming] 准备年终总结'), 'month precision gets no day countdown');
  assert.equal(block.includes('Private lines'), block.includes(', private]'), 'the private note comes exactly with a private line');
  // An own-schedule question shows the owner's private row (the month block above may cut it for budget).
  const day20 = agendaOf(ask(w.svc(), '12月20号有什么安排？'));
  assert.ok(day20.includes('- [2026-12-20, plan, in 21 days, private] 去做心理咨询'), day20);
});

test('scenario: 上次去医院是什么时候 shows the private row in dm; a range question shows the range in dm only', () => {
  const w = world();
  const hit = agendaOf(ask(w.svc(), '我上次去医院是什么时候？'));
  assert.ok(hit.includes('- [2026-11-10, 19 days ago, private] 去医院复查甲状腺'), hit);
  assert.ok(hit.includes("Private lines are the user's own"), 'private note present with a private line');
  const range = agendaOf(ask(w.svc(), '这个月我都去了哪些地方？'));
  assert.ok(range.includes('和朋友去湖边公园野餐'), range);
  assert.ok(range.includes(', private] 去医院复查甲状腺'), 'round 3: no topic rule in dm');
  const shared = agendaOf(ask(w.svc(), '这个月我都去了哪些地方？', 'hermes', 'shared'));
  assert.ok(shared.includes('和朋友去湖边公园野餐') && !shared.includes('甲状腺') && !shared.includes('Private lines'), shared);
});

test('scenario: a reschedule shows only the current version; a cancelled plan shows as cancelled', () => {
  const w = world();
  const block = agendaOf(ask(w.svc(), '演唱会是哪天？'));
  assert.ok(block.includes('- [2026-12-19, plan, in 20 days] 去看改期后的演唱会'), block);
  assert.ok(!block.includes('2026-12-05'), 'the superseded version never renders');
  const retreat = agendaOf(ask(w.svc(), '瑜伽静修是什么时候？'));
  assert.ok(retreat.includes('- [2026-12-12 ~ 12-13, plan, in 13 days] 山里瑜伽静修（已取消）'), retreat);
  assert.equal(getItem(w.db, w.ids['concert']!)?.status, 'confirmed');
});

test('scenario: a forgotten row never appears', () => {
  const w = world();
  const block = ask(w.svc(), '我什么时候去拍证件照？下个月有什么安排？');
  assert.ok(!block.includes('证件照'), block);
});

test('scenario: a schedule.md entry with an agenda duplicate shows once', () => {
  const w = world();
  const block = agendaOf(ask(w.svc(), '下周有什么安排'));
  assert.equal(block.match(/牙医/gu)?.length, 1, block);
});

test('scenario (round 3): a shared turn never renders the private agenda; a dm turn does, whoever it is about', () => {
  const w = world();
  for (const q of ['我妹妹下个月什么时候去做心理咨询？', '我下个月什么时候去做心理咨询？']) {
    for (const occasion of ['shared', null] as const) assert.ok(!ask(w.svc(), q, 'hermes', occasion).includes('心理咨询'), `${occasion} ${q}`);
  }
  assert.ok(agendaOf(ask(w.svc(), '我妹妹下个月什么时候去做心理咨询？')).includes(', private] 去做心理咨询'));
  const own = agendaOf(ask(w.svc(), '我下个月什么时候去做心理咨询？'));
  assert.ok(own.includes('- [2026-12-20, plan, in 21 days, private] 去做心理咨询'), own);
});

test('scenario: with the switch off nothing changes; with it on an untriggered turn is unchanged', () => {
  const w = world();
  const off = (text: string) => ask(new MemoryService(w.db, { timezone: TZ }, {}, { schedulePath: w.schedulePath }), text);
  assert.ok(!off('下个月有什么安排？').includes('<agenda>'));
  for (const text of ['我今天很累', '湖边公园野餐好玩吗', 'next time let us go hiking']) {
    assert.equal(ask(w.svc(), text), off(text), text);
  }
});

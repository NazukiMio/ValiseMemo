// AG-3 items 1, 2 and 5: privacy by host-declared occasion (round 3), ranking and the private reservation on own-schedule
// questions, and the guide sentence about the memory's now. Invented content.
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { scheduleIntent } from '../../src/retrieve/agenda.ts';
import { AGENDA_GUIDE, AGENDA_PRIVATE_NOTE } from '../../src/retrieve/render.ts';
import { parseLocalDateToNoonTs } from '../../src/retrieve/time.ts';
import { detectTimeCue } from '../../src/retrieve/time-cues.ts';
import { MemoryService } from '../../src/service/api.ts';
import type { Db } from '../../src/store/db.ts';
import { createItem, type CreateItemInput, type ItemRow } from '../../src/store/items.ts';
import { appendRecord, openSession } from '../../src/store/records.ts';
import { freshStore } from '../helpers.ts';

const TZ = 'Asia/Shanghai';
const NOW = Date.UTC(2026, 10, 29, 2, 0, 0) / 1000; // 2026-11-29 Sun 10:00 local
const day = (ymd: string) => parseLocalDateToNoonTs(ymd, TZ)!;
const HEAD = '# Schedule\n\n## Recurring\n\n| ID | Arrangement | Day | Time | From | Through | Receipt |\n| --- | --- | --- | --- | --- | --- | --- |\n';
const MID = '\n## Date overrides\n\n| ID | Original date | Date | Time | Status | Receipt |\n| --- | --- | --- | --- | --- | --- |\n\n## History\n\n| At | Record | Receipt | Operation | ID | Original date | Before | After |\n| --- | --- | --- | --- | --- | --- | --- | --- |\n\n## Dated events\n\n| ID | Arrangement | Date | Time | Receipt |\n| --- | --- | --- | --- | --- |\n';

type Row = Partial<CreateItemInput> & { gist: string; from: string; to?: string };

function seed(db: Db, rows: Row[]): ItemRow[] {
  const s = openSession(db, 'seed', NOW - 86_400 * 30);
  return rows.map(({ from, to, ...r }, i) => createItem(db, {
    partition: 'user', source_type: 'user_stated', status: 'confirmed', importance: 2, visibility: 'open', tier: 'agenda', kind: 'event',
    occurs_from_ts: day(from), occurs_to_ts: day(to ?? from), occurs_precision: 'day',
    evidence: [appendRecord(db, { session_id: s, role: 'user', source: 'user', content: `${r.gist}。`, ts: NOW - 86_400 * 20 + i }).record_id], ...r,
  } as CreateItemInput));
}

function world(rows: Row[], dated = '', budgets: Record<string, number> = {}) {
  const { db, dir } = freshStore();
  seed(db, rows);
  const schedulePath = join(dir, 'schedule.md');
  writeFileSync(schedulePath, HEAD + MID + dated);
  const svc = new MemoryService(db, { timezone: TZ, compile: { agenda: true }, budgets }, {}, { schedulePath });
  let n = 0;
  // Every test turn is a one-to-one turn unless it says otherwise; `null` sends no occasion at all.
  return (text: string, occasion: 'dm' | 'shared' | null = 'dm') => {
    const s = svc.sessionOpen({ agent: 'hermes', host_session_id: `ag3-${++n}`, now: NOW });
    const r = svc.turnUser({ session_id: s.session_id, text, now: NOW + 1, ...(occasion && { occasion }) });
    return /<agenda>\n[\s\S]*?\n<\/agenda>/.exec(r.context)?.[0] ?? '';
  };
}
const lines = (block: string) => block.split('\n').filter((l) => l.startsWith('- '));
// ---- item 1: privacy by occasion (round 3, user decision 2026-11-30) ----
//
// No parsing of the turn decides privacy any more. In `dm` private rows render like open ones, marked, and schedule
// lines show on every time-cued turn; in `shared` (or with no occasion) only c1 rows render.

// The 48 own-schedule phrasings of the round-2 re-review (most showed nothing under the round-2 owner frame).
const OWN48 = [
  '下周三有空吗？', '明天有空吗？', '周末忙吗？', '下周忙不忙？', '明天有约吗？', '明天要上班吗？', '下周有没有安排？', '下周我得干啥？',
  '下周有什么要做的？', '明天有什么要注意的？', '下周有啥事要办？', '明天几点有事？', '下个月我要去哪？', '这周还有什么没做的？',
  '明天的安排', '下周的计划', '下周呢？', '那明天呢？', '明天有会吗？', '我下周有约吗', '周末有啥活动？', '明天有什么行程？',
  '今天还有什么事？', '下周我该准备什么？', '下周有哪些待办？', '下周要交什么？', '明天出门吗？',
  'Busy this weekend?', 'Am I free tomorrow?', "What's happening next month?", "What's going on next week?", 'Am I busy next week?',
  "What's on my calendar next week?", "What's on my plate this week?", 'Do I have any appointments tomorrow?', 'Any meetings tomorrow?',
  "What's next week look like?", 'How does my week look?', 'What should I prepare for next week?', 'Anything I need to do tomorrow?',
  'What am I up to this weekend?', "What's my schedule like tomorrow?", 'Do I have anything to do next week?', 'Anything due next week?',
  'Am I doing anything this weekend?', "What've I got next week?", 'What do I need to remember for tomorrow?', 'Plans for next week?',
];
// Someone else, a pronoun, an initial, a month-named person, a topic or a group (the round-2 and re-review repros).
const OTHERS = [
  '小王下个月有什么安排？', '帮我看看小王有什么安排？', '我想知道小王有什么打算', '帮我看看小王下个月有什么安排？', '帮我查一下老陈下周干嘛',
  '他下周有什么安排？', '她下个月有什么计划？', '他们这周末有什么安排？', '她下周有事吗？', '她们下个月有什么打算？', '那他下周呢？有什么安排？',
  '可可下周有什么安排？', '点点下个月有什么计划？', '你下周有什么安排？', '我和他下周有什么安排？', '读书会有什么安排？', '健身有什么计划吗？',
  "What's J doing next week?", 'Does K have anything on next week?', 'What does B have planned next month?',
  'What does June have planned next month?', "What's April doing next month?", 'What does August have on next month?', 'Does May have anything planned next month?',
  'Can you remind me what Mia has planned?', 'Tell me what Dan has planned', 'Remind me what Dan has on next month', 'Mia busy next month?',
  'What do you have planned next week?', 'Any plans for the book club?', "What's planned for the garden?",
];
// Phrasings on which the detector does not fire, or fires as a `when` question (rows by topic only): no private row
// is expected there. These are detector recall, reported under item 4, not privacy.
const NO_RANGE = (q: string) => !['range', 'plans'].includes(detectTimeCue(q, NOW, TZ).kind);

const PRIVATE: Row[] = [
  { gist: '去做心理咨询', from: '2026-11-29', kind: 'plan', visibility: 'private', category: 'health' },
  { gist: '去医院复查甲状腺', from: '2026-11-30', kind: 'plan', visibility: 'private', category: 'health' },
  { gist: '牙齿正畸复诊', from: '2026-12-02', kind: 'plan', visibility: 'private', category: 'health' },
  { gist: '皮肤科复诊', from: '2026-12-05', kind: 'plan', visibility: 'private', category: 'health' },
  { gist: '做胃镜检查', from: '2026-12-15', kind: 'plan', visibility: 'private', category: 'health' },
  { gist: '读书会讨论一本小说', from: '2026-12-10', kind: 'plan' },
  { gist: '公司年会', from: '2026-12-20', kind: 'event' },
];
const DENTIST = '| dentist | 看牙医 | 2026-12-03 | 15:00 | |\n';
const NOTE = AGENDA_PRIVATE_NOTE.trim();

test('item 1: dm shows the private row with its marker and note on every range or plans phrasing, own or not', () => {
  const ask = world(PRIVATE, DENTIST);
  const misses: string[] = [];
  for (const q of [...OWN48, ...OTHERS].filter((x) => !NO_RANGE(x))) {
    const block = ask(q, 'dm');
    if (!block.includes(', private] ') || !block.includes(NOTE)) misses.push(`${q}\n${block}`);
  }
  assert.deepEqual(misses, []);
});

test('item 1: shared and a missing occasion show no private row and no schedule line on any phrasing', () => {
  const ask = world(PRIVATE, DENTIST);
  for (const occasion of ['shared', null] as const) {
    for (const q of [...OWN48, ...OTHERS]) {
      const block = ask(q, occasion);
      assert.ok(!block.includes('private') && !block.includes('schedule'), `${occasion} ${q}: ${block}`);
      assert.ok(!/心理咨询|甲状腺|正畸|皮肤科|胃镜/.test(block), `${occasion} ${q}: ${block}`);
    }
  }
  // Open rows still render in shared.
  assert.ok(ask('下个月有什么安排？', 'shared').includes('公司年会'));
});

test('item 1: a c2 row (open, with a category) is dm-only; c1 rows render on both occasions', () => {
  const ask = world([{ gist: '去银行办理房贷续期', from: '2026-12-08', kind: 'plan', category: 'money' }, { gist: '公司年会', from: '2026-12-20', kind: 'event' }]);
  assert.ok(ask('下个月有什么安排？', 'dm').includes('房贷'));
  const shared = ask('下个月有什么安排？', 'shared');
  assert.ok(!shared.includes('房贷') && shared.includes('公司年会'), shared);
});

test('item 1: schedule lines show on every time-cued dm turn, ranked with the rest', () => {
  const ask = world([], DENTIST);
  for (const q of ['看牙医是下周几？', '小王下周有什么安排？', '下周有什么安排？', 'Anything on next week?']) {
    assert.ok(ask(q, 'dm').includes('schedule'), q);
    assert.ok(!ask(q, 'shared').includes('schedule'), q);
  }
});

test('item 1: the 200 budget is capacity only, from one closed schedule-intent class', () => {
  for (const q of ['下周有什么安排？', '明天有空吗？', 'Am I free tomorrow?', 'Any meetings tomorrow?', "What's on my calendar next week?", 'What do I have on next month?', "What's on next week?"]) assert.ok(scheduleIntent(q), q);
  for (const q of ['下周去哪玩？', 'What did I do last week?', '小王下个月结婚吗？']) assert.ok(!scheduleIntent(q), q);
});
// ---- item 2: ranking and the private reservation ----

test('item 2: day-level rows rank ahead of month-level rows on a range question', () => {
  const ask = world([
    { gist: '准备年终总结', from: '2026-12-01', to: '2026-12-31', occurs_precision: 'month', kind: 'plan' },
    { gist: '整理书房', from: '2026-12-01', to: '2026-12-31', occurs_precision: 'month', kind: 'plan' },
    { gist: '去杭州出差', from: '2026-12-04', kind: 'plan' },
  ]);
  const shown = lines(ask('下周有什么安排？'));
  assert.match(shown[0]!, /去杭州出差/, shown.join('\n'));
});

test('item 2: a schedule-intent month question in dm keeps the private appointment inside a tight budget (reservation)', () => {
  const rows: Row[] = ['准备年终总结报告', '整理书房和阳台', '学做几道新菜', '给爸妈买过冬的衣服', '读完那本历史书', '计划和朋友去爬山', '把旧手机卖掉']
    .map((gist) => ({ gist, from: '2026-12-01', to: '2026-12-31', occurs_precision: 'month' as const, kind: 'plan' as const }));
  rows.push({ gist: '去医院复查甲状腺', from: '2026-12-22', kind: 'plan', visibility: 'private', category: 'health' });
  const ask = world(rows, '', { agenda_own_tokens: 120 });
  for (const q of ['下个月有什么安排？', "What are my plans next month?"]) {
    const block = ask(q);
    assert.ok(block.includes(', private] 去医院复查甲状腺'), `${q}: ${block}`);
    assert.ok(block.includes('Private lines'), block);
  }
  // Round 3: in shared the private row never renders, reservation or not.
  assert.ok(!ask('下个月有什么安排？', 'shared').includes('甲状腺'));
});

test('item 2: schedule-intent plans and range turns use budgets.agenda_own_tokens (200); every other agenda render stays at 120', () => {
  const rows: Row[] = Array.from({ length: 10 }, (_, i) => ({ gist: `第${i + 1}个十二月的计划要去做`, from: `2026-12-${String(2 + i * 2).padStart(2, '0')}`, kind: 'plan' as const }));
  const tokens = (block: string) => lines(block).length;
  const own = world(rows)('下个月有什么安排？');
  const capped = world(rows, '', { agenda_own_tokens: 120 })('下个月有什么安排？');
  assert.ok(tokens(own) > tokens(capped), `${tokens(own)} vs ${tokens(capped)}`);
  // Round 3: the split is capacity only. A schedule-intent word gives 200 whoever the turn is about; without one, 120.
  assert.ok(lines(world(rows)('小王下个月有什么安排？')).length > lines(world(rows, '', { agenda_own_tokens: 120 })('小王下个月有什么安排？')).length);
  for (const q of ['下个月去哪？', 'Where am I going next month?']) {
    assert.equal(world(rows)(q), world(rows, '', { agenda_own_tokens: 120 })(q), q);
  }
});

// ---- item 5: the guide sentence ----

test('item 5: the guide says dates and ages are relative to the memory now', () => {
  assert.match(AGENDA_GUIDE, /dates and ages are relative to that now, not your own date\./);
  const block = world([{ gist: '去杭州出差', from: '2026-12-04', kind: 'plan' }])('下周有什么安排？');
  assert.ok(block.includes("computed from the memory's now; dates and ages are relative to that now"), block);
});

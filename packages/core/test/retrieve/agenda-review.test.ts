// AG-2 review fixes (A1–A3, B1–B3, D1, D2): each reviewer reproduction, asserting the correct behaviour. Invented content.
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { test } from 'node:test';
import { correctExperience } from '../../src/control/experience.ts';
import { listScheduleRange } from '../../src/control/schedule/schedule.ts';
import { scanAgenda } from '../../src/retrieve/agenda.ts';
import { resolveConfig } from '../../src/retrieve/config.ts';
import { hybridTopicFrame } from '../../src/retrieve/hybrid-policy.ts';
import { parseLocalDateToNoonTs } from '../../src/retrieve/time.ts';
import { detectTimeCue } from '../../src/retrieve/time-cues.ts';
import { MAIN } from '../../src/iam/builtin.ts';
import { MemoryService } from '../../src/service/api.ts';
import type { Db } from '../../src/store/db.ts';
import { createItem, getItem, type CreateItemInput, type ItemRow } from '../../src/store/items.ts';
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

function world(rows: Row[], recurring = '', dated = '') {
  const { db, dir } = freshStore();
  const items = seed(db, rows);
  const schedulePath = join(dir, 'schedule.md');
  writeFileSync(schedulePath, HEAD + recurring + MID + dated);
  const svc = new MemoryService(db, { timezone: TZ, compile: { agenda: true } }, {}, { schedulePath });
  let n = 0;
  // AG-3 round 3: one-to-one turns (`dm`) unless a test passes another occasion.
  const ask = (text: string, occasion: 'dm' | 'shared' = 'dm') => {
    const s = svc.sessionOpen({ agent: 'hermes', host_session_id: `rev-${++n}`, now: NOW });
    const r = svc.turnUser({ session_id: s.session_id, text, now: NOW + 1, occasion });
    return { block: /<agenda>\n[\s\S]*?\n<\/agenda>/.exec(r.context)?.[0] ?? '', ...r };
  };
  return { db, items, ask, schedulePath };
}
const lines = (block: string) => block.split('\n').filter((l) => l.startsWith('- '));

test('long rolling cues share one bounded window for timeline and schedule', () => {
  const { ask, schedulePath } = world([
    { gist: 'Willow workshop', from: '2027-11-29' },
    { gist: 'Cedar workshop', from: '2027-11-30' },
  ], '| daily | Morning walk | Daily | 08:00 | | | |\n',
  '| near | Indigo checkup | 2027-05-01 | 14:00 | |\n| far | Amber checkup | 2027-11-30 | 14:00 | |\n');
  const text = 'What are my plans for the next 500 years?';
  const cue = detectTimeCue(text, NOW, TZ);
  assert.ok(cue.kind === 'range');
  const schedule = listScheduleRange(schedulePath, cue.from, cue.to, TZ);
  assert.equal(schedule.recurring[0]?.dates.length, 366);
  assert.deepEqual(schedule.single.map(entry => entry.title), ['Indigo checkup']);
  const { block } = ask(text);
  assert.match(block, /Willow workshop/u);
  assert.match(block, /Indigo checkup/u);
  assert.doesNotMatch(block, /Cedar workshop|Amber checkup/u);
});

test('when cues search both agenda sources by topic within 365 days', () => {
  const { ask } = world([
    { gist: 'Violet appointment follow-up', from: '2027-11-29' },
    { gist: 'Violet appointment paperwork', from: '2027-11-30' },
  ], '',
  '| near | Violet appointment consult | 2027-05-01 | 14:00 | |\n| far | Violet appointment fitting | 2027-11-30 | 14:00 | |\n');
  const { block } = ask('My Violet appointment was in 2015. When is my next Violet appointment?');
  assert.match(block, /Violet appointment follow-up/u);
  assert.match(block, /Violet appointment consult/u);
  assert.doesNotMatch(block, /paperwork|fitting/u);
});

test('A1: a correction never targets a timeline row shown in <agenda>', () => {
  const { db, ask, items } = world([{ gist: '去杭州出差', from: '2026-12-02', kind: 'plan' }]);
  const r1 = ask('下周有什么安排？');
  assert.ok(r1.block.includes('去杭州出差'), r1.block);
  const sid = (db.prepare('SELECT session_id FROM injections WHERE injection_id = ?').get(r1.injection_id) as { session_id: string }).session_id;
  const corr = appendRecord(db, { session_id: sid, role: 'user', source: 'user', content: '不对，是去苏州出差。', ts: NOW + 2 });
  const res = correctExperience(db, { session_id: sid, record_id: corr.record_id, authorized: true, injectionIds: [r1.injection_id!] } as never,
    { target: '杭州出差', evidence: '不对，是去苏州出差。', replacement: '去苏州出差', mode: 'long_term' } as never) as { status: string };
  assert.notEqual(res.status, 'corrected');
  assert.equal(getItem(db, items[0]!.item_id)!.status, 'confirmed', 'the agenda row is untouched');
  assert.equal((db.prepare("SELECT count(*) n FROM items WHERE tier = 'memory' AND gist LIKE '%苏州%'").get() as { n: number }).n, 0, 'no dateless memory row');
});

test('A2 (round 3): in dm a private row the turn selects shows, marked, on any phrasing; in shared it never shows', () => {
  const priv = { visibility: 'private' as const, category: 'health' as const, kind: 'plan' as const };
  // Schedule questions: the private row in range shows in dm, marked private.
  const own: Array<[string, string]> = [
    ['日程安排：心理咨询', '下周我的日程安排是什么？'],
    ['下周的行程安排：做胃镜', '下周的行程安排有哪些？'],
    ['计划去做心理咨询', '下周有什么计划？'],
    ['看心理医生', '下周有什么安排？'],
    ['weekly schedule therapy session', "What's on my schedule next week?"],
    ['plan to see the therapist', 'What are my plans next week?'],
    ['scheduled a therapy session', 'Anything scheduled next week?'],
  ];
  for (const [gist, q] of own) {
    const block = world([{ gist, from: '2026-12-02', ...priv }]).ask(q).block;
    assert.ok(block.includes(`, private] ${gist}`), `${gist} <- ${q}: ${block}`);
    assert.ok(block.includes("Private lines are the user's own"), 'the private note comes with it');
  }
  // Content questions: no topic rule any more (round 3). A range question selects every row in range, private ones
  // included (dm); a `when` question selects rows by topic, so an unrelated private row stays out. Shared: never.
  const content: Array<[string, string, boolean]> = [
    ['去医院复查甲状腺', '上次去杭州是哪天？', false],
    ['去医院复查甲状腺', '这个月我去杭州玩了吗？', true],
    ['thyroid checkup at the hospital', 'When did I last go to Hangzhou?', false],
    ['thyroid checkup at the hospital', 'Did I visit Hangzhou this month?', true],
  ];
  for (const [gist, q, shown] of content) {
    const w = world([{ gist, from: '2026-11-10', ...priv, kind: 'event' }, { gist: gist.startsWith('去') ? '去杭州西湖玩' : 'trip to Hangzhou West Lake', from: '2026-11-12' }]);
    assert.equal(w.ask(q).block.includes(`, private] ${gist}`), shown, `${gist} <- ${q}`);
    assert.ok(!w.ask(q, 'shared').block.includes(gist), `shared: ${gist} <- ${q}`);
  }
  assert.ok(world([{ gist: '去做心理咨询', from: '2026-12-02', ...priv }]).ask('下周什么时候去做心理咨询？').block.includes(', private] 去做心理咨询'));
  // About someone else: dm shows it, marked (by design, round 3); shared never.
  for (const q of ['我妹妹下周有什么安排？', "What's on my sister's schedule next week?"]) {
    const w = world([{ gist: '去做心理咨询', from: '2026-12-02', ...priv }]);
    assert.ok(w.ask(q).block.includes(', private] 去做心理咨询'), q);
    assert.ok(!w.ask(q, 'shared').block.includes('心理咨询'), q);
  }
});

test('A3: a recurring arrangement is one line, schedule lines are capped at 3, and both sources interleave by relevance', () => {
  const recurring = ['| run | 晨跑 | Daily | 07:00 | | | |', '| yoga | 瑜伽课 | Fri | 19:00 | | | |', '| swim | 游泳 | Tue | 18:00 | | | |',
    '| wk | 周会 | Mon | 10:00 | | | |', '| piano | 钢琴课 | Wed | 17:00 | | | |'].join('\n') + '\n';
  const { ask } = world([{ gist: '去杭州西湖玩', from: '2026-11-21' }], recurring);
  // A content question leads with its topic; schedule entries follow it (dm only, round 3).
  const topical = lines(ask('我最近去杭州哪里玩了？').block);
  assert.equal(topical[0], '- [2026-11-21, 8 days ago] 去杭州西湖玩', topical.join('\n'));
  assert.equal(lines(ask('我最近去杭州哪里玩了？', 'shared').block).filter((l) => l.includes(', schedule')).length, 0);
  // The owner's own-schedule question lists the entries: a daily one is one line, at most 3 schedule lines.
  const block = ask('最近有什么安排？').block;
  const ls = lines(block);
  assert.equal(ls.filter((l) => l.includes('晨跑')).length, 1, 'daily entry collapsed to one line');
  assert.ok(ls.includes('- [daily 07:00, schedule] 晨跑'), block);
  assert.equal(ls.filter((l) => l.includes(', schedule')).length, 3, 'at most 3 schedule lines');
  const one = world([], '| rep | 年终总结汇报 | Fri | 16:00 | 2026-11-27 | 2026-11-27 | |\n').ask('这个月有什么安排？').block;
  assert.ok(one.includes('- [2026-11-27 16:00, schedule, 2 days ago] 年终总结汇报'), 'a single occurrence reads as a dated entry');
});

test('B1: detection is fast on very long input and still sees the question at the end', () => {
  const repeated = '今天'.repeat(84_000) + '？';
  const log = Array.from({ length: 12_000 }, (_, i) => `2026-11-${String(1 + (i % 28)).padStart(2, '0')} ok`).join('\n') + '\n这些日志是哪天的？';
  for (const text of [repeated, log]) {
    assert.ok(text.length >= 168_000);
    detectTimeCue(text, NOW, TZ); // warm the regexes
    const t0 = performance.now();
    const cue = detectTimeCue(text, NOW, TZ);
    const ms = performance.now() - t0;
    assert.ok(ms < 50, `${ms.toFixed(1)} ms`);
    assert.notEqual(cue.kind, 'none');
  }
});

test('B2: schedule de-duplication drops only a day-precision row on the entry\'s date with shared content', () => {
  const { ask } = world([
    { gist: '周会上被老板当众表扬', from: '2026-11-23' },
    { gist: '准备年终总结', from: '2026-11-01', to: '2026-11-30', occurs_precision: 'month' },
    { gist: '去看牙医', from: '2026-12-03', kind: 'plan' },
  ], '| wk | 周会 | Mon | 10:00 | | | |\n| rep | 年终总结汇报 | Fri | 16:00 | 2026-11-27 | 2026-11-27 | |\n', '| dentist | 看牙医 | 2026-12-03 | 15:00 | |\n');
  const nov = ask('这个月有什么安排？').block;
  assert.ok(nov.includes('] 周会上被老板当众表扬'), nov);
  assert.ok(nov.includes('] 准备年终总结'), 'a month-precision row is never hidden by a schedule entry');
  const dec = ask('下周有什么安排？').block;
  assert.equal(dec.match(/牙医/gu)?.length, 1, dec);
});

test('B3: the cue and its spans come from the narrowed text the scan matches on', () => {
  const { db } = freshStore();
  seed(db, [{ gist: '去杭州出差', from: '2026-12-08', kind: 'plan' }]);
  const text = '算了不说这个了。换个话题，下个月我要去哪里出差？';
  const narrowed = hybridTopicFrame(text).query;
  assert.notEqual(narrowed, text.normalize('NFKC'), 'the frame narrows this turn');
  const scan = scanAgenda(db, { query: text, now: NOW, tick: 1, config: resolveConfig({ timezone: TZ }), principal: MAIN, hybrid: true });
  assert.equal(scan.cue.kind, 'range');
  if (scan.cue.kind === 'range') {
    const [a, b] = scan.cue.spans[0]!;
    assert.equal(narrowed.normalize('NFKC').slice(a, b), '下个月');
  }
  assert.ok(scan.lines.some((l) => l.text.endsWith('] 去杭州出差')));
});

test('D1 (round 3): schedule lines show only in dm, whoever the turn is about; D2: contested rows stay hidden', () => {
  const { ask, db, items } = world([{ gist: '去杭州出差', from: '2026-12-08', kind: 'plan' }, { gist: '去上海开会', from: '2026-12-09', kind: 'plan' }],
    '', '| dentist | 看牙医 | 2026-12-03 | 15:00 | |\n');
  assert.ok(ask('我下个月有什么安排？').block.includes('看牙医'));
  assert.ok(ask('我妹妹下个月有什么安排？').block.includes('看牙医'));
  assert.ok(!ask('我妹妹下个月有什么安排？', 'shared').block.includes('看牙医'));
  assert.ok(!ask('我下个月有什么安排？', 'shared').block.includes('看牙医'));
  db.prepare("UPDATE items SET status = 'contested' WHERE item_id = ?").run(items[1]!.item_id);
  assert.ok(!ask('我下个月有什么安排？').block.includes('上海'));
});

test('compound time cues: overlapping windows include full span and disjoint windows exclude middle-gap noise', () => {
  const NOV15 = Date.UTC(2026, 10, 15, 12, 0, 0) / 1000; // 2026-11-15 Sun 20:00 Asia/Shanghai
  // 1) Overlapping compound ("下周和月底") includes both 11-18 and 11-28.
  {
    const { db } = freshStore();
    seed(db, [
      { gist: '下周三例行盘点', from: '2026-11-18', kind: 'plan' },
      { gist: '南京博物院借阅改期', from: '2026-11-28', kind: 'plan' },
      { gist: '十二月年终整理', from: '2026-12-10', kind: 'plan' },
    ]);
    const scan = scanAgenda(db, {
      query: '下周和月底我有什么安排？',
      now: NOV15,
      tick: 1,
      config: resolveConfig({ timezone: TZ }),
      principal: MAIN,
      hybrid: true,
      occasion: 'shared',
    });
    const text = scan.lines.map((l) => l.text).join('\n');
    assert.match(text, /下周三例行盘点/u);
    assert.match(text, /南京博物院借阅改期/u);
    assert.doesNotMatch(text, /十二月年终整理/u);
  }

  // 2) Disjoint compound ("明天和下个月底") excludes middle-gap rows and middle-gap single schedule entries,
  //    while collapsing a Daily recurring schedule entry into 1 line.
  {
    const { db, dir } = freshStore();
    const middleRows: Row[] = Array.from({ length: 12 }, (_, i) => ({
      gist: `中间空白期干扰安排第${i + 1}项`,
      from: `2026-11-${String(18 + (i % 10)).padStart(2, '0')}`,
      kind: 'plan',
    }));
    seed(db, [
      { gist: '明天上午去取样品', from: '2026-11-16', kind: 'plan' },
      ...middleRows,
      { gist: '下个月底提交年度报告', from: '2026-12-28', kind: 'plan' },
    ]);
    const schedulePath = join(dir, 'schedule.md');
    writeFileSync(
      schedulePath,
      HEAD +
        '| walk | 晨间散步 | Daily | 07:30 | | | |\n' +
        MID +
        '| mid | 中间期看展 | 2026-11-25 | 14:00 | |\n' +
        '| end | 年底体检 | 2026-12-29 | 09:00 | |\n',
    );
    const svc = new MemoryService(db, { timezone: TZ, compile: { agenda: true }, budgets: { agenda_own_tokens: 120 } }, {}, { schedulePath });
    const s = svc.sessionOpen({ agent: 'hermes', host_session_id: 'disjoint-1', now: NOV15 });
    const r = svc.turnUser({ session_id: s.session_id, text: '明天和下个月底有什么安排？', now: NOV15 + 1, occasion: 'dm' });
    const block = /<agenda>\n[\s\S]*?\n<\/agenda>/.exec(r.context)?.[0] ?? '';
    assert.match(block, /明天上午去取样品/u);
    assert.match(block, /下个月底提交年度报告/u);
    assert.match(block, /年底体检/u);
    assert.doesNotMatch(block, /中间空白期干扰安排|中间期看展/u);
    assert.equal(block.match(/晨间散步/gu)?.length ?? 0, 1, block);
    assert.ok(block.includes('[daily 07:30, schedule] 晨间散步'), block);
  }
});

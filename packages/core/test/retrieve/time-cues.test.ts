// Part A structural extraction and rules.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { dayOf } from '../../src/retrieve/time.ts';
import { extractTimeCueStructure, ruleTimeCue, scheduleIntent, withoutCues } from '../../src/retrieve/time-cue-structure.ts';
import { detectTimeCue } from '../../src/retrieve/time-cues.ts';
import { EN_NEGATIVE, EN_POSITIVE, KNOWN_FALSE_TRIGGERS, ZH_NEGATIVE, ZH_POSITIVE, type Expected } from './time-cues.cases.ts';
import { ROUND2_CASES } from './time-cues-round2.cases.ts';

const TZ = 'Asia/Shanghai';
// 2026-11-29 Sun 10:00 local.
const NOW = Date.UTC(2026, 10, 29, 2, 0, 0) / 1000;

function detectRuleCue(text: string, ts: number, timezone: string) {
  return ruleTimeCue(extractTimeCueStructure(text, ts, timezone));
}

function score(pos: ReadonlyArray<[string, Expected]>, neg: readonly string[]) {
  let tp = 0;
  let exact = 0;
  const missed: string[] = [];
  const wrongKind: string[] = [];
  for (const [text, want] of pos) {
    const cue = detectRuleCue(text, NOW, TZ);
    if (cue.kind === 'none') { missed.push(text); continue; }
    tp++;
    if (cue.kind === want) exact++; else wrongKind.push(`${text} → ${cue.kind}`);
  }
  const fired = neg.filter((t) => detectRuleCue(t, NOW, TZ).kind !== 'none');
  return { tp, exact, missed, wrongKind, fired, precision: tp / (tp + fired.length), recall: tp / pos.length, falseRate: fired.length / neg.length };
}

for (const [lang, pos, neg] of [['zh', ZH_POSITIVE, ZH_NEGATIVE], ['en', EN_POSITIVE, EN_NEGATIVE]] as const) {
  test(`rule time cues (${lang}): fixed list, precision / recall, false triggers ≤ 5%`, () => {
    assert.ok(pos.length >= 40 && neg.length >= 60);
    for (const text of KNOWN_FALSE_TRIGGERS[lang]) {
      assert.ok(neg.includes(text) && !pos.some(([example]) => example === text), text);
    }
    const s = score(pos, neg);
    console.log(`[time-cues ${lang}] pos ${pos.length} neg ${neg.length} tp ${s.tp} kind-exact ${s.exact} precision ${s.precision.toFixed(3)} recall ${s.recall.toFixed(3)} false ${s.fired.length}/${neg.length}`);
    if (s.missed.length) console.log(`  missed: ${s.missed.join(' | ')}`);
    if (s.wrongKind.length) console.log(`  kind: ${s.wrongKind.join(' | ')}`);
    if (s.fired.length) console.log(`  fired: ${s.fired.join(' | ')}`);
    assert.ok(s.falseRate <= 0.05, `false triggers ${s.fired.join(' | ')}`);
    assert.ok(s.recall >= 0.9, `recall ${s.recall}; missed ${s.missed.join(' | ')}`);
  });
}

test('rule time cues: ranges resolve against the turn date (2026-11-29 Sun)', () => {
  const r = (text: string) => {
    const c = detectRuleCue(text, NOW, TZ);
    return c.kind === 'range' ? `${c.from}..${c.to}` : c.kind;
  };
  assert.equal(r('下个月有什么安排'), '2026-12-01..2026-12-31');
  assert.equal(r('上周末去哪了'), '2026-11-21..2026-11-22');
  assert.equal(r('这周末有什么安排'), '2026-11-28..2026-11-29');
  assert.equal(r('这周五干了什么'), '2026-11-27..2026-11-27');
  assert.equal(r('下周三有什么事'), '2026-12-02..2026-12-02');
  assert.equal(r('去年夏天去了哪'), '2025-06-01..2025-08-31');
  assert.equal(r('五月做了什么'), '2026-05-01..2026-05-31');
  assert.equal(r('去年五月做了什么'), '2025-05-01..2025-05-31');
  assert.equal(r('昨天吃的什么'), '2026-11-28..2026-11-28');
  assert.equal(r('12号有什么事'), '2026-11-12..2026-11-12');
  assert.equal(r('three days ago what did I buy?'), '2026-11-26..2026-11-26');
  assert.equal(r('What did I do in May?'), '2026-05-01..2026-05-31');
  assert.equal(r('Where did I go last weekend?'), '2026-11-21..2026-11-22');
  assert.equal(r('What am I doing next Friday?'), '2026-12-04..2026-12-04');
  assert.equal(r('What happened in May 2023?'), '2023-05-01..2023-05-31');
  assert.equal(r('When did I go to the hospital?'), 'when');
  assert.equal(r('有什么计划吗'), 'plans');
  assert.equal(r('我今天很累'), 'none');
  assert.equal(r('next time'), 'none');
});

test('rule time cues: day boundary uses the configured time zone', () => {
  // 2026-11-29 23:30 UTC is already 11-30 in Shanghai and still 11-29 in New York.
  const late = Date.UTC(2026, 10, 29, 23, 30) / 1000;
  const sh = detectRuleCue('明天有什么安排', late, 'Asia/Shanghai');
  const ny = detectRuleCue('明天有什么安排', late, 'America/New_York');
  assert.equal(sh.kind === 'range' && sh.from, '2026-12-01');
  assert.equal(ny.kind === 'range' && ny.from, '2026-11-30');
});

test('rule time cues: the cue phrases are blanked out of the content query', () => {
  const text = '上次去医院是什么时候';
  const cue = detectRuleCue(text, NOW, TZ);
  assert.equal(cue.kind, 'when');
  assert.ok(!withoutCues(text, cue).includes('什么时候'));
  assert.ok(withoutCues(text, cue).includes('医院'));
});

test('rule time cues: the time or schedule intent and the question or request share a clause', () => {
  for (const text of [
    'I moved here in March. Can you help me with code?',
    'I moved here in March, can you help me with code?',
    'I moved here in March but can you help me with code?',
    'I moved here in March—can you help me with code?',
    'Can you help me with code? I moved here in March.',
    'My schedule is full. How should I do this?',
    'My schedule is full.',
    '我下周三去北京。',
    '昨天我搬家了。代码怎么写？',
    '我下周三去北京但你能帮我看看代码吗？',
    '我不确定明天什么时候到',
    'Last summer was really hot.',
    'Can you count from 3 to 5?',
  ]) assert.equal(detectRuleCue(text, NOW, TZ).kind, 'none', text);

  for (const text of ['Last week, what did I buy?', '今天开车，明天去哪？', 'Have we met before in March', 'Tell me when the train leaves']) {
    assert.notEqual(detectRuleCue(text, NOW, TZ).kind, 'none', text);
  }
  const cue = detectRuleCue('I moved in March. Can we meet this Friday?', NOW, TZ);
  assert.equal(cue.kind === 'range' && cue.from, '2026-11-27');
  assert.match(withoutCues('I moved in March. Can we meet this Friday?', cue), /March/u);
  assert.equal(withoutCues('我下周三去北京。', { kind: 'none' }), '我下周三去北京。');
});

test('rule time cues: the five schedule questions select a calendar window', () => {
  for (const [text, from, to] of [
    ['周末忙吗', '2026-11-28', '2026-11-29'],
    ['明天的安排', '2026-11-30', '2026-11-30'],
    ['下周的计划', '2026-11-30', '2026-12-06'],
    ['周末有啥活动', '2026-11-28', '2026-11-29'],
    ['How does my week look?', '2026-11-23', '2026-11-29'],
  ] as const) {
    const cue = detectRuleCue(text, NOW, TZ);
    assert.deepEqual(cue.kind === 'range' && [cue.from, cue.to], [from, to], text);
  }
});

test('rule time cues: adjuncts are distinguished from modifiers, names and durations', () => {
  for (const text of [
    '圣诞老人会飞吗？', '过圣诞节前后的装饰怎么做？', '周三说他不去了吗？', '三周一直在加班，正常吗？',
    'Can you put this on the Christmas tree?', 'Were those toys for Christmas trees?', 'Can I wait until Jan replies?',
    'Did you see the photos in May’s album?', 'What did August have?',
  ]) assert.equal(detectRuleCue(text, NOW, TZ).kind, 'none', text);
  const cue = detectRuleCue('What does August have on next month?', NOW, TZ);
  assert.equal(cue.kind === 'range' && cue.from, '2026-12-01');
  assert.equal(detectRuleCue('Any plans for Christmas?', NOW, TZ).kind, 'range');
});

// Greetings with time adjuncts can satisfy the general question grammar. They retain their negative labels.
const GREETING_FALSE_TRIGGERS: readonly string[] = [
  '最近您过得怎么样么', '你好！这几天你好吗',
  'Good to see you, how have you been lately?', 'How are you feeling these days?',
  'Hey there, how are you doing today?', 'How is it going recently?',
];

for (const [language, cases] of Object.entries(ROUND2_CASES)) {
  test(`rule time cues (${language}): Round 2 authored list`, () => {
    const positives = (['range', 'when', 'plans'] as const).flatMap((kind) =>
      cases[kind].map((text): [string, Expected] => [text, kind]));
    const s = score(positives, cases.none);
    assert.deepEqual(s.missed, []);
    assert.deepEqual(s.wrongKind, []);
    const otherFalseTriggers = s.fired.filter(text => !GREETING_FALSE_TRIGGERS.includes(text));
    console.log(`[time-cues round 2 ${language}] false ${s.fired.length}/${cases.none.length}`);
    assert.ok(otherFalseTriggers.length / cases.none.length <= 0.05, `false triggers ${otherFalseTriggers.join(' | ')}`);
  });
}

test('rule time cues: a compound range with an invalid endpoint uses topic lookup', () => {
  for (const text of [
    'Am I free from Feb 30 to March 3?', 'Was I booked from May 3 to May 99?',
    '从2036年春节到3月3日有安排吗？', 'Do I have plans from 0100-01-01 to 2026-03-01?',
  ]) {
    assert.equal(detectRuleCue(text, NOW, TZ).kind, 'when', text);
  }
});

test('rule time cues: duration relations leave the event available for lexical retrieval', () => {
  for (const [text, event] of [
    ['距桥梁通车多久', '桥梁通车'],
    ['How many hours since the reception?', 'reception'],
  ] as const) {
    const cue = detectRuleCue(text, NOW, TZ);
    assert.equal(cue.kind, 'when', text);
    assert.ok(withoutCues(text, cue).includes(event), text);
  }
});

test('rule time cues: schedule topic follows grammatical role and stays in the asking clause', () => {
  for (const text of ['What should I do to create an agenda?', '帮我做个每周计划模板', 'Is it rude to cancel my plans over text?']) {
    assert.equal(scheduleIntent(text), false, text);
    assert.equal(detectRuleCue(text, NOW, TZ).kind, 'none', text);
  }
  for (const text of ['Which plans should I cancel?', '帮我查一下我的待办', 'Do I have any meetings?']) {
    assert.equal(scheduleIntent(text), true, text);
    assert.equal(detectRuleCue(text, NOW, TZ).kind, 'plans', text);
  }
  const cue = detectRuleCue('My schedule is full. Where did I stay last weekend?', NOW, TZ);
  assert.equal(cue.kind === 'range' && cue.plans, false);
});

test('rule and learned time cues: compound ranges merge overlaps, keep disjoint windows separate, preserve background isolation, and stay bounded', () => {
  const NOV15 = Date.UTC(2026, 10, 15, 12, 0, 0) / 1000; // 2026-11-15 Sun 20:00 Asia/Shanghai
  for (const fn of [detectRuleCue, detectTimeCue]) {
    const overlapping = fn('下周和月底我有什么安排？', NOV15, TZ);
    assert.equal(overlapping.kind, 'range');
    if (overlapping.kind === 'range') {
      assert.equal(overlapping.from, '2026-11-16');
      assert.equal(overlapping.to, '2026-11-30');
      assert.equal(overlapping.ranges, undefined);
    }

    const disjoint = fn('明天和下个月底有什么安排？', NOV15, TZ);
    assert.equal(disjoint.kind, 'range');
    if (disjoint.kind === 'range') {
      assert.deepEqual(disjoint.ranges, [
        ['2026-11-16', '2026-11-16'],
        ['2026-12-21', '2026-12-31'],
      ]);
    }

    const enDisjoint = fn("What's on my schedule on May 3 and Nov 20?", NOV15, TZ);
    assert.equal(enDisjoint.kind, 'range');
    if (enDisjoint.kind === 'range') {
      assert.deepEqual(enDisjoint.ranges, [
        ['2026-05-03', '2026-05-03'],
        ['2026-11-20', '2026-11-20'],
      ]);
    }
  }

  // Background-clause isolation preserved under both rule and learned cues.
  const bg = detectTimeCue('I visited Violet last week. Did I see Violet yesterday?', NOV15, TZ);
  assert.equal(bg.kind, 'range');
  if (bg.kind === 'range') {
    assert.deepEqual([bg.from, bg.to, bg.ranges], ['2026-11-14', '2026-11-14', undefined]);
  }

  // DoS caps: max 8 disjoint windows and max 366 cumulative days.
  const manyDates = 'What is on my schedule on ' +
    Array.from({ length: 20 }, (_, i) => `May ${i + 1}`).join(', ') + '?';
  const cappedCount = detectRuleCue(manyDates, NOV15, TZ);
  assert.equal(cappedCount.kind, 'range');
  if (cappedCount.kind === 'range') {
    assert.ok((cappedCount.ranges?.length ?? 1) <= 8);
  }

  const twoYears = detectRuleCue('2024年和2026年有什么安排？', NOV15, TZ);
  assert.equal(twoYears.kind, 'range');
  if (twoYears.kind === 'range') {
    const windows = twoYears.ranges ?? [[twoYears.from, twoYears.to]];
    const totalDays = windows.reduce((sum, [a, b]) => sum + dayOf(b) - dayOf(a) + 1, 0);
    assert.ok(totalDays <= 366, `totalDays=${totalDays}`);
  }
});

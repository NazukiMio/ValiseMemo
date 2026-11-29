// AG-2: the time-cue detector on a fixed list (≥ 40 positive, ≥ 60 negative per language), plus resolved ranges.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CUE_RULES, detectTimeCue, withoutCues } from '../../src/retrieve/time-cues.ts';
import { EN_NEGATIVE, EN_POSITIVE, ZH_NEGATIVE, ZH_POSITIVE, type Expected } from './time-cues.cases.ts';

const TZ = 'Asia/Shanghai';
// 2026-11-29 Sun 10:00 local.
const NOW = Date.UTC(2026, 10, 29, 2, 0, 0) / 1000;

function score(pos: ReadonlyArray<[string, Expected]>, neg: readonly string[]) {
  let tp = 0;
  let exact = 0;
  const missed: string[] = [];
  const wrongKind: string[] = [];
  for (const [text, want] of pos) {
    const cue = detectTimeCue(text, NOW, TZ);
    if (cue.kind === 'none') { missed.push(text); continue; }
    tp++;
    if (cue.kind === want) exact++; else wrongKind.push(`${text} → ${cue.kind}`);
  }
  const fired = neg.filter((t) => detectTimeCue(t, NOW, TZ).kind !== 'none');
  return { tp, exact, missed, wrongKind, fired, precision: tp / (tp + fired.length), recall: tp / pos.length, falseRate: fired.length / neg.length };
}

for (const [lang, pos, neg] of [['zh', ZH_POSITIVE, ZH_NEGATIVE], ['en', EN_POSITIVE, EN_NEGATIVE]] as const) {
  test(`time cues (${lang}): fixed list, precision / recall, false triggers ≤ 5%`, () => {
    assert.ok(pos.length >= 40 && neg.length >= 60);
    const s = score(pos, neg);
    console.log(`[time-cues ${lang}] pos ${pos.length} neg ${neg.length} tp ${s.tp} kind-exact ${s.exact} precision ${s.precision.toFixed(3)} recall ${s.recall.toFixed(3)} false ${s.fired.length}/${neg.length}`);
    if (s.missed.length) console.log(`  missed: ${s.missed.join(' | ')}`);
    if (s.wrongKind.length) console.log(`  kind: ${s.wrongKind.join(' | ')}`);
    if (s.fired.length) console.log(`  fired: ${s.fired.join(' | ')}`);
    assert.ok(s.falseRate <= 0.05, `false triggers ${s.fired.join(' | ')}`);
    assert.ok(s.recall >= 0.9, `recall ${s.recall}; missed ${s.missed.join(' | ')}`);
  });
}

test('time cues: ranges resolve against the turn date (2026-11-29 Sun)', () => {
  const r = (text: string) => {
    const c = detectTimeCue(text, NOW, TZ);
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

test('time cues: day boundary uses the configured time zone', () => {
  // 2026-11-29 23:30 UTC is already 11-30 in Shanghai and still 11-29 in New York.
  const late = Date.UTC(2026, 10, 29, 23, 30) / 1000;
  const sh = detectTimeCue('明天有什么安排', late, 'Asia/Shanghai');
  const ny = detectTimeCue('明天有什么安排', late, 'America/New_York');
  assert.equal(sh.kind === 'range' && sh.from, '2026-12-01');
  assert.equal(ny.kind === 'range' && ny.from, '2026-11-30');
});

test('time cues: the cue phrases are blanked out of the content query', () => {
  const text = '上次去医院是什么时候';
  const cue = detectTimeCue(text, NOW, TZ);
  assert.equal(cue.kind, 'when');
  assert.ok(!withoutCues(text, cue).includes('什么时候'));
  assert.ok(withoutCues(text, cue).includes('医院'));
});

test('time cues: one table, every rule has a unique id and a resolver exactly when it is a range', () => {
  const ids = new Set<string>();
  for (const r of CUE_RULES) {
    assert.ok(!ids.has(r.id), r.id);
    ids.add(r.id);
    assert.equal(r.kind === 'range', !!r.resolve, r.id);
    assert.ok(r.pattern.global, `${r.id} must be global`);
  }
});

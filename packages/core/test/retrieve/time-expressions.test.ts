import assert from 'node:assert/strict';
import { test } from 'node:test';
import { dayOf } from '../../src/retrieve/time.ts';
import { resolveTimeExpressions, type TimeContext } from '../../src/retrieve/time-expressions.ts';

const now = { ts: Date.UTC(2026, 9, 22, 12) / 1000, timezone: 'UTC' };
const dates = (text: string, context: TimeContext = now) =>
  resolveTimeExpressions(text, context).map(({ from, to, precision }) => [from, to, precision]);

test('calendar expressions use the local day across midnight, DST and year rollover', () => {
  assert.deepEqual(dates('上周三'), [['2026-10-14', '2026-10-14', 'day']]);
  assert.deepEqual(dates('下星期三'), [['2026-10-28', '2026-10-28', 'day']]);
  assert.deepEqual(dates('this coming Thursday'), [['2026-10-29', '2026-10-29', 'day']]);
  assert.deepEqual(dates('Friday night'), [['2026-10-16', '2026-10-23', 'approx']]);
  const midnight = Date.UTC(2026, 11, 31, 23, 30) / 1000;
  assert.deepEqual(dates('tomorrow', { ts: midnight, timezone: 'Europe/Madrid' }), [['2027-01-02', '2027-01-02', 'day']]);
  assert.deepEqual(dates('tomorrow', { ts: midnight, timezone: 'America/New_York' }), [['2027-01-01', '2027-01-01', 'day']]);
  const spring = { ts: Date.UTC(2026, 2, 8, 4, 30) / 1000, timezone: 'America/New_York' };
  assert.deepEqual(dates('in two days', spring), [['2026-03-09', '2026-03-09', 'day']]);
});

test('write-side direction selects the past or future occurrence of an unqualified date', () => {
  const dec = { ...now, ts: Date.UTC(2026, 11, 30, 12) / 1000, direction: 'future' } as const;
  const jan = { ...now, ts: Date.UTC(2027, 0, 3, 12) / 1000, direction: 'past' } as const;
  assert.deepEqual(dates('Friday', { ...now, direction: 'past' }), [['2026-10-16', '2026-10-16', 'day']]);
  assert.deepEqual(dates('周五', { ...now, direction: 'future' }), [['2026-10-23', '2026-10-23', 'day']]);
  assert.deepEqual(dates('January 5', dec), [['2027-01-05', '2027-01-05', 'day']]);
  assert.deepEqual(dates('December 31', jan), [['2026-12-31', '2026-12-31', 'day']]);
  assert.deepEqual(dates('January 5, 2024', dec), [['2024-01-05', '2024-01-05', 'day']]);
  assert.deepEqual(dates('January 5', { ...dec, direction: undefined }), [['2026-01-05', '2026-01-05', 'day']]);
  assert.deepEqual(dates('Christmas', dec), [['2027-12-25', '2027-12-25', 'day']]);
  assert.deepEqual(dates('圣诞节', jan), [['2026-12-25', '2026-12-25', 'day']]);
  assert.deepEqual(dates('from Dec 29 through Jan 2', jan), [['2026-12-29', '2027-01-02', 'approx']]);
  assert.deepEqual(dates('from Jan 5 through Jan 7', dec), [['2027-01-05', '2027-01-07', 'approx']]);
});

test('calendar expressions compose numerals, units, dayparts and validated dates', () => {
  assert.deepEqual(dates('二十三天后'), [['2026-11-14', '2026-11-14', 'day']]);
  assert.deepEqual(dates('半天前'), [['2026-10-21', '2026-10-22', 'approx']]);
  assert.deepEqual(dates('in a few days'), [['2026-10-25', '2026-10-25', 'approx']]);
  assert.deepEqual(dates('this afternoon'), [['2026-10-22', '2026-10-22', 'day']]);
  assert.deepEqual(dates('in half a day'), [['2026-10-22', '2026-10-23', 'approx']]);
  assert.deepEqual(dates('the twenty-first'), [['2026-10-21', '2026-10-21', 'day']]);
  assert.deepEqual(dates('the twelfth'), [['2026-10-12', '2026-10-12', 'day']]);
  assert.deepEqual(dates('五月三号下午'), [['2026-05-03', '2026-05-03', 'day']]);
  assert.deepEqual(dates('October 2025'), [['2025-10-01', '2025-10-31', 'month']]);
  assert.deepEqual(dates('2024/02/29'), [['2024-02-29', '2024-02-29', 'day']]);
  assert.deepEqual(dates('2026-02-29 / 13月2日 / November 31 / 00号 / 5月0日 / 5月32日'), []);
  const jan31 = { ts: Date.UTC(2024, 0, 31, 12) / 1000, timezone: 'UTC' };
  assert.deepEqual(dates('in one month', jan31), [['2024-02-14', '2024-03-15', 'approx']]);
  assert.deepEqual(dates('in one year', { ...jan31, ts: Date.UTC(2024, 1, 29, 12) / 1000 }), [['2024-08-30', '2025-08-29', 'approx']]);
});

test('calendar expressions keep normalized spans and combine shared date fields in ranges', () => {
  const text = '📅 从５月３日到５日；下周三下午；May 3–5, 2027';
  const expressions = resolveTimeExpressions(text, now);
  assert.deepEqual(expressions.map(({ span: [a, b] }) => text.normalize('NFKC').slice(a, b)),
    ['从5月3日到5日', '下周三下午', 'May 3–5, 2027']);
  assert.deepEqual(dates(text), [
    ['2026-05-03', '2026-05-05', 'approx'],
    ['2026-10-28', '2026-10-28', 'day'],
    ['2027-05-03', '2027-05-05', 'approx'],
  ]);
  assert.deepEqual(dates('from 3 to 5 May'), [['2026-05-03', '2026-05-05', 'approx']]);
  assert.deepEqual(dates('from Dec 29 through Jan 2'), [['2026-12-29', '2027-01-02', 'approx']]);
  assert.deepEqual(dates('count from 3 to 5'), []);
});

test('calendar expressions use calendar subdivisions, holiday rules and recent windows', () => {
  assert.deepEqual(dates('下个月中旬'), [['2026-11-11', '2026-11-20', 'approx']]);
  assert.deepEqual(dates('late October'), [['2026-10-21', '2026-10-31', 'approx']]);
  assert.deepEqual(dates('before the end of the year', { ...now, direction: 'future' }), [['2026-10-22', '2026-12-30', 'approx']]);
  assert.deepEqual(dates('年底之前', { ...now, direction: 'future' }), [['2026-10-22', '2026-12-30', 'approx']]);
  assert.deepEqual(dates('after last Friday', { ...now, direction: 'past' }), [['2026-10-16', '2026-10-22', 'approx']]);
  assert.deepEqual(dates('去年冬天'), [['2025-12-01', '2026-02-28', 'season']]);
  assert.deepEqual(dates('last Thanksgiving'), [['2025-11-27', '2025-11-27', 'day']]);
  assert.deepEqual(dates('国庆'), [['2026-10-01', '2026-10-07', 'approx']]);
  assert.deepEqual(dates('最近'), [['2026-09-22', '2026-10-22', 'approx']]);
  assert.deepEqual(dates('这几天', { ...now, schedule: true }), [['2026-10-15', '2026-10-29', 'approx']]);
});

test('rolling spans and relative boundaries keep adjacent calendar words in one expression', () => {
  for (const [text, from, to, precision] of [
    ['未来两周', '2026-10-22', '2026-11-04', 'approx'],
    ['接下来几个月', '2026-10-22', '2027-01-21', 'approx'],
    ['最近一周', '2026-10-16', '2026-10-22', 'approx'],
    ['过两天', '2026-10-24', '2026-10-24', 'day'],
    ['过几天', '2026-10-25', '2026-10-25', 'approx'],
    ['去年这时候', '2025-10-01', '2025-10-31', 'approx'],
    ['春天那会儿', '2026-03-01', '2026-05-31', 'season'],
    ['明早', '2026-10-23', '2026-10-23', 'day'],
    ['等会儿', '2026-10-22', '2026-10-22', 'approx'],
    ['月底', '2026-10-21', '2026-10-31', 'approx'],
    ['下个月中', '2026-11-11', '2026-11-20', 'approx'],
    ['年底', '2026-09-02', '2026-12-31', 'approx'],
    ['next fortnight', '2026-10-22', '2026-11-04', 'approx'],
    ['in a fortnight', '2026-11-05', '2026-11-05', 'day'],
    ['the coming months', '2026-10-22', '2027-01-21', 'approx'],
    ['the week after next', '2026-11-02', '2026-11-08', 'week'],
    ['the Monday after next', '2026-11-02', '2026-11-02', 'day'],
    ['end of month', '2026-10-21', '2026-10-31', 'approx'],
    ['month-end', '2026-10-21', '2026-10-31', 'approx'],
    ['back in March', '2026-03-01', '2026-03-31', 'month'],
    ['back in 2020', '2020-01-01', '2020-12-31', 'year'],
    ['the week before Thanksgiving', '2026-11-16', '2026-11-22', 'week'],
    ['after lunch', '2026-10-22', '2026-10-22', 'day'],
    ['after lunch tomorrow', '2026-10-23', '2026-10-23', 'day'],
    ['tomorrow after lunch', '2026-10-23', '2026-10-23', 'day'],
  ] as const) {
    const [time, ...rest] = resolveTimeExpressions(text, now);
    assert.deepEqual(rest, [], text);
    assert.deepEqual(time, { from, to, precision, span: [0, text.length] }, text);
  }
  assert.deepEqual(dates('年底的验收是谁负责的'), [['2026-09-02', '2026-12-31', 'approx']]);
});

test('holiday aliases, year modifiers and table endpoints resolve to Gregorian observance dates', () => {
  for (const [text, day] of [
    ['春节', '2027-02-07'], ['2020年春节', '2020-01-25'],
    ['去年的端午', '2025-05-31'], ['2024年清明节', '2024-04-04'],
    ['2035年端午节', '2035-06-10'], ['来年中秋节', '2027-09-15'],
    ['2035年清明', '2035-04-05'], ['last Fourth of July', '2025-07-04'],
    ['the 4th of July', '2026-07-04'], ['the Fourth of July 2029', '2029-07-04'],
  ] as const) assert.deepEqual(dates(text), [[day, day, 'day']], text);
  assert.deepEqual(dates('2019年中秋 / 2036年春节'), []);
  assert.deepEqual(dates('春节联欢会 / 端午节粽子 / Fourth of July fireworks'), []);
});

test('scan windows use 366 inclusive days and preserve the original expression span', () => {
  for (const [text, from, to] of [
    ['the next 500 years', '2026-10-22', '2027-10-22'],
    ['the last 1024 years', '2025-10-22', '2026-10-22'],
    ['the next 1,000 days', '2026-10-22', '2027-10-22'],
    ['from 2024-01-01 to 2026-01-02', '2024-07-02', '2025-07-02'],
    ['before 2026-03-01', '2025-02-28', '2026-02-28'],
  ] as const) {
    const [time] = resolveTimeExpressions(text, now);
    assert.deepEqual(time, { from, to, precision: 'approx', span: [0, text.length] }, text);
    assert.equal(dayOf(to) - dayOf(from) + 1, 366, text);
  }
});

test('calendar edges respect the current winter and explicit year bounds', () => {
  const at = (date: string) => ({ ...now, ts: Date.parse(date + 'T12:00Z') / 1000 });
  assert.deepEqual(dates('this winter', at('2026-01-15')), [['2025-12-01', '2026-02-28', 'season']]);
  assert.deepEqual(dates('next winter', at('2026-01-15')), [['2026-12-01', '2027-02-28', 'season']]);
  for (const text of ['1899-12-31', 'in 2101', 'January 1899', 'spring 2101', '0001年圣诞节', '2101年这时候']) {
    assert.deepEqual(dates(text), [], text);
  }
  assert.deepEqual(dates('Christmas 1900'), [['1900-12-25', '1900-12-25', 'day']]);
  assert.deepEqual(dates('Christmas 2100'), [['2100-12-25', '2100-12-25', 'day']]);
  assert.deepEqual(dates('春节', at('2019-12-31')), [['2020-01-25', '2020-01-25', 'day']]);
  assert.deepEqual(dates('春节', at('2035-06-01')), [['2035-02-08', '2035-02-08', 'day']]);
  assert.deepEqual(dates('春节', at('2035-12-31')), []);
});

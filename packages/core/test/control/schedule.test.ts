import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { normalizeScheduleDate, normalizeScheduleTime, scheduleToday } from '../../src/control/schedule/dates.ts';
import { commitScheduleFile, loadScheduleFile } from '../../src/control/schedule/file.ts';
import { reconcileScheduleCalendar, runSchedule, type ScheduleAccess, type ScheduleRequest } from '../../src/control/schedule/schedule.ts';

const NOV21 = Date.UTC(2026, 10, 21, 12) / 1000;
const NOV24 = NOV21 + 3 * 86400;

function admitted(text: string, recordId = 'rec_fixed', timestamp = NOV21): ScheduleAccess {
  return { authorized: true, recordId, text, timestamp, timezone: 'Europe/Madrid' };
}

function setup(t: TestContext): string {
  const folder = mkdtempSync(join(tmpdir(), 'valise-schedule-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  return join(folder, 'schedule.md');
}

function recurring(path: string, day = '每周四', time = '晚上七点', title = '陶艺课') {
  const evidence = `${title}${day}${time}`;
  const result = runSchedule(path, admitted(evidence), { action: 'set_recurring', evidence, title, day, time });
  assert.equal(result.status, 'updated', JSON.stringify(result));
  return result;
}

const readDate = (path: string, date: string) => runSchedule(path, admitted('有什么安排？'), { action: 'list', date });

test('the exact Chinese next-week override changes one Thursday to Friday and preserves its time', (t) => {
  const path = setup(t);
  const evidence = '陶艺课固定在周四晚上七点';
  const creation = runSchedule(path, admitted(evidence), {
    action: 'set_recurring', evidence, title: '陶艺课', day: '周四', time: '晚上七点',
  });
  assert.equal(creation.status, 'updated', JSON.stringify(creation));
  const change = '下周陶艺课改到周五';
  const changeRequest: ScheduleRequest = {
    action: 'set_override', evidence: change, title: '陶艺课', date: '下周', moveTo: '周五',
  };
  const scope = admitted(change, 'rec_move');
  const changed = runSchedule(path, scope, changeRequest);
  assert.equal(changed.status, 'updated', JSON.stringify(changed));
  assert.deepEqual(changed.entries?.map(({ originalDate, date, time }) => [originalDate, date, time]), [
    ['2026-11-26', '2026-11-27', '19:00'],
  ]);
  assert.equal(changed.calendarEffect, undefined);
  assert.equal(readDate(path, '2026-11-26').entries?.[0]?.date, '2026-11-27');
  assert.equal(readDate(path, '2026-11-27').entries?.[0]?.time, '19:00');
  assert.equal(readDate(path, '2026-12-03').entries?.[0]?.time, '19:00');
  assert.deepEqual(readDate(path, '2026-12-04').entries, []);
  const week = readDate(path, '下周');
  assert.equal(week.entries?.length, 1);
  assert.equal(week.entries[0]?.date, '2026-11-27');
  const markdown = readFileSync(path, 'utf8');
  assert.equal(runSchedule(path, scope, changeRequest).status, 'unchanged');
  assert.equal(readFileSync(path, 'utf8'), markdown);
  const history = runSchedule(path, scope, { action: 'history', title: '陶艺课' }).history;
  assert.equal(history?.length, 2);
  assert.deepEqual(history[0] && [history[0].before, history[0].after, history[0].recordId],
    ['2026-11-26 19:00', '2026-11-27 19:00', 'rec_move']);
});

test('dates use the message timezone and Monday week boundaries', () => {
  const lateSunday = Date.UTC(2026, 10, 22, 23, 30) / 1000;
  const madrid = scheduleToday(lateSunday, 'Europe/Madrid');
  const losAngeles = scheduleToday(lateSunday, 'America/Los_Angeles');
  assert.equal(madrid, '2026-11-23');
  assert.equal(losAngeles, '2026-11-22');
  assert.equal(normalizeScheduleDate('下周五', madrid), '2026-12-04');
  assert.equal(normalizeScheduleDate('下周五', losAngeles), '2026-11-27');
  assert.equal(normalizeScheduleDate('明天', '2026-12-31'), '2027-01-01');
  assert.equal(normalizeScheduleDate('2028年2月29日', madrid), '2028-02-29');
  assert.throws(() => normalizeScheduleDate('2026年2月29日', madrid), /Invalid calendar date/u);
  assert.equal(normalizeScheduleTime('下午三点半'), '15:30');
  assert.equal(normalizeScheduleTime('１９：３５'), '19:35');
  assert.throws(() => normalizeScheduleTime('八点'), /morning or evening/u);
});

test('explicit writes reject invented evidence, hypothetical text, quoted text, negation and ambiguous weeks', (t) => {
  const path = setup(t);
  assert.equal(runSchedule(path, { ...admitted(''), authorized: false }, { action: 'list' }).status, 'unauthorized');
  assert.equal(existsSync(path), false);
  recurring(path, '每天');
  const literal = '下周陶艺课改到周五';
  const base: ScheduleRequest = { action: 'set_override', evidence: literal, title: '陶艺课', date: '下周', moveTo: '周五' };
  assert.equal(runSchedule(path, admitted(literal, 'rec_more'), base).status, 'conflict');
  for (const text of [`假如${literal}`, `请翻译“${literal}”`, `不要按“${literal}”写到日程`, '这周天气很好']) {
    assert.equal(runSchedule(path, admitted(text), base).status, 'invalid', text);
  }
  const wrong = '陶艺课从每周四晚上七点改成每周五晚上八点';
  const oldTarget: ScheduleRequest = { action: 'set_recurring', title: '陶艺课', evidence: wrong, day: '每周四', time: '晚上七点' };
  assert.equal(runSchedule(path, admitted(wrong), oldTarget).status, 'invalid');
  const question = '陶艺课每周四晚上七点';
  assert.equal(runSchedule(path, admitted(`${question}吗？`), {
    action: 'set_recurring', title: '陶艺课', evidence: question, day: '每周四', time: '晚上七点',
  }).status, 'invalid');
  const concrete = '下周四陶艺课改到周五';
  assert.equal(runSchedule(path, admitted(concrete), { ...base, evidence: concrete }).status, 'invalid');
});

test('an effective recurring revision preserves past occurrences and rejects stale revisions', (t) => {
  const path = setup(t);
  const created = recurring(path);
  const old = '陶艺课以后每周五晚上八点';
  const request: ScheduleRequest = { action: 'set_recurring', evidence: old, title: '陶艺课', day: '每周五', time: '晚上八点' };
  const context = admitted(old, 'rec_revision', NOV24 + 7 * 86400);
  assert.equal(runSchedule(path, context, request).status, 'conflict');
  assert.equal(runSchedule(path, context, { ...request, expectedRevision: created.revision }).status, 'updated');
  assert.equal(readDate(path, '2026-11-26').entries?.[0]?.time, '19:00');
  assert.deepEqual(readDate(path, '2026-12-03').entries, []);
  assert.equal(readDate(path, '2026-12-04').entries?.[0]?.time, '20:00');
  const changedAgain = '陶艺课以后每周六晚上八点';
  assert.equal(runSchedule(path, admitted(changedAgain, 'rec_stale', NOV24 + 8 * 86400), {
    action: 'set_recurring', evidence: changedAgain, title: '陶艺课', day: '每周六', time: '晚上八点',
    expectedRevision: created.revision,
  }).status, 'conflict');
});

test('hand edits survive tool writes and invalid or colliding rows report their line numbers', (t) => {
  const path = setup(t);
  recurring(path);
  const human = readFileSync(path, 'utf8').replace('Thu | 19:00', 'Thu | 18:45') + '\n手写备注保留在这里。\n';
  writeFileSync(path, human);
  assert.equal(readDate(path, '2026-11-26').entries?.[0]?.time, '18:45');
  const evidence = '下周四陶艺课取消';
  const request: ScheduleRequest = { action: 'set_override', evidence, title: '陶艺课', date: '下周四', cancel: true };
  assert.equal(runSchedule(path, admitted(evidence, 'rec_cancel'), request).status, 'updated');
  assert.ok(readFileSync(path, 'utf8').includes('手写备注保留在这里。'));
  assert.equal(readDate(path, '2026-11-26').entries?.[0]?.status, 'cancelled');
  assert.equal(readDate(path, '2026-12-03').entries?.[0]?.time, '18:45');
  const markdown = readFileSync(path, 'utf8');
  const bad = markdown.replace('Thu | 18:45', 'Thu | 25:30');
  writeFileSync(path, bad);
  const broken = readDate(path, '2026-12-03');
  assert.equal(broken.status, 'invalid_file');
  assert.equal(broken.entries, undefined);
  assert.ok(broken.issues?.some(({ line, message }) => line > 0 && /clock time/u.test(message)));
  assert.equal(runSchedule(path, admitted(evidence, 'rec_cancel_again'), request).status, 'invalid_file');
  assert.equal(readFileSync(path, 'utf8'), bad);
  const override = markdown.split('\n').find((line) => line.includes('cancelled') && line.startsWith('|'))!;
  writeFileSync(path, markdown.replace(override, `${override}\n${override}`));
  const ambiguous = readDate(path, '2026-11-26');
  assert.equal(ambiguous.status, 'invalid_file');
  assert.ok(ambiguous.issues?.some(({ line, message }) => line > 0 && /Duplicate override/u.test(message)));
});

test('cooperating writers refuse active locks, recover exited owners and preserve an intervening edit', (t) => {
  const path = setup(t);
  recurring(path);
  const stale = loadScheduleFile(path);
  const manual = `${readFileSync(path, 'utf8')}\n手工添加\n`;
  writeFileSync(path, manual);
  assert.equal(commitScheduleFile(path, stale, new Map(), {}), false);
  assert.equal(readFileSync(path, 'utf8'), manual);
  const lock = `${path}.lock`;
  mkdirSync(lock);
  const marker = join(lock, `owner-${process.pid}-0`);
  writeFileSync(marker, '');
  const evidence = '下周四陶艺课改到晚上八点';
  const request: ScheduleRequest = { action: 'set_override', evidence, title: '陶艺课', date: '下周四', time: '晚上八点' };
  assert.equal(runSchedule(path, admitted(evidence, 'rec_wait'), request).status, 'conflict');
  assert.equal(readFileSync(path, 'utf8'), manual);
  rmSync(marker);
  const dead = spawnSync(process.execPath, ['-e', 'require("node:fs").writeFileSync(process.argv[1] + "/owner-" + process.pid + "-0", "")', lock]);
  assert.equal(dead.status, 0, String(dead.stderr));
  assert.equal(runSchedule(path, admitted(evidence, 'rec_wait'), request).status, 'updated');
  assert.equal(existsSync(lock), false);
});

test('the existing calendar takes precedence on ordinary reads, with a warning for fresh confirmation', (t) => {
  const path = setup(t);
  recurring(path);
  const oldEvent = { id: 'cal_001', title: '陶艺课', date: '2026-11-26', time: '18:00', updatedAt: NOV21 - 1 };
  const scheduled = readDate(path, '下周四');
  const remote = reconcileScheduleCalendar(scheduled, { events: [{ ...oldEvent, updatedAt: NOV24 }], complete: true });
  assert.equal(remote.entries?.[0]?.source, 'calendar');
  assert.equal(remote.entries?.[0]?.time, '18:00');
  const evidence = '本周四陶艺课改到晚上八点';
  const updated = runSchedule(path, admitted(evidence, 'rec_confirm', NOV24), {
    action: 'set_override', evidence, title: '陶艺课', date: '本周四', time: '晚上八点',
  });
  assert.equal(updated.status, 'updated');
  const fresh = reconcileScheduleCalendar(updated, { events: [oldEvent], complete: true }, 'rec_confirm');
  assert.equal(fresh.entries?.[0]?.time, '20:00');
  assert.equal(fresh.entries?.[0]?.source, 'schedule');
  assert.match(fresh.calendarNotices?.[0] ?? '', /calendar still shows/u);
  assert.equal(fresh.calendarEdit, undefined);
  assert.equal(reconcileScheduleCalendar(updated).calendarStatus, 'unavailable');
  const later = reconcileScheduleCalendar(readDate(path, '2026-11-26'), { events: [oldEvent], complete: true });
  assert.equal(later.entries?.[0]?.time, '20:00');
  assert.match(later.calendarNotices?.[0] ?? '', /calendar still shows/u);
});

test('calendar changes require exact permission and one fully matched event', (t) => {
  const path = setup(t);
  recurring(path);
  const evidence = '下周四陶艺课改到晚上八点，请同步到日历';
  const request: ScheduleRequest = {
    action: 'set_override', evidence, title: '陶艺课', date: '下周四', time: '晚上八点', calendarEvidence: '请同步到日历',
  };
  const context = admitted(evidence, 'rec_sync');
  const oldEvent = { id: 'cal_001', title: '陶艺课', date: '2026-11-26', time: '19:00', updatedAt: NOV21 - 1 };
  assert.equal(runSchedule(path, context, { ...request, calendarEvidence: '晚上八点' }).status, 'invalid');
  const updated = runSchedule(path, context, request);
  assert.equal(updated.status, 'updated');
  assert.equal(reconcileScheduleCalendar(updated, { events: [oldEvent], complete: false }).calendarEdit, undefined);
  assert.equal(reconcileScheduleCalendar(updated, { events: [], complete: true }).calendarStatus, 'not_found');
  const duplicate = reconcileScheduleCalendar(updated, { events: [oldEvent, { ...oldEvent, id: 'cal_002' }], complete: true });
  assert.equal(duplicate.calendarStatus, 'ambiguous');
  assert.equal(duplicate.calendarEdit, undefined);
  const unique = reconcileScheduleCalendar(updated, { events: [oldEvent], complete: true }, context.recordId);
  assert.equal(unique.calendarStatus, 'edit_ready');
  assert.deepEqual(unique.calendarEdit, {
    eventId: 'cal_001', idempotencyKey: updated.calendarEffect?.idempotencyKey, originalDate: '2026-11-26',
    date: '2026-11-26', time: '20:00', cancel: false, expectedUpdatedAt: NOV21 - 1,
  });
  const alreadyDone = reconcileScheduleCalendar(updated, { events: [{ ...oldEvent, time: '20:00' }], complete: true });
  assert.equal(alreadyDone.calendarStatus, 'already_current');
  assert.equal(alreadyDone.calendarEdit, undefined);
  assert.equal(runSchedule(path, context, request).calendarEffect, undefined);
});

test('the user can update the local occurrence and explicitly leave the calendar unchanged', (t) => {
  const path = setup(t);
  recurring(path);
  const evidence = '下周四陶艺课改到晚上八点，不用同步到日历。';
  const request: ScheduleRequest = { action: 'set_override', evidence, title: '陶艺课', date: '下周四', time: '晚上八点' };
  const context = admitted(`${evidence}我该准备什么？`, 'rec_local_only');
  assert.equal(runSchedule(path, context, { ...request, calendarEvidence: '同步到日历' }).status, 'invalid');
  const local = runSchedule(path, context, request);
  assert.equal(local.status, 'updated');
  assert.equal(local.entries?.[0]?.time, '20:00');
  assert.equal(local.calendarEffect, undefined);
});

test('明天下午三点去复诊 records one local event without a recurring arrangement', (t) => {
  const path = setup(t);
  const evidence = '明天下午三点去复诊';
  const request: ScheduleRequest = { action: 'add_event', evidence, title: '复诊', date: '明天', time: '下午三点' };
  const context = admitted(evidence, 'rec_appointment');
  const saved = runSchedule(path, context, request);
  assert.equal(saved.status, 'updated', JSON.stringify(saved));
  assert.deepEqual(saved.entries?.map(({ title, date, time }) => [title, date, time]), [['复诊', '2026-11-22', '15:00']]);
  assert.equal(saved.calendarEffect, undefined);
  assert.equal(readDate(path, '明天').entries?.[0]?.time, '15:00');
  assert.deepEqual(readDate(path, '2026-11-23').entries, []);
  assert.deepEqual(readDate(path, '2026-11-29').entries, []);
  assert.equal(runSchedule(path, context, { action: 'history', date: '明天', title: '复诊' }).history?.[0]?.action, 'add_event');
  const book = readFileSync(path, 'utf8');
  assert.match(book, /## Dated events/u);
  assert.equal(runSchedule(path, context, request).status, 'unchanged');
  assert.equal(runSchedule(path, admitted(evidence, 'rec_confirm_again'), request).status, 'unchanged');
  assert.equal(readFileSync(path, 'utf8'), book);
});

test('standalone additions preserve earlier files and reject unsupported, conflicting or malformed entries', (t) => {
  const path = setup(t);
  const original = recurring(path);
  const first = readFileSync(path, 'utf8');
  assert.doesNotMatch(first, /## Dated events/u);
  assert.equal(readDate(path, '下周四').entries?.[0]?.time, '19:00');
  const evidence = '明天下午三点去复诊';
  const request: ScheduleRequest = { action: 'add_event', evidence, title: '复诊', date: '明天', time: '下午三点' };
  const write = runSchedule(path, admitted(evidence, 'rec_second'), { ...request, expectedRevision: original.revision });
  assert.equal(write.status, 'updated');
  assert.ok(readFileSync(path, 'utf8').includes(first.split('\n').find((line) => line.includes('Thu | 19:00'))!));
  const content = readFileSync(path, 'utf8');
  const otherTime = '明天下午四点去复诊';
  assert.equal(runSchedule(path, admitted(otherTime, 'rec_conflict'), { ...request, time: '下午四点', evidence: otherTime }).status,
    'conflict');
  for (const [sentence, date] of [
    [`${evidence}吗？`, '明天'], [`${evidence}，尚未确定`, '明天'],
    ['明天下午三点不去复诊', '明天'], ['下周下午三点去复诊', '下周'],
  ] as const) {
    assert.equal(runSchedule(path, admitted(sentence, 'rec_refusal'), { ...request, evidence: sentence, date }).status,
      'invalid', sentence);
  }
  assert.equal(readFileSync(path, 'utf8'), content);
  writeFileSync(path, content.replace('| 复诊 | 2026-11-22 | 15:00 |', '| 复诊 | 2026-11-22 | 16:00 |'));
  assert.equal(readDate(path, '明天').entries?.[0]?.time, '16:00');
  writeFileSync(path, content.replace('| 复诊 | 2026-11-22 | 15:00 |', '| 复诊 | 2026-11-31 | 15:00 |'));
  const invalid = readDate(path, '明天');
  assert.equal(invalid.status, 'invalid_file');
  assert.ok(invalid.issues?.some(({ line, message }) => line > 0 && /Invalid calendar date/u.test(message)));
});

// AG-1c (docs/13 §13.3–13.4): the agenda pass. The experience compile is untouched; a separate pass after each
// batch records dated events and plans as tier = agenda rows, each entry validated on its own, fail-open.
// Invented content, real Chinese.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  AGENDA_MAX_ATTEMPTS, AGENDA_PROMPT_HASH, applyAgendaPass, pendingAgendaRecords, prepareAgendaPass, runAgendaPass, type PreparedAgendaPass,
} from '../../src/compile/agenda.ts';
import { applyExperienceBatch, EXPERIENCE_PROMPT_HASH, prepareExperienceBatch } from '../../src/compile/experience.ts';
import { frozenProfile } from '../../src/compile/profile.ts';
import { forgetExperience, type ExperienceAccess } from '../../src/control/experience.ts';
import { executeForget } from '../../src/control/forget.ts';
import { listItems } from '../../src/control/inspect.ts';
import { parseLocalDateToNoonTs } from '../../src/retrieve/time.ts';
import { type Db } from '../../src/store/db.ts';
import { experienceRecordPrivacy } from '../../src/store/experience.ts';
import { exportAll } from '../../src/store/export.ts';
import { createItem, getItem, type ItemRow } from '../../src/store/items.ts';
import { appendRecord, openSession, type RecordRow } from '../../src/store/records.ts';
import { HandleMap } from '../../src/retrieve/render.ts';
import { MemoryService } from '../../src/service/api.ts';
import { CompileHttpError } from '../../src/service/batch-compile.ts';
import { freshStore } from '../helpers.ts';

const TZ = 'UTC';
const day = (ymd: string) => parseLocalDateToNoonTs(ymd, TZ)!;
const config = { timezone: TZ, privacy_mode: 'balanced' as const, model_location: 'cloud' as const };

function say(db: Db, session: string, content: string, ymd: string, source: 'user' | 'assistant' = 'user'): RecordRow {
  return appendRecord(db, { session_id: session, role: source, source, content, ts: day(ymd) });
}

function quoteFrom(record: RecordRow, quote: string) {
  assert.ok(record.content.includes(quote), quote);
  return { record_id: record.record_id, quote };
}

function agendaRows(db: Db): ItemRow[] {
  return db.prepare("SELECT * FROM items WHERE tier = 'agenda' ORDER BY rowid").all() as unknown as ItemRow[];
}

/** Content-free agenda fallback rows. */
function agendaFallbacks(db: Db): { change: string | null; index: number; rule: string; clause: string }[] {
  return (db.prepare("SELECT after FROM audit_log WHERE action = 'agenda_fallback' ORDER BY rowid").all() as { after: string }[]).map((r) => JSON.parse(r.after));
}

/** Runs the experience compile over pending records (empty reply unless given), so the agenda pass may read them. */
function compiled(db: Db, reply: unknown = { changes: [] }) {
  const work = prepareExperienceBatch(db, { config });
  assert.ok(work);
  return applyExperienceBatch(db, work!, reply);
}

function page(db: Db): PreparedAgendaPass {
  const work = prepareAgendaPass(db, { config });
  assert.ok(work);
  return work!;
}

function seededAgenda(db: Db, record: RecordRow, gist: string, from: string, to: string, kind: 'event' | 'plan' = 'plan', extra: Partial<Parameters<typeof createItem>[1]> = {}) {
  return createItem(db, {
    partition: 'user', kind, gist, source_type: 'user_stated', status: 'confirmed', tier: 'agenda',
    occurs_from_ts: day(from), occurs_to_ts: day(to), occurs_precision: from === to ? 'day' : 'approx', evidence: [record.record_id], ...extra,
  });
}

test('the experience compile is untouched: 754799e prompt hash, no agenda in the request even with agenda rows stored', () => {
  assert.equal(EXPERIENCE_PROMPT_HASH, '3f7c2f0728f4');
  assert.equal(AGENDA_PROMPT_HASH, '785489dd2fc8');
  const { db, session } = freshStore();
  const old = say(db, session, '我下周六要去湖边野餐。', '2023-05-01');
  compiled(db);
  seededAgenda(db, old, '去湖边野餐', '2023-05-06', '2023-05-06');
  say(db, session, '上周末和小林去湖边野餐了。', '2023-05-08');
  const work = prepareExperienceBatch(db, { config })!;
  assert.ok(!work.request.system.includes('agenda'));
  assert.ok(!('agenda' in JSON.parse(work.request.user)));
});

test('the pass reads only what the experience compile covered, once, and records dated events and plans', () => {
  const { db, session } = freshStore();
  const r = say(db, session, '上周末和小林去湖边野餐了。下个月中旬我打算带孩子去山里露营。', '2023-05-08');
  assert.equal(prepareAgendaPass(db, { config }), null);
  compiled(db);
  assert.equal(pendingAgendaRecords(db), 1);
  const work = page(db);
  assert.deepEqual(work.records.map((x) => x.record_id), [r.record_id]);
  assert.match(work.request.system, /Copy anchor_phrase verbatim/);
  const before = db.prepare("SELECT count(*) n FROM items WHERE tier = 'memory'").get();
  const result = applyAgendaPass(db, work, { agenda: [
    { id: 'a1', op: 'add', kind: 'event', gist: '和小林去湖边野餐', anchor_phrase: '上周末', direction: 'past', evidence: [quoteFrom(r, '上周末和小林去湖边野餐了')] },
    { id: 'a2', op: 'add', kind: 'plan', gist: '带孩子去山里露营', anchor_phrase: '下个月中旬', direction: 'future', evidence: [quoteFrom(r, '下个月中旬我打算带孩子去山里露营')] },
  ] });
  assert.equal(result.created.length, 2);
  assert.deepEqual(db.prepare("SELECT count(*) n FROM items WHERE tier = 'memory'").get(), before);
  assert.deepEqual(agendaRows(db).map((i) => [i.kind, i.gist, i.occurs_from_ts, i.occurs_to_ts, i.occurs_precision, i.status, i.visibility]), [
    ['event', '和小林去湖边野餐', day('2023-05-06'), day('2023-05-07'), 'weekend', 'confirmed', 'open'],
    ['plan', '带孩子去山里露营', day('2023-06-11'), day('2023-06-20'), 'approx', 'confirmed', 'open'],
  ]);
  assert.equal(prepareAgendaPass(db, { config }), null);
  assert.equal(pendingAgendaRecords(db), 0);
});

test('weekday anchors resolve against the local date of the evidence containing the phrase', () => {
  const { db, session } = freshStore();
  const zh = say(db, session, '我上周三参加了合唱排练。', '2026-10-22');
  const origin = say(db, session, 'I picked up the repaired bicycle.', '2026-10-22');
  const en = appendRecord(db, { session_id: session, role: 'user', source: 'user',
    content: 'I picked it up last Wednesday.', ts: day('2026-10-25') + 5 * 3600 });
  const timezone = 'Asia/Shanghai';
  compiled(db);
  const work = prepareAgendaPass(db, { config: { ...config, timezone } })!;
  const result = applyAgendaPass(db, work, { agenda: [
    { kind: 'event', gist: '参加合唱排练', anchor_phrase: '上周三', direction: 'past', occurs_from: '2026-10-21', evidence: [quoteFrom(zh, zh.content)] },
    { kind: 'event', gist: 'Picked up the repaired bicycle', anchor_phrase: 'last Wednesday', direction: 'past', evidence: [quoteFrom(origin, origin.content), quoteFrom(en, en.content)] },
  ] });
  assert.equal(result.dropped, 0);
  const noon = (date: string) => parseLocalDateToNoonTs(date, timezone);
  assert.deepEqual(agendaRows(db).map((row) => [row.valid_from_ts, row.occurs_from_ts, row.occurs_to_ts, row.occurs_precision]), [
    [zh.ts, noon('2026-10-14'), noon('2026-10-14'), 'day'],
    [origin.ts, noon('2026-10-21'), noon('2026-10-21'), 'day'],
  ]);
});

test('unresolved and partial phrases stay in evidence with wide dates and do not merge', () => {
  const { db, session } = freshStore();
  const vague = say(db, session, '有空的时候去游泳馆练蛙泳，先别告诉别人。', '2026-10-22');
  const partial = say(db, session, '明天或者雨停之后去游泳馆练蛙泳。', '2026-10-22');
  const dated = say(db, session, '明天去游泳馆练蛙泳。', '2026-10-22');
  compiled(db);
  const plan = (r: RecordRow, anchor_phrase: string) => ({ kind: 'plan', gist: '去游泳馆练蛙泳', anchor_phrase,
    direction: 'future', evidence: [quoteFrom(r, r.content)] });
  const result = applyAgendaPass(db, page(db), { agenda: [plan(vague, '有空的时候'), plan(partial, '明天或者雨停之后'), plan(dated, '明天')] });
  assert.deepEqual([result.created.length, result.merged, result.dropped], [3, 0, 0]);
  assert.deepEqual(agendaRows(db).map((row) => [row.occurs_from_ts, row.occurs_to_ts, row.occurs_precision, row.visibility]), [
    [day('2026-10-22'), day('2027-10-22'), 'approx', 'private'],
    [day('2026-10-22'), day('2027-10-22'), 'approx', 'open'],
    [day('2026-10-23'), day('2026-10-23'), 'day', 'open'],
  ]);
  const anchors = db.prepare('SELECT agenda_anchor, agenda_anchor_vague FROM item_evidence WHERE agenda_anchor IS NOT NULL ORDER BY rowid').all();
  assert.deepEqual(anchors.map((r) => [r.agenda_anchor, r.agenda_anchor_vague]), [['有空的时候', 1], ['明天或者雨停之后', 1], ['明天', 0]]);
  const audit = JSON.stringify(db.prepare('SELECT before, after FROM audit_log').all());
  assert.ok(!audit.includes('有空的时候'));
});

test('overlapping broad plans require the same gist to merge', () => {
  const { db, session } = freshStore();
  const first = say(db, session, '十二月十号要去听爵士音乐会。', '2026-11-22');
  const distinct = say(db, session, '年底前要去看木刻展。', '2026-11-22');
  compiled(db);
  const plan = (r: RecordRow, gist: string, anchor_phrase: string) => ({ kind: 'plan', gist, anchor_phrase,
    direction: 'future', evidence: [quoteFrom(r, r.content)] });
  const result = applyAgendaPass(db, page(db), { agenda: [
    plan(first, '用户要去听爵士音乐会。', '十二月十号'),
    plan(distinct, '用户要去看木刻展。', '年底前'),
  ] });
  assert.deepEqual([result.created.length, result.merged, result.dropped], [2, 0, 0]);
  const repeat = say(db, session, '年底前去看木刻展这事照旧。', '2026-11-23');
  compiled(db);
  const repeated = applyAgendaPass(db, page(db), { agenda: [plan(repeat, '用户要去看木刻展', '年底前')] });
  assert.deepEqual([repeated.created.length, repeated.merged, repeated.dropped], [0, 1, 0]);
  assert.deepEqual(agendaRows(db).map((row) => [row.gist, row.occurs_from_ts, row.occurs_to_ts, row.evidence_count]), [
    ['用户要去听爵士音乐会。', day('2026-12-10'), day('2026-12-10'), 1],
    ['用户要去看木刻展。', day('2026-11-22'), day('2026-12-30'), 2],
  ]);
});

test('same-batch repeats promote copied context to supporting evidence once and keep the original anchor quote', () => {
  const { db, session } = freshStore();
  const first = say(db, session, '年底前要去看木刻展。', '2026-11-22');
  const repeat = say(db, session, '年底前去看木刻展这事照旧。', '2026-11-22');
  compiled(db);
  const plan = { kind: 'plan', gist: '去看木刻展', anchor_phrase: '年底前', direction: 'future' };
  const result = applyAgendaPass(db, page(db), { agenda: [
    { ...plan, evidence: [quoteFrom(first, first.content)] },
    { ...plan, visibility: 'private', evidence: [quoteFrom(repeat, repeat.content)] },
    { ...plan, evidence: [quoteFrom(first, '去看木刻展'), quoteFrom(repeat, repeat.content)] },
  ] });

  assert.deepEqual([result.created.length, result.merged, result.dropped], [1, 2, 0]);
  const [row] = agendaRows(db);
  assert.deepEqual([row!.evidence_count, row!.visibility, row!.occurs_from_ts, row!.occurs_to_ts],
    [2, 'private', day('2026-11-22'), day('2026-12-30')]);
  const evidence = db.prepare('SELECT record_id, relation, quote, agenda_anchor FROM item_evidence WHERE item_id = ? ORDER BY rowid').all(row!.item_id);
  assert.deepEqual(evidence.map((r) => [r.record_id, r.relation, r.quote, r.agenda_anchor]), [
    [first.record_id, 'origin', first.content, '年底前'],
    [repeat.record_id, 'supports', repeat.content, null],
  ]);
});

test('cancellation keeps supplied dates and their evidence, and requires a valid previous entry', () => {
  const { db, session } = freshStore();
  const original = say(db, session, '有空的时候去学陶艺。', '2026-10-22');
  compiled(db);
  const initial = applyAgendaPass(db, page(db), { agenda: [
    { kind: 'plan', gist: '去学陶艺', anchor_phrase: '有空的时候', direction: 'future', evidence: [quoteFrom(original, original.content)] },
  ] });
  const old = getItem(db, initial.created[0]!)!;
  const cancel = say(db, session, '学陶艺取消了，这次不去了。', '2026-10-23');
  compiled(db);
  const entry = { op: 'supersede', kind: 'plan', gist: '学陶艺取消了', anchor_phrase: null, direction: null, evidence: [quoteFrom(cancel, cancel.content)] };
  const result = applyAgendaPass(db, page(db), { agenda: [
    { ...entry, previous: { item_id: old.item_id, version: old.version + 1 } },
    { ...entry, previous: { item_id: old.item_id, version: old.version } },
  ] });
  assert.deepEqual([result.dropped, result.created.length, result.superseded], [1, 1, [old.item_id]]);
  const replacement = getItem(db, result.created[0]!)!;
  assert.deepEqual([replacement.occurs_from_ts, replacement.occurs_to_ts, replacement.occurs_precision], [old.occurs_from_ts, old.occurs_to_ts, old.occurs_precision]);
  const evidence = db.prepare('SELECT record_id, relation, quote, agenda_anchor FROM item_evidence WHERE item_id = ? ORDER BY rowid').all(replacement.item_id);
  assert.deepEqual(evidence.map((r) => [r.record_id, r.relation, r.quote, r.agenda_anchor]), [
    [cancel.record_id, 'origin', cancel.content, null], [original.record_id, 'context', original.content, '有空的时候'],
  ]);
  executeForget(db, { type: 'records', recordIds: [original.record_id] });
  assert.equal(getItem(db, replacement.item_id), undefined);
});

test('an invalid entry is dropped by itself with a content-free audit row', () => {
  const { db, session } = freshStore();
  const r = say(db, session, '昨天去医院拔了智齿。下周三和老同学吃饭。我住在杭州。', '2023-05-08');
  const a = say(db, session, '我建议你周五去复查一下。', '2023-05-08', 'assistant');
  compiled(db);
  const ok = { id: 'ok', op: 'add', kind: 'plan', gist: '和老同学吃饭', anchor_phrase: '下周三', direction: 'future', evidence: [quoteFrom(r, '下周三和老同学吃饭')] };
  const bad = [
    { ...ok, id: 'long', gist: '和'.repeat(61) },
    { ...ok, id: 'anchor', anchor_phrase: null },
    { ...ok, id: 'ungrounded', anchor_phrase: '下周四' },
    { ...ok, id: 'direction', direction: 'fortnight' },
    { ...ok, id: 'kind', kind: 'fact' },
    { ...ok, id: 'quote', evidence: [{ record_id: r.record_id, quote: '下周四和老同学吃饭' }] },
    { ...ok, id: 'asst', gist: '周五去复查', evidence: [quoteFrom(a, '我建议你周五去复查一下')] },
    { ...ok, id: 'ok' },
  ];
  const result = applyAgendaPass(db, page(db), { agenda: [ok, ...bad] });
  assert.deepEqual(agendaRows(db).map((i) => [i.gist, i.occurs_from_ts, i.occurs_to_ts]), [['和老同学吃饭', day('2023-05-17'), day('2023-05-17')]]);
  assert.equal(result.dropped, bad.length);
  assert.deepEqual(agendaFallbacks(db).map((row) => [row.change, row.clause]), [
    ['long', 'agenda: gist'], ['anchor', 'agenda: anchor phrase'], ['ungrounded', 'agenda: ungrounded anchor'], ['direction', 'agenda: direction'], ['kind', 'agenda: kind'],
    ['quote', 'evidence: quote'], ['asst', 'agenda: user evidence'], ['ok', 'agenda: duplicate id'],
  ]);
  const text = JSON.stringify(db.prepare("SELECT after FROM audit_log WHERE action LIKE 'agenda%'").all());
  for (const word of ['老同学', '智齿', '复查']) assert.ok(!text.includes(word), word);
});

test('entries past the cap of 40 are dropped one by one; a reply that is not {agenda: [...]} is rejected whole', () => {
  const { db, session } = freshStore();
  const lines = Array.from({ length: 45 }, (_, i) => `${new Date(Date.UTC(2023, 0, 1 + i)).toISOString().slice(0, 10)} 去游泳馆练了蛙泳`);
  const r = say(db, session, lines.join('；'), '2023-05-08');
  compiled(db);
  assert.throws(() => applyAgendaPass(db, page(db), { agenda: { id: 'a1' } }), /agenda: list/);
  assert.throws(() => applyAgendaPass(db, page(db), []), /agenda: reply/);
  const entries = lines.map((line, i) => ({ id: `a${i}`, op: 'add', kind: 'event', gist: line,
    anchor_phrase: line.slice(0, 10), direction: 'past', evidence: [quoteFrom(r, line)] }));
  const result = applyAgendaPass(db, page(db), { agenda: entries });
  assert.equal(agendaRows(db).length, 40);
  assert.equal(result.dropped, 5);
  assert.deepEqual(agendaFallbacks(db).filter((row) => row.clause === 'agenda: cap').map((row) => row.index), [40, 41, 42, 43, 44]);
});

test('the supply lists current entries within -90/+365 days; repeats merge, reschedules supersede', () => {
  const { db, session } = freshStore();
  const old = say(db, session, '六月中旬打算带孩子去山里露营；去年冬天去过哈尔滨看冰灯；后年想去冰岛。', '2023-04-01');
  compiled(db);
  applyAgendaPass(db, page(db), { agenda: [] });
  const camp = seededAgenda(db, old, '带孩子去山里露营', '2023-06-11', '2023-06-20');
  seededAgenda(db, old, '去哈尔滨看冰灯', '2022-01-10', '2022-01-12', 'event');
  seededAgenda(db, old, '去冰岛旅行', '2025-07-01', '2025-07-31');
  const r = say(db, session, '露营还是六月中旬去，跟孩子说好了。另外下周五的家长会改到下周六上午。', '2023-05-08');
  compiled(db);
  const work = page(db);
  assert.deepEqual(work.agendaSupply.map((a) => a.item_id), [camp.item_id]);
  const result = applyAgendaPass(db, work, { agenda: [
    { id: 'a1', op: 'add', kind: 'plan', gist: '带孩子去山里露营', anchor_phrase: '六月中旬', direction: 'future', evidence: [quoteFrom(r, '露营还是六月中旬去')] },
    { id: 'a2', op: 'supersede', previous: { item_id: camp.item_id, version: camp.version }, kind: 'plan', gist: '带孩子去山里露营（已和孩子说好）', anchor_phrase: null, direction: null, evidence: [quoteFrom(r, '跟孩子说好了')] },
    { id: 'a3', op: 'supersede', previous: { item_id: 'it_unknown', version: 1 }, kind: 'plan', gist: '家长会改到周六上午', anchor_phrase: '下周六上午', direction: 'future', evidence: [quoteFrom(r, '下周五的家长会改到下周六上午')] },
  ] });
  assert.equal(result.merged, 1);
  assert.deepEqual(result.superseded, [camp.item_id]);
  assert.equal(getItem(db, camp.item_id)?.status, 'superseded');
  assert.deepEqual(agendaRows(db).filter((i) => i.status === 'confirmed').map((i) => i.gist).sort(),
    ['去冰岛旅行', '去哈尔滨看冰灯', '家长会改到周六上午', '带孩子去山里露营（已和孩子说好）'].sort());
  assert.deepEqual(agendaFallbacks(db).map((row) => [row.change, row.rule, row.clause]), [
    ['a1', 'agenda_merged', 'agenda: repeat'], ['a3', 'agenda_supersede_to_add', 'agenda supersession: target'],
  ]);
});

test('an entry overlapping a current row of the same kind with shared words merges across pages', () => {
  const { db, session } = freshStore();
  const first = say(db, session, '上周末去参加了城里的骄傲游行，感觉特别自在。', '2023-06-26');
  compiled(db);
  applyAgendaPass(db, page(db), { agenda: [
    { id: 'a1', op: 'add', kind: 'event', gist: '参加城里的骄傲游行', anchor_phrase: '上周末', direction: 'past', evidence: [quoteFrom(first, '上周末去参加了城里的骄傲游行')] },
  ] });
  const again = say(db, session, '城里的骄傲游行是六月二十四号。我下个月还要去看画展。六月二十五号本来也打算参加城里的骄傲游行。', '2023-07-05');
  compiled(db);
  const result = applyAgendaPass(db, page(db), { agenda: [
    { id: 'b1', op: 'add', kind: 'event', gist: '参加城里的骄傲游行', anchor_phrase: '六月二十四号', direction: 'past', evidence: [quoteFrom(again, '城里的骄傲游行是六月二十四号')] },
    { id: 'b2', op: 'add', kind: 'event', gist: '去看画展', anchor_phrase: '下个月', direction: 'future', evidence: [quoteFrom(again, '我下个月还要去看画展')] },
    { id: 'b3', op: 'add', kind: 'plan', gist: '参加城里的骄傲游行', anchor_phrase: '六月二十五号', direction: 'past', evidence: [quoteFrom(again, '六月二十五号本来也打算参加城里的骄傲游行')] },
  ] });
  assert.equal(result.merged, 1);
  assert.deepEqual(agendaRows(db).map((i) => [i.kind, i.gist]), [['event', '参加城里的骄傲游行'], ['event', '去看画展'], ['plan', '参加城里的骄傲游行']]);
  assert.equal((db.prepare("SELECT count(*) n FROM item_evidence WHERE item_id = ? AND relation IN ('origin','supports')").get(agendaRows(db)[0]!.item_id) as { n: number }).n, 2);
});

test('privacy: credentials redacted, sensitive categories private, private entries never supplied to a cloud pass, never in the profile', () => {
  const { db, session } = freshStore();
  const r = say(db, session, '下周二下午去医院做胃镜检查，这事别跟我妈说。周六约了房东看房，门禁密码是 password: Kx93-qq81。', '2023-05-08');
  compiled(db);
  applyAgendaPass(db, page(db), { agenda: [
    { id: 'a1', op: 'add', kind: 'plan', gist: '去医院做胃镜检查', category: 'health', anchor_phrase: '下周二下午', direction: 'future', evidence: [quoteFrom(r, '下周二下午去医院做胃镜检查')] },
    { id: 'a2', op: 'add', kind: 'plan', gist: '约房东看房，门禁 password: Kx93-qq81', anchor_phrase: '周六', direction: 'future', evidence: [quoteFrom(r, '周六约了房东看房')] },
  ] });
  const [checkup, viewing] = agendaRows(db);
  assert.equal(checkup!.visibility, 'private');
  assert.equal(checkup!.category, 'health');
  assert.ok(!viewing!.gist.includes('Kx93-qq81'), viewing!.gist);
  assert.ok(!frozenProfile(db).profileItemIds.some((id) => id === checkup!.item_id || id === viewing!.item_id));
  say(db, session, '胃镜改到下周三了。', '2023-05-09');
  compiled(db);
  assert.ok(!page(db).agendaSupply.some((a) => a.item_id === checkup!.item_id));
});

test('only a sensitive-category agenda row protects its source record; a plain private one does not spread privacy to memory', () => {
  const { db, session } = freshStore();
  const plain = say(db, session, '我们上周末去朋友家聚会了。', '2023-05-08');
  // The assistant echo of the plain turn inherits that turn's protection.
  const echo = appendRecord(db, { session_id: session, role: 'assistant', source: 'assistant', content: '朋友家聚会听起来很开心。', ts: day('2023-05-08') });
  const health = say(db, session, '上周三去医院复查了膝盖。', '2023-05-08');
  compiled(db);
  seededAgenda(db, plain, '去朋友家聚会', '2023-05-06', '2023-05-07', 'event', { visibility: 'private' });
  seededAgenda(db, health, '去医院复查膝盖', '2023-05-03', '2023-05-03', 'event', { visibility: 'private', category: 'health' });
  assert.equal(experienceRecordPrivacy(db, plain), 'open');
  assert.equal(experienceRecordPrivacy(db, health), 'private');
  assert.equal(experienceRecordPrivacy(db, echo), 'open');
});

test('fail-open: a bad reply leaves the records for a later pass, a second bad reply skips the range, memory rows untouched', async () => {
  const { db, session } = freshStore();
  say(db, session, '昨天去西湖边骑了自行车。', '2023-05-08');
  compiled(db);
  const memory = () => db.prepare("SELECT count(*) n FROM items WHERE tier = 'memory'").get();
  const before = memory();
  const route = { location: 'cloud' as const, strict: false };
  let calls = 0;
  const first = await runAgendaPass(db, route, async () => { calls++; return { reply: { agenda: 'not a list' } }; }, { config });
  assert.equal(first.state, 'failed');
  assert.equal(pendingAgendaRecords(db), 1);
  const second = await runAgendaPass(db, route, async () => { calls++; return { reply: { nothing: true } }; }, { config });
  assert.equal(second.calls, 2, 'one retry on an unparseable reply');
  assert.equal(second.state, 'skipped');
  assert.equal(AGENDA_MAX_ATTEMPTS, 2);
  assert.equal(pendingAgendaRecords(db), 0);
  assert.equal(calls, 4, "each bad reply is retried once inside its pass");
  assert.deepEqual(memory(), before);
  const actions = db.prepare("SELECT action, after FROM audit_log WHERE action IN ('agenda_pass_failed', 'agenda_skip') ORDER BY rowid").all() as { action: string; after: string }[];
  assert.deepEqual(actions.map((a) => a.action), ['agenda_pass_failed', 'agenda_pass_failed', 'agenda_skip']);
  assert.ok(!JSON.stringify(actions).includes('西湖'));
  const idle = await runAgendaPass(db, route, async () => ({ reply: { agenda: [] } }), { config });
  assert.equal(idle.state, 'idle');
});

test('forget: by id it leaves inspect, export and the next supply; a topic forget catches matching agenda entries', () => {
  const { db, session } = freshStore();
  const r = say(db, session, '我们下周六去湖边公园野餐。', '2023-05-08');
  const h = say(db, session, '周日去爬北高峰。', '2023-05-08');
  const likes = say(db, session, '我一直很喜欢去湖边公园野餐。', '2023-05-08');
  compiled(db, { changes: [{ op: 'add', id: 'c1', kind: 'preference', gist: '喜欢去湖边公园野餐', status: 'confirmed', evidence: [quoteFrom(likes, '我一直很喜欢去湖边公园野餐')] }] });
  applyAgendaPass(db, page(db), { agenda: [
    { id: 'a1', op: 'add', kind: 'plan', gist: '去湖边公园野餐', anchor_phrase: '下周六', direction: 'future', evidence: [quoteFrom(r, '我们下周六去湖边公园野餐')] },
    { id: 'a2', op: 'add', kind: 'plan', gist: '去爬北高峰', anchor_phrase: '周日', direction: 'future', evidence: [quoteFrom(h, '周日去爬北高峰')] },
  ] });
  const [picnic, hike] = agendaRows(db);
  assert.ok(listItems(db).some((i) => i.item_id === hike!.item_id && i.tier === 'agenda'));
  executeForget(db, { type: 'item', itemId: hike!.item_id });
  assert.ok(!listItems(db).some((i) => i.item_id === hike!.item_id));
  assert.ok(!(exportAll(db).items as { item_id: string }[]).some((i) => i.item_id === hike!.item_id));
  say(db, session, '这周末北高峰和野餐都照旧。', '2023-05-10');
  compiled(db);
  assert.deepEqual(page(db).agendaSupply.map((a) => a.item_id), [picnic!.item_id]);
  applyAgendaPass(db, page(db), { agenda: [] });

  const ask = say(db, session, '请忘掉野餐这件事。', '2023-05-11');
  const access: ExperienceAccess = { session_id: ask.session_id, record_id: ask.record_id, authorized: true };
  assert.equal(forgetExperience(db, access, { target: '野餐', evidence: ask.content }).status, 'forgotten');
  const hidden = new Set((db.prepare('SELECT item_id FROM experience_forgotten_items').all() as { item_id: string }[]).map((x) => x.item_id));
  assert.ok(hidden.has(picnic!.item_id));
  assert.ok([...hidden].some((id) => getItem(db, id)?.tier === 'memory'));
  say(db, session, '周末去湖边吧。', '2023-05-12');
  compiled(db);
  assert.deepEqual(prepareAgendaPass(db, { config })?.agendaSupply ?? [], []);
});

// ---- review fixes (AG-1c independent review: R1–R4, F1, O1, ids, D2) ----

const agendaRow = (db: Db, recs: RecordRow[], gist: string, ymd: string, extra: Partial<Parameters<typeof createItem>[1]> = {}) => createItem(db, {
  partition: 'user', kind: 'plan', gist, source_type: 'user_stated', status: 'confirmed', tier: 'agenda',
  occurs_from_ts: day(ymd), occurs_to_ts: day(ymd), occurs_precision: 'day', evidence: recs.map((r) => r.record_id), ...extra,
});

test('R1: a forget never queues an agenda row for the experience rewrite; the batch keeps its memory change', () => {
  const { db, session } = freshStore();
  const r1 = say(db, session, '下周六我要和小林去湖边公园野餐，带上自己做的三明治。', '2023-05-01');
  const r2 = say(db, session, '下周六湖边公园野餐那天，我们还打算一起放风筝、划船，傍晚再去码头看日落。', '2023-05-02');
  compiled(db);
  const a = agendaRow(db, [r1, r2], '和小林去湖边公园野餐', '2023-05-06');
  const f = executeForget(db, { type: 'records', recordIds: [r1.record_id] });
  assert.equal(f.itemsQueuedForRewrite, 0);
  assert.equal(getItem(db, a.item_id), undefined, 'the agenda row is deleted, not tombstoned');
  const r3 = say(db, session, '我对花生过敏。', '2023-05-03');
  const work = prepareExperienceBatch(db, { config })!;
  assert.deepEqual(work.rewrites, []);
  const before = (db.prepare("SELECT value FROM flags WHERE name = 'compiled_through_rowid'").get() as { value: string }).value;
  applyExperienceBatch(db, work, { changes: [{ op: 'add', id: 'm1', kind: 'fact', gist: '对花生过敏', status: 'confirmed', evidence: [quoteFrom(r3, '我对花生过敏')] }] });
  assert.equal((db.prepare("SELECT count(*) n FROM items WHERE gist = '对花生过敏'").get() as { n: number }).n, 1);
  assert.notEqual((db.prepare("SELECT value FROM flags WHERE name = 'compiled_through_rowid'").get() as { value: string }).value, before);
});

test('R2: a forget clamps the agenda watermark, so a record that reuses a rowid still reaches the agenda pass', () => {
  const { db, session } = freshStore();
  say(db, session, '昨天去看了外婆。', '2023-05-01');
  const last = say(db, session, '上周末去爬了香山。', '2023-05-02');
  compiled(db);
  applyAgendaPass(db, page(db), { agenda: [] });
  executeForget(db, { type: 'records', recordIds: [last.record_id] });
  const fresh = say(db, session, '下周三我要去北京出差三天。', '2023-05-03');
  compiled(db);
  assert.deepEqual(page(db).records.map((r) => r.record_id), [fresh.record_id]);
});

test('R3: the MCP forget preview shows agenda rows as a count only, with no gist and no handle', () => {
  const { db } = freshStore();
  const NOW = 1_790_000_000;
  const svc = new MemoryService(db, {}, { batchRecommended: () => {}, assistantTurn: () => {} });
  const seed = openSession(db, 'seed', NOW - 200);
  const rec = appendRecord(db, { session_id: seed, role: 'user', source: 'user', content: '我的猫叫年糕，下周二带年糕去宠物医院打疫苗。', ts: NOW - 100 });
  const cat = createItem(db, { partition: 'user', kind: 'fact', gist: '猫叫年糕', source_type: 'user_stated', status: 'confirmed', aliases: ['年糕'], evidence: [rec.record_id] });
  const vet = createItem(db, { partition: 'user', kind: 'plan', gist: '带年糕去宠物医院打疫苗', source_type: 'user_stated', status: 'confirmed', tier: 'agenda',
    occurs_from_ts: NOW + 86400 * 3, occurs_to_ts: NOW + 86400 * 3, occurs_precision: 'day', evidence: [rec.record_id] });
  const s = svc.sessionOpen({ agent: 'claude-code', host_session_id: 'fgt', now: NOW });
  svc.bind('claude-code', 99, 'fgt');
  svc.turnUser({ session_id: s.session_id, text: '把关于年糕的记忆删掉', now: NOW + 1 });
  const p = svc.forget('claude-code', 99, cat.item_id) as { preview: { deletes: { handle: string; text: string }[]; timeline_entries?: number } };
  const shown = JSON.stringify(p);
  assert.ok(!shown.includes('宠物医院'), 'no agenda gist in the tool result');
  assert.equal(p.preview.timeline_entries, 1);
  assert.deepEqual(p.preview.deletes.map((d) => d.text), ['猫叫年糕']);
  const handles = JSON.stringify(db.prepare('SELECT handles FROM v2_sessions').all());
  assert.ok(handles.includes(cat.item_id) && !handles.includes(vet.item_id), 'no handle for the agenda row');
});

test('R4/M1: a stricter entry merged into an open row raises its visibility and keeps its sensitive category', () => {
  const { db, session } = freshStore();
  const r1 = say(db, session, '下周三下午我要出去一趟。', '2023-05-01');
  compiled(db);
  const open = agendaRow(db, [r1], '周三下午出去一趟', '2023-05-10');
  applyAgendaPass(db, page(db), { agenda: [] });
  const r2 = say(db, session, '下周三下午其实是去肿瘤医院做第二次化疗。', '2023-05-02');
  compiled(db);
  const res = applyAgendaPass(db, page(db), { agenda: [{ id: 'a1', op: 'add', kind: 'plan', gist: '周三下午去肿瘤医院做第二次化疗', category: 'health', visibility: 'private',
    anchor_phrase: '下周三下午', direction: 'future', evidence: [quoteFrom(r2, '下周三下午其实是去肿瘤医院做第二次化疗')] }] });
  assert.equal(res.merged, 1);
  const row = getItem(db, open.item_id)!;
  assert.deepEqual([row.visibility, row.category], ['private', 'health']);
  assert.equal(experienceRecordPrivacy(db, r2), 'private', 'the health row feeds record privacy');
  const auditText = JSON.stringify(db.prepare('SELECT before, after FROM audit_log WHERE target = ?').all(open.item_id));
  assert.ok(!auditText.includes('化疗'));
});

test('F1/M2: forgetting a memory item by handle also hides the agenda rows that cite its source records', () => {
  const { db, session } = freshStore();
  const r = say(db, session, '下周六我要去湖边公园跟前任见面。', '2023-05-08');
  const other = say(db, session, '周日去爬北高峰。', '2023-05-08');
  compiled(db);
  const m = createItem(db, { partition: 'user', kind: 'plan', gist: '下周六去湖边公园跟前任见面', source_type: 'user_stated', status: 'confirmed', evidence: [r.record_id] });
  const a = agendaRow(db, [r], '去湖边公园跟前任见面', '2023-05-13');
  const keep = agendaRow(db, [other], '去爬北高峰', '2023-05-14');
  const handles = new HandleMap();
  const h = handles.assign(m.item_id);
  const ask = say(db, session, `请忘掉${h}这条。`, '2023-05-09');
  const out = forgetExperience(db, { session_id: session, record_id: ask.record_id, authorized: true, handles }, { target: h, evidence: ask.content });
  assert.equal(out.status, 'forgotten');
  const hidden = new Set((db.prepare('SELECT item_id FROM experience_forgotten_items').all() as { item_id: string }[]).map((x) => x.item_id));
  assert.ok(hidden.has(m.item_id) && hidden.has(a.item_id));
  assert.ok(!hidden.has(keep.item_id));
});

test('O1/D1: transport errors and rate limits never skip a page; only bad reply content counts toward the skip', async () => {
  const { db, session } = freshStore();
  say(db, session, '下周三我要去北京出差三天。', '2023-05-08');
  compiled(db);
  const route = { location: 'cloud' as const, strict: false };
  for (let i = 0; i < 4; i++) {
    const r = await runAgendaPass(db, route, async () => { throw new CompileHttpError(429); }, { config });
    assert.equal(r.state, 'failed');
    assert.equal(pendingAgendaRecords(db), 1, `page kept after ${i + 1} rate-limit failures`);
  }
  assert.equal((await runAgendaPass(db, route, async () => ({ reply: 'nope' }), { config })).state, 'failed');
  assert.equal(pendingAgendaRecords(db), 1);
  assert.equal((await runAgendaPass(db, route, async () => ({ reply: 'nope' }), { config })).state, 'skipped');
  assert.equal(pendingAgendaRecords(db), 0);
});

test('ids: an entry without an id gets a reply-local one, and a numeric id is read as text', () => {
  const { db, session } = freshStore();
  const r = say(db, session, '下周三和老同学吃饭。周五去看牙医。', '2023-05-08');
  compiled(db);
  const res = applyAgendaPass(db, page(db), { agenda: [
    { op: 'add', kind: 'plan', gist: '和老同学吃饭', anchor_phrase: '下周三', direction: 'future', evidence: [quoteFrom(r, '下周三和老同学吃饭')] },
    { id: 7, op: 'add', kind: 'plan', gist: '去看牙医', anchor_phrase: '周五', direction: 'future', evidence: [quoteFrom(r, '周五去看牙医')] },
  ] });
  assert.equal(res.created.length, 2);
  assert.equal(res.dropped, 0);
});

test('D2: a sealed agenda row, or one whose category the config makes private, feeds record privacy; a plain private one does not', () => {
  const { db, session } = freshStore();
  const sealed = say(db, session, '下周去见一位律师。', '2023-05-08');
  const others = say(db, session, '周五去面试一家新公司。', '2023-05-08');
  const plain = say(db, session, '周六去朋友家吃火锅。', '2023-05-08');
  compiled(db);
  agendaRow(db, [sealed], '去见律师', '2023-05-15', { visibility: 'sealed' });
  agendaRow(db, [others], '去新公司面试', '2023-05-12', { visibility: 'private', category: 'others' });
  agendaRow(db, [plain], '去朋友家吃火锅', '2023-05-13', { visibility: 'private' });
  assert.equal(experienceRecordPrivacy(db, sealed), 'sealed');
  assert.equal(experienceRecordPrivacy(db, others), 'private');
  assert.equal(experienceRecordPrivacy(db, plain), 'open');
});

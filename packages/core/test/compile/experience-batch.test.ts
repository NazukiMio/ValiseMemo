import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  applyExperienceBatch, ExperienceReplyError, frozenExperienceProfile, prepareExperienceBatch, StaleExperienceBatch, type ExperienceBatchReply,
} from '../../src/compile/experience.ts';
import { compiledThrough } from '../../src/compile/watermark.ts';
import {
  correctExperience, experienceCorrectionDirectives, forgetExperience, lookupExperience, type ExperienceAccess,
} from '../../src/control/experience.ts';
import { executeForget } from '../../src/control/forget.ts';
import { recall } from '../../src/retrieve/recall.ts';
import { HandleMap } from '../../src/retrieve/render.ts';
import { openStore, type Db } from '../../src/store/db.ts';
import { forgetGeneration } from '../../src/store/forget.ts';
import { logInjection } from '../../src/store/injections.ts';
import { createItem, evidenceOf, getItem, updateItem, type ItemRow } from '../../src/store/items.ts';
import { appendRecord, getRecord, openSession, type RecordRow } from '../../src/store/records.ts';
import { freshStore, probeExperienceBatch } from '../helpers.ts';

const NOW = Math.floor(Date.now() / 1000) - 1000;

function record(db: Db, session_id: string, content: string, offset = 0, source: 'user' | 'assistant' = 'user', sensitivity: 'normal' | 'sensitive' = 'normal'): RecordRow {
  return appendRecord(db, { session_id, content, ts: NOW + offset, role: source, source, sensitivity });
}

function evidence(row: RecordRow, quote = row.content) {
  return { record_id: row.record_id, quote };
}

function stored(db: Db, source: RecordRow, gist: string, opts: { aliases?: string[]; detail?: string; condition?: string; scope?: string; visibility?: ItemRow['visibility']; partition?: ItemRow['partition'] } = {}) {
  return createItem(db, { partition: opts.partition ?? 'user', kind: 'fact', gist, source_type: 'user_stated', evidence: [source.record_id], ...opts });
}

function replyChange(id: string, gist: string, source: RecordRow, quote = source.content): ExperienceBatchReply['changes'][number] {
  return { op: 'add', id, kind: 'fact', gist, status: 'confirmed', evidence: [evidence(source, quote)] };
}

function accessFor(row: RecordRow, other: Partial<ExperienceAccess> = {}): ExperienceAccess {
  return { authorized: true, session_id: row.session_id, record_id: row.record_id, ...other };
}

function injected(db: Db, source: RecordRow, ...items: ItemRow[]): string {
  return logInjection(db, { session_id: source.session_id, record_id: source.record_id, rendered: items.map((item) => item.gist).join('\n'),
    items: items.map((item) => ({ item_id: item.item_id, score: 1 })), token_estimate: 20 });
}

test('one batch keeps rationale, applicability, tentative provenance and a chronological version chain', () => {
  const { db, session } = freshStore();
  const first = record(db, session, '我每周二去北壁攀岩，因为周二人少，只有训练馆开放时才去。', 1);
  const inference = record(db, session, '看起来你可能比较喜欢上午训练。', 2, 'assistant');
  const prepared = prepareExperienceBatch(db, { now: NOW + 25 })!;
  assert.match(prepared.request.system, /one batch/);
  const roundTrip = JSON.parse(JSON.stringify(prepared));
  const initial = applyExperienceBatch(db, roundTrip, { changes: [
    { op: 'add', id: 'first', kind: 'fact', gist: '每周二去北壁攀岩', reason: '周二人少', condition: '训练馆开放时',
      status: 'confirmed', aliases: ['攀岩'], evidence: [evidence(first)] },
    { op: 'add', id: 'guess', kind: 'preference', gist: '可能比较喜欢上午训练', status: 'tentative', evidence: [evidence(inference)] },
  ], profile: ['first'] });
  const [initialId, tentativeId] = initial.created as [string, string];
  assert.equal(getItem(db, initialId)?.detail, '周二人少');
  assert.equal(getItem(db, tentativeId)?.source_type, 'assistant_inferred');
  assert.equal(getItem(db, tentativeId)?.status, 'tentative');
  assert.deepEqual(frozenExperienceProfile(db).profileItemIds, [initialId]);
  assert.match(frozenExperienceProfile(db).profile, /训练馆开放时/);

  const second = record(db, session, '以后我改到每周四去北壁攀岩，因为周二要值班。', 3);
  const temporary = record(db, session, '这周攀岩改到周六，平时还是周四。', 4);
  const third = record(db, session, '以后每周五去北壁攀岩，因为周四要上课。', 5);
  const work = prepareExperienceBatch(db, { now: NOW + 25 })!;
  const hallucinated = { id: 'wrong', kind: 'fact', op: 'supersede', gist: '每周三去北壁攀岩',
    status: 'confirmed', previous: { item_id: initialId, version: 1 }, evidence: [evidence(second)] };
  // P2-compile-2: a supersede whose new value the evidence does not support is dropped, never added.
  const dropped = probeExperienceBatch(db, work, { changes: [hallucinated] });
  assert.deepEqual(dropped.result.created, []);
  assert.deepEqual(dropped.rows, [{ change: 'wrong', index: 0, rule: 'change_dropped', clause: 'supersession: new_value' }]);
  assert.ok(!dropped.gists.some((gist) => gist.includes('每周三')));
  const changes = [
    { id: 'second', kind: 'fact', op: 'supersede', gist: '每周四去北壁攀岩', reason: '周二要值班',
      status: 'confirmed', previous: { item_id: initialId, version: 1 }, evidence: [evidence(second)] },
    { ...replyChange('exception', '攀岩改到周六', temporary, '攀岩改到周六') },
    { id: 'third', kind: 'fact', op: 'supersede', gist: '每周五去北壁攀岩', reason: '周四要上课',
      status: 'confirmed', previous: { change_id: 'second' }, evidence: [evidence(third)] },
  ];
  // P2-compile-2: an ineligible profile id is dropped and the rest of the profile applies.
  const partial = probeExperienceBatch(db, work, { changes, profile: ['third', tentativeId] });
  assert.equal(partial.result.created.length, 2);
  assert.ok(partial.result.snapshot_id);
  assert.deepEqual(partial.rows, [{ change: tentativeId, index: 1, rule: 'profile_id_dropped', clause: 'profile: ineligible' }]);
  assert.equal(compiledThrough(db), initial.watermark);
  assert.equal(getItem(db, initialId)?.status, 'confirmed');
  assert.equal((db.prepare('SELECT count(*) AS n FROM items').get() as { n: number }).n, 2);
  const later = record(db, session, '我喜欢用橘色马克杯喝茶。', 6);
  const result = applyExperienceBatch(db, work, { changes, profile: ['third'] });
  assert.equal(result.created.length, 2);
  const [secondId, thirdId] = result.created as [string, string];
  assert.deepEqual(result.superseded, [initialId, secondId]);
  assert.equal(getItem(db, initialId)?.valid_to_ts, second.ts);
  assert.equal(getItem(db, secondId)?.supersedes_id, initialId);
  assert.equal(getItem(db, secondId)?.valid_to_ts, third.ts);
  assert.equal(getItem(db, thirdId)?.supersedes_id, secondId);
  assert.equal(getItem(db, thirdId)?.detail, '周四要上课');
  assert.equal(getItem(db, thirdId)?.condition, '训练馆开放时');
  assert.ok(evidenceOf(db, thirdId).some((e) => e.record_id === first.record_id && e.relation === 'context'));
  assert.equal(getItem(db, thirdId)?.partition, 'user');
  assert.match(frozenExperienceProfile(db).profile, /每周五去北壁攀岩/);
  assert.deepEqual(prepareExperienceBatch(db)?.records.map((r) => r.record_id), [later.record_id]);
  assert.throws(() => applyExperienceBatch(db, work, { changes }), StaleExperienceBatch);
});

test('invalid sources and interleaved forgetting keep new records eligible for retry', () => {
  const { db, session, path } = freshStore();
  const first = record(db, session, '我长期用绿茶标签归档账单。');
  const badSource = appendRecord(db, { session_id: session, role: 'user', source: 'host', content: '你一直用红茶标签。' });
  const work = prepareExperienceBatch(db)!;
  assert.deepEqual(work.records.map((r) => r.record_id), [first.record_id]);
  // P2-compile-2: a change citing an ineligible record or a quote its record lacks is dropped; nothing is written.
  const outside = probeExperienceBatch(db, work, { changes: [replyChange('forged', '一直用红茶标签', badSource)] });
  assert.deepEqual(outside.result.created, []);
  assert.deepEqual(outside.rows, [{ change: 'forged', index: 0, rule: 'change_dropped', clause: 'evidence: unknown record' }]);
  const misquoted = probeExperienceBatch(db, work, { changes: [replyChange('forged', '长期用绿茶标签', first, '长期用红茶标签')] });
  assert.deepEqual(misquoted.result.created, []);
  assert.deepEqual(misquoted.rows, [{ change: 'forged', index: 0, rule: 'change_dropped', clause: 'evidence: quote' }]);
  assert.equal(compiledThrough(db), 0);
  const otherConnection = openStore(path);
  executeForget(otherConnection, { type: 'records', recordIds: [first.record_id, badSource.record_id] });
  otherConnection.close();
  const next = record(db, session, '我长期用蓝茶标签归档账单。', 1);
  assert.throws(() => applyExperienceBatch(db, work, { changes: [replyChange('green', first.content, first)] }), StaleExperienceBatch);
  const fresh = prepareExperienceBatch(db)!;
  const result = applyExperienceBatch(db, fresh, { changes: [replyChange('blue', '长期用蓝茶标签归档账单', next)] });
  assert.equal(result.created.length, 1);
  assert.equal(getItem(db, result.created[0]!)?.gist, '长期用蓝茶标签归档账单');
  assert.equal(prepareExperienceBatch(db), null);
});

test('strict cloud keeps marked records and derived items out, then a local batch can retry the marked record', () => {
  const { db, session } = freshStore();
  const hidden = record(db, session, '我的训练恢复计划由个人医师监督。', 0, 'user', 'sensitive');
  const existing = stored(db, hidden, '个人医师监督训练恢复');
  const self = stored(db, hidden, '旧助手人设', { partition: 'self' });
  const open = record(db, session, '我的爱好是收集贝壳照片。', 1);
  const strict = { privacy_mode: 'strict', model_location: 'cloud' } as const;
  const prepared = prepareExperienceBatch(db, { config: strict })!;
  assert.deepEqual(prepared.records.map((r) => r.record_id), [open.record_id]);
  assert.ok(!prepared.items.some((i) => i.item_id === existing.item_id || i.item_id === self.item_id));
  assert.doesNotMatch(prepared.request.user, /个人医师/);
  applyExperienceBatch(db, prepared, { changes: [replyChange('shell', '收集贝壳照片', open)] });
  assert.equal(prepareExperienceBatch(db, { config: strict }), null);
  const local = prepareExperienceBatch(db, { config: { ...strict, model_location: 'local' } })!;
  assert.deepEqual(local.records.map((r) => r.record_id), [hidden.record_id]);
  const pending = applyExperienceBatch(db, local, { changes: [{ ...replyChange('health', '训练恢复计划由个人医师监督', hidden), category: 'health' }] });
  assert.equal(getItem(db, pending.created[0]!)?.status, 'candidate');
  assert.ok(!frozenExperienceProfile(db).profileItemIds.includes(self.item_id));
  assert.equal(prepareExperienceBatch(db, { config: { ...strict, model_location: 'local' } }), null);
});

test('correction uses actual current or previous injection, exact current text and stable subject', () => {
  const { db, session } = freshStore();
  const first = record(db, session, '我固定在周三排期，团队有空时才发邀请。');
  const old = stored(db, first, '排期固定在周三', { condition: '团队有空时才发邀请' });
  const unrelated = stored(db, first, '广告拍摄固定在周三', { scope: 'external-project' });
  const previousInjection = injected(db, first, old, unrelated);
  const current = record(db, session, '排期改到周五。', 1);
  const handles = new HandleMap();
  const handle = handles.assign(old.item_id);
  const unauthorizedHandle = handles.assign(unrelated.item_id);
  const input = { mode: 'long_term', target: '排期', evidence: '排期改到周五', replacement: '周五' } as const;
  assert.equal(correctExperience(db, accessFor(first, { handles }), input).status, 'denied');
  assert.equal(correctExperience(db, accessFor(current, { handles, injectionIds: [] }), input).status, 'clarify');
  const access = accessFor(current, { handles, injectionIds: [previousInjection] });
  assert.equal(correctExperience(db, access, { ...input, target: unauthorizedHandle }).status, 'clarify');
  assert.equal(correctExperience(db, access, { ...input, evidence: first.content }).status, 'clarify');
  assert.equal(correctExperience(db, access, { ...input, replacement: '周六' }).status, 'clarify');
  const result = correctExperience(db, access, input);
  assert.equal(result.status, 'corrected');
  if (result.status !== 'corrected') return;
  assert.equal(result.superseded_id, old.item_id);
  assert.equal(result.directive.text, '排期改到周五');
  assert.equal(result.directive.condition, '团队有空时才发邀请');
  assert.equal(getItem(db, result.item_id)?.source_type, 'user_confirmed');
  assert.deepEqual(new Set(evidenceOf(db, result.item_id).map((row) => ({ ...row }))), new Set([
    { record_id: current.record_id, relation: 'origin' }, { record_id: first.record_id, relation: 'context' },
  ]));
  assert.deepEqual(experienceCorrectionDirectives(db, { ...access, profileItemIds: [old.item_id] }), [result.directive]);
  assert.equal(correctExperience(db, access, { ...input, target: handle }).status, 'clarify');
  const resume = record(db, openSession(db), '排期怎么安排？', 2);
  const entries = recall(db, { query: resume.content, trigger: 'user_message', now: resume.ts, tick: resume.tick }).entries;
  assert.ok(entries.some((e) => e.item.item_id === result.item_id));
});

test('temporary mixed-scope correction keeps the durable value and applies its stored condition only to the task', () => {
  const { db, session } = freshStore();
  const first = record(db, session, '前端构建平时用 pnpm，仅限 Linux 构建机。');
  const old = stored(db, first, '前端构建平时用 pnpm', { aliases: ['前端构建'], condition: '仅限 Linux 构建机' });
  const current = record(db, session, '这次前端构建用 npm，平时还是 pnpm；以后报告先给结论。', 1);
  const access = accessFor(current, { previousProfileItemIds: [old.item_id], injectionIds: [injected(db, first)] });
  const call = { mode: 'long_term', target: '前端构建', evidence: '前端构建用 npm', replacement: 'npm' } as const;
  assert.equal(correctExperience(db, access, call).status, 'clarify');
  const temporary = correctExperience(db, access, { ...call, mode: 'temporary' });
  assert.deepEqual(temporary, { status: 'temporary', directive: {
    item_id: old.item_id, text: '前端构建用 npm', condition: '仅限 Linux 构建机', record_id: current.record_id, session_id: session,
  } });
  assert.equal(getItem(db, old.item_id)?.status, 'confirmed');
  assert.deepEqual(experienceCorrectionDirectives(db, access), []);
  const mixed = record(db, session, '这次用 npm，平时还是 pnpm。', 2);
  const work = prepareExperienceBatch(db)!;
  assert.deepEqual(work.records.map((r) => r.record_id), [first.record_id, current.record_id, mixed.record_id]);
  const handled = work.records.find((row) => row.record_id === current.record_id)!;
  assert.doesNotMatch(handled.text, /这次前端构建用 npm/);
  assert.match(handled.text, /以后报告先给结论/);
  assert.match(getRecord(db, current.record_id)!.content, /这次前端构建用 npm/);
  // P2-compile-2: a change citing only the handled (blanked) clause is dropped; the clause stays uncitable.
  const repeat = probeExperienceBatch(db, work, { changes: [replyChange('repeat', '前端构建用 npm', current, '前端构建用 npm')] });
  assert.deepEqual(repeat.result.created, []);
  assert.deepEqual(repeat.rows, [{ change: 'repeat', index: 0, rule: 'change_dropped', clause: 'evidence: quote' }]);
  const batch = applyExperienceBatch(db, work, { changes: [
    replyChange('npm', 'npm', mixed, '用 npm'),
    { op: 'add', id: 'format', kind: 'directive', gist: '报告先给结论', status: 'confirmed', evidence: [evidence(current, '以后报告先给结论')] },
  ] });
  assert.equal(batch.created.length, 1);
  assert.equal(getItem(db, batch.created[0]!)?.gist, '报告先给结论');
  assert.equal(getItem(db, old.item_id)?.gist, '前端构建平时用 pnpm');
});

test('archive handle and Chinese keywords center verbatim evidence within authorized sources', () => {
  const { db, session } = freshStore();
  const past = openSession(db);
  const before = '早晨先散步再买菜。'.repeat(70);
  const quote = '冰箱后面有一盒蓝灰色滤纸。\n我把它留给手冲用。';
  const source = record(db, past, `${before}${quote}\n临时验证码是 482913。接着做其他事。`, 1);
  const batch = prepareExperienceBatch(db)!;
  const written = applyExperienceBatch(db, batch, { changes: [replyChange('paper', '冰箱后面留了一盒手冲滤纸', source, quote)] });
  const item = getItem(db, written.created[0]!)!;
  const suppressed = record(db, past, '蓝灰色滤纸旁有一套祖母的银匙。', 2);
  const suppressedItem = stored(db, suppressed, '蓝灰色滤纸旁有祖母的银匙');
  updateItem(db, suppressedItem.item_id, suppressedItem.version, { suppressed: 1 }, 'user');
  const sealed = record(db, past, '蓝灰色滤纸也印在封存医疗档案的背面。', 3);
  stored(db, sealed, '封存医疗档案背面印着滤纸图样', { visibility: 'sealed' });
  const privateSource = record(db, past, '蓝灰色滤纸还有一批放在我的私人药柜。', 4);
  stored(db, privateSource, '蓝灰色滤纸有一批放在私人药柜', { visibility: 'private' });
  const hidden = record(db, past, '蓝灰色滤纸的一页是敏感标记。', 5, 'user', 'sensitive');
  const otherScope = record(db, past, '蓝灰色滤纸与单独项目有关。', 6);
  stored(db, otherScope, '蓝灰色滤纸与单独项目关联', { scope: 'other-project' });
  record(db, openSession(db), '蓝灰色滤纸是另一个对话的稿件。', 7);
  const current = record(db, session, '帮我查一下蓝灰色滤纸的原话。', 8);
  const handles = new HandleMap();
  const handle = handles.assign(item.item_id);
  const context = accessFor(current, { handles, archiveSessionIds: [past], config: { privacy_mode: 'strict', model_location: 'cloud' } });
  assert.deepEqual(lookupExperience(db, { ...context, authorized: false }, { handle }), []);
  assert.deepEqual(lookupExperience(db, { ...context, archiveSessionIds: [] }, { handle }), []);
  const hit = lookupExperience(db, context, { handle, max_chars: 62 })[0]!;
  assert.equal(hit.record_id, source.record_id);
  assert.equal(hit.session_id, past);
  assert.equal(hit.source, 'user');
  assert.equal(hit.trust, 'high');
  assert.match(hit.excerpt, /蓝灰色滤纸。\n我把它留给手冲用。/);
  assert.doesNotMatch(hit.excerpt, /482913/);
  assert.ok(source.content.includes(hit.excerpt.replace(/^…|…$/g, '')));
  assert.deepEqual(lookupExperience(db, context, { query: '蓝灰色滤纸', time_range: { from: source.ts, to: otherScope.ts } }).map((r) => r.record_id), [source.record_id]);
  assert.deepEqual(lookupExperience(db, context, { time_range: { from: hidden.ts, to: hidden.ts } }), []);
  assert.deepEqual(lookupExperience(db, context, { handle, time_range: { from: source.ts + 1 } }), []);
});

test('forget requires actual current authority and direct instructions, then uses existing purge state', () => {
  const { db, session } = freshStore();
  const original = record(db, session, '春天手帐使用青蓝标签，每行标一个小月亮。');
  const item = stored(db, original, '春天手帐用青蓝标签标一个小月亮', { aliases: ['青蓝标签'] });
  const handles = new HandleMap();
  const handle = handles.assign(item.item_id);
  for (const [content, excerpt] of [
    ['我忘了上次说过什么，青蓝标签是怎么写的？', '我忘了上次说过什么'],
    ['如果我说帮我忘掉青蓝标签，你会怎么做？', '帮我忘掉青蓝标签'],
    ['翻译一下「帮我忘掉青蓝标签」这句话。', '帮我忘掉青蓝标签'],
    ['我没有说帮我忘掉青蓝标签。', '帮我忘掉青蓝标签'],
    ['小林问过我能不能帮我忘掉青蓝标签。', '帮我忘掉青蓝标签'],
    ['我忘记了青蓝标签的原话。', '忘记了青蓝标签'],
  ]) {
    const ordinary = record(db, session, content!, 1);
    assert.equal(forgetExperience(db, accessFor(ordinary, { handles }), { target: '青蓝标签', evidence: excerpt! }).status, 'clarify');
    assert.ok(getItem(db, item.item_id));
  }
  const request = record(db, session, '请帮我忘掉青蓝标签。', 2);
  const context = accessFor(request, { handles });
  assert.equal(forgetExperience(db, { ...context, authorized: false }, { target: '青蓝标签', evidence: request.content }).status, 'denied');
  const generation = forgetGeneration(db);
  const result = forgetExperience(db, context, { target: '青蓝标签', evidence: request.content });
  assert.equal(result.status, 'forgotten');
  if (result.status !== 'forgotten' || result.mode !== 'logical') return;
  assert.deepEqual(result.result, { suppressedItems: 1, maskedRecords: 1 });
  assert.equal(forgetGeneration(db), generation + 1);
  assert.ok(getItem(db, item.item_id));
  assert.ok(getRecord(db, original.record_id));
  assert.deepEqual(lookupExperience(db, context, { handle }), []);
  assert.equal(forgetExperience(db, context, { target: handle, evidence: request.content }).status, 'clarify');
});

test('a rewrite-only batch uses surviving citations and leaves locked items waiting for the user', () => {
  const { db, session } = freshStore();
  const removed = record(db, session, '我的读书方案要用湖蓝封皮和红印章。');
  const surviving = record(db, session, '我的读书方案采用纸质目录，因为翻看更方便。', 1);
  const create = (locked: boolean) => createItem(db, {
    partition: 'user', kind: 'procedure', gist: '读书方案使用湖蓝封皮、红印章和纸质目录',
    source_type: 'user_stated', evidence: [removed.record_id, surviving.record_id], locked,
  }, 'user');
  const ordinary = create(false);
  const locked = create(true);
  applyExperienceBatch(db, prepareExperienceBatch(db)!, { changes: [] });
  const forgotten = executeForget(db, { type: 'records', recordIds: [removed.record_id] });
  assert.equal(forgotten.itemsQueuedForRewrite, 1);
  assert.equal(forgotten.itemsQueuedForUser, 1);
  const watermark = compiledThrough(db);
  const work = prepareExperienceBatch(db)!;
  assert.deepEqual(work.records, []);
  assert.deepEqual(work.rewrites.map((job) => job.item_id), [ordinary.item_id]);
  assert.doesNotMatch(work.request.user, /湖蓝封皮|红印章/);
  const rewrite = {
    item_id: ordinary.item_id, version: work.rewrites[0]!.version, disposition: 'replace',
    gist: '读书方案采用纸质目录', reason: '翻看更方便', evidence: [evidence(surviving)],
  };
  assert.throws(() => applyExperienceBatch(db, work, { changes: [], rewrites: [{ ...rewrite, evidence: [evidence(removed)] }] }), ExperienceReplyError);
  assert.equal(getItem(db, ordinary.item_id)?.gist, '[pending rewrite]');
  assert.equal(compiledThrough(db), watermark);
  const result = applyExperienceBatch(db, work, { changes: [], rewrites: [rewrite], profile: [ordinary.item_id] });
  assert.deepEqual(result.rewritten, [ordinary.item_id]);
  assert.equal(result.watermark, watermark);
  assert.equal(getItem(db, ordinary.item_id)?.gist, '读书方案采用纸质目录');
  assert.equal(getItem(db, ordinary.item_id)?.detail, '翻看更方便');
  assert.equal(getItem(db, locked.item_id)?.gist, '[pending rewrite]');
  assert.match(frozenExperienceProfile(db).profile, /读书方案采用纸质目录/);
  assert.equal(prepareExperienceBatch(db), null);
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { detectExperienceRemember, forgetRequested } from '../../src/capture/experience.ts';
import { applyExperienceBatch, frozenExperienceProfile, prepareExperienceBatch } from '../../src/compile/experience.ts';
import {
  correctExperience, forgetExperience, lookupExperience, rememberExperience, type ExperienceAccess,
} from '../../src/control/experience.ts';
import { recall } from '../../src/retrieve/recall.ts';
import { HandleMap } from '../../src/retrieve/render.ts';
import { preTurn } from '../../src/service/turn.ts';
import { type Db } from '../../src/store/db.ts';
import { logInjection } from '../../src/store/injections.ts';
import { createItem, getItem, supersede, updateItem, type ItemRow } from '../../src/store/items.ts';
import { appendRecord, getRecord, openSession, type RecordRow } from '../../src/store/records.ts';
import { freshStore, probeExperienceBatch } from '../helpers.ts';

const BASE = Math.floor(Date.now() / 1000) - 100;

function say(db: Db, session_id: string, content: string, ts = BASE, sensitivity: RecordRow['sensitivity'] = 'normal') {
  return appendRecord(db, { session_id, source: 'user', role: 'user', content, ts, sensitivity });
}

function asOwner(record: RecordRow, extra: Partial<ExperienceAccess> = {}): ExperienceAccess {
  return { session_id: record.session_id, record_id: record.record_id, authorized: true, ...extra };
}

function fact(db: Db, record: RecordRow, gist: string, aliases: string[], visibility: ItemRow['visibility'] = 'open', quote?: string) {
  const item = createItem(db, { partition: 'user', kind: 'fact', gist, aliases, visibility, importance: 3,
    source_type: 'user_stated', evidence: [record.record_id] });
  if (quote) setCitation(db, item, record, quote);
  return item;
}

function setCitation(db: Db, item: ItemRow, source: RecordRow, quote: string) {
  db.prepare('UPDATE item_evidence SET quote = ? WHERE item_id = ? AND record_id = ?').run(quote, item.item_id, source.record_id);
}

function shown(db: Db, turn: RecordRow, ...items: ItemRow[]) {
  return logInjection(db, { session_id: turn.session_id, record_id: turn.record_id, rendered: items.map((item) => item.gist).join('\n'),
    items: items.map((item) => ({ item_id: item.item_id, score: 1 })), token_estimate: 20 });
}

const experience = { authorized: true, modelLocation: 'cloud' as const };

test('explicit remember saves exact consent once and works in a new logical session before compilation', () => {
  const { db, session } = freshStore();
  const source = say(db, session, '请记住：以后分享终端截图前先打码。');
  const detected = detectExperienceRemember(source.content)!;
  assert.equal(detected.memory, '以后分享终端截图前先打码');
  assert.equal(rememberExperience(db, asOwner(source, { authorized: false }), detected).status, 'denied');
  assert.equal(rememberExperience(db, asOwner(source), { ...detected, memory: '分享截图不用打码' }).status, 'clarify');
  const first = rememberExperience(db, asOwner(source), detected);
  assert.equal(first.status, 'remembered');
  if (first.status !== 'remembered') return;
  assert.deepEqual(rememberExperience(db, asOwner(source), detected), first);
  assert.equal(getItem(db, first.item_id)?.source_type, 'user_confirmed');
  assert.match(frozenExperienceProfile(db).profile, /终端截图前先打码/);
  const future = preTurn(db, { session_id: openSession(db), text: '终端截图发给对方之前要做什么？', now: BASE + 60, recallOptions: { hybrid: {}, experience } });
  assert.match(future.rendered, /终端截图前先打码/u);
  assert.ok(!prepareExperienceBatch(db)?.records.some((record) => record.record_id === source.record_id));
  assert.equal(detectExperienceRemember('如果我说请记住这个，会怎样？'), null);
  assert.equal(detectExperienceRemember('请记住：我下周改用纸质稿。'), null);
  assert.ok(detectExperienceRemember('请记住：下周起以后每次都用纸质稿。'));
});

test('explicit long-term remember preserves the requested restrictions and respects private use', () => {
  const { db, session } = freshStore();
  const formatting = say(db, session, '请长期记住：给我的工作图表做配色时，默认用靛蓝色标注重点，别用红色。');
  const request = detectExperienceRemember(formatting.content)!;
  assert.equal(rememberExperience(db, asOwner(formatting), { ...request, memory: '默认用靛蓝色标注重点' }).status, 'clarify');
  const saved = rememberExperience(db, asOwner(formatting), request);
  assert.equal(saved.status, 'remembered');
  assert.match(frozenExperienceProfile(db).profile, /靛蓝色标注重点，别用红色/u);
  const rehab = say(db, session, '请长期记住，只在我问起自己的事时用：我上次攀岩拉伤后的复健是在松针理疗室做的。', BASE + 1);
  const privateRequest = detectExperienceRemember(rehab.content)!;
  assert.equal(privateRequest.private, true);
  const result = rememberExperience(db, asOwner(rehab), privateRequest);
  assert.equal(result.status, 'remembered');
  if (result.status !== 'remembered') return;
  assert.equal(getItem(db, result.item_id)?.visibility, 'private');
  assert.doesNotMatch(frozenExperienceProfile(db).profile, /松针理疗室/u);
  assert.ok(detectExperienceRemember('请以后记住：先用靛蓝色。'));
});

test('short corrections bind to a previously sent item and next-week exceptions cannot supersede it', () => {
  const { db, session } = freshStore();
  const origin = say(db, session, '我的陶艺课固定在周四晚上。');
  const old = fact(db, origin, '陶艺课固定在周四晚上', []);
  const handles = new HandleMap();
  const handle = handles.assign(old.item_id);
  const earlyInjection = shown(db, origin, old);
  const exception = say(db, session, '下周陶艺课改到周五晚上。', BASE + 1);
  const context = asOwner(exception, { handles, injectionIds: [earlyInjection] });
  const call = { target: '陶艺课', evidence: '陶艺课改到周五晚上', replacement: '周五晚上', mode: 'long_term' as const };
  assert.equal(correctExperience(db, context, call).status, 'clarify');
  assert.equal(correctExperience(db, context, { ...call, mode: 'temporary' }).status, 'temporary');
  assert.equal(getItem(db, old.item_id)?.status, 'confirmed');
  const immediate = shown(db, exception, old);
  const correction = say(db, session, '不对，是周五晚上。', BASE + 2);
  const untrusted = shown(db, correction, old);
  const short = { target: handle, evidence: correction.content, replacement: '周五晚上', mode: 'long_term' as const };
  assert.equal(correctExperience(db, asOwner(correction, { handles, injectionIds: [earlyInjection, untrusted] }), short).status, 'clarify');
  const result = correctExperience(db, asOwner(correction, { handles, injectionIds: [immediate] }), short);
  assert.equal(result.status, 'corrected');
  if (result.status !== 'corrected') return;
  assert.equal(getItem(db, old.item_id)?.status, 'superseded');
  assert.match(getItem(db, result.item_id)!.gist, /陶艺课.*周五/u);
  assert.doesNotMatch(frozenExperienceProfile(db).profile, /周四/u);
  assert.doesNotMatch((db.prepare('SELECT rendered FROM injections WHERE injection_id = ?').get(immediate) as { rendered: string }).rendered, /周四/u);
});

test('short correction trusts current source over a model-guessed task limit and preserves neighboring constraints', () => {
  const { db, session } = freshStore();
  const currentValue = '给我的工作图表做配色时，默认用靛蓝色标注重点，别用红色';
  const origin = say(db, session, `请长期记住：${currentValue}。`);
  const old = fact(db, origin, currentValue, ['工作图表']);
  const query = say(db, session, '这次的工作图表该怎么配色？', BASE + 1);
  const prior = shown(db, query, old);
  const handles = new HandleMap();
  const handle = handles.assign(old.item_id);
  const correction = say(db, session, '不对，是墨绿色。', BASE + 2);
  const call = { target: handle, mode: 'temporary' as const, evidence: correction.content, replacement: '墨绿色', condition: '这次的工作图表' };
  const outcome = correctExperience(db, asOwner(correction, { handles, injectionIds: [prior] }), call);
  assert.equal(outcome.status, 'corrected');
  if (outcome.status !== 'corrected') return;
  assert.equal(outcome.directive.condition, null);
  assert.equal(getItem(db, outcome.item_id)?.gist, '给我的工作图表做配色时，默认用墨绿色标注重点，别用红色');
  assert.doesNotMatch(frozenExperienceProfile(db).profile, /靛蓝色/u);
  assert.match(frozenExperienceProfile(db).profile, /工作图表做配色时，默认用墨绿色标注重点，别用红色/u);
});

test('negative correction retracts the uniquely grounded claim and ambiguous previous items cause clarification', () => {
  const { db, session } = freshStore();
  const origin = say(db, session, '我固定周四去陶艺课，家庭练琴也在周四。');
  const pottery = fact(db, origin, '陶艺课固定在周四晚上', ['陶艺课']);
  const piano = fact(db, origin, '家庭练琴也固定在周四晚上', ['家庭练琴']);
  const both = shown(db, origin, pottery, piano);
  const unclear = say(db, session, '不是周四。', BASE + 1);
  const negation = { mode: 'long_term' as const, evidence: unclear.content };
  assert.equal(correctExperience(db, asOwner(unclear, { injectionIds: [both] }), negation).status, 'clarify');
  const one = shown(db, unclear, pottery);
  const clearer = say(db, session, '不是周四。', BASE + 2);
  assert.deepEqual(correctExperience(db, asOwner(clearer, { injectionIds: [one] }), negation), { status: 'retracted', item_id: pottery.item_id });
  assert.equal(getItem(db, pottery.item_id)?.status, 'archived');
  assert.equal(getItem(db, piano.item_id)?.status, 'confirmed');
  assert.ok(!frozenExperienceProfile(db).profileItemIds.includes(pottery.item_id));
});

test('logical forget hides both versions, their source spans and cached injections while retaining shared raw records', () => {
  const { db, session } = freshStore();
  const oldSource = say(db, session, '排练地址是松林大楼，我喝无糖茶。');
  const old = fact(db, oldSource, '排练地址是松林大楼', ['排练地址'], 'open', oldSource.content);
  const tea = fact(db, oldSource, '我喝无糖茶', ['无糖茶'], 'open', '我喝无糖茶');
  appendRecord(db, { session_id: session, role: 'assistant', source: 'assistant', content: '我记下排练地址是松林大楼。', ts: BASE });
  const newest = say(db, session, '排练地址改到橙湾大楼，记得我喝无糖茶。', BASE + 1);
  const current = supersede(db, old.item_id, { partition: 'user', kind: 'fact', gist: '排练地址是橙湾大楼', aliases: ['排练地址'],
    source_type: 'user_stated', status: 'confirmed', evidence: [newest.record_id] }, 'compiler', newest.ts);
  setCitation(db, current, newest, '排练地址改到橙湾大楼');
  const cached = shown(db, newest, current, tea);
  const ask = say(db, session, '请忘掉排练地址是橙湾大楼这条记忆。', BASE + 2);
  const handles = new HandleMap();
  const oldHandle = handles.assign(old.item_id);
  const newHandle = handles.assign(current.item_id);
  const access = asOwner(ask, { handles });
  assert.deepEqual(forgetExperience(db, access, { target: '排练地址', evidence: ask.content }), {
    status: 'forgotten', mode: 'logical', result: { suppressedItems: 2, maskedRecords: 3 },
  });
  assert.ok(getRecord(db, oldSource.record_id));
  assert.ok(getRecord(db, newest.record_id));
  assert.ok(getItem(db, tea.item_id));
  assert.equal((db.prepare('SELECT rendered FROM injections WHERE injection_id = ?').get(cached) as { rendered: string }).rendered, '');
  assert.doesNotMatch(frozenExperienceProfile(db).profile, /松林大楼|橙湾大楼/u);
  assert.match(frozenExperienceProfile(db).profile, /无糖茶/u);
  const query = say(db, session, '请把原文里的茶偏好给我看看。', BASE + 3);
  const next = asOwner(query, { handles });
  for (const handle of [oldHandle, newHandle]) assert.deepEqual(lookupExperience(db, next, { handle }), []);
  for (const name of ['松林大楼', '橙湾大楼']) assert.deepEqual(lookupExperience(db, next, { query: name }), []);
  const raw = lookupExperience(db, next, { query: '无糖茶' });
  assert.ok(raw.some((row) => row.record_id === oldSource.record_id));
  assert.doesNotMatch(JSON.stringify(raw), /松林大楼|橙湾大楼/u);
  const batch = prepareExperienceBatch(db)!;
  assert.doesNotMatch(batch.request.user, /松林大楼|橙湾大楼/u);
  assert.match(batch.request.user, /无糖茶/u);
  // P2-compile-2: a change citing a forgotten record is dropped, and nothing resurrects it.
  const resurrect = probeExperienceBatch(db, batch, { changes: [{ id: 'resurrect', op: 'add', kind: 'fact', gist: '排练地址是松林大楼', status: 'confirmed',
    evidence: [{ record_id: oldSource.record_id, quote: '排练地址是松林大楼' }] }] });
  assert.deepEqual(resurrect.result.created, []);
  assert.equal(resurrect.rows.length, 1);
  assert.equal(resurrect.rows[0]!.rule, 'change_dropped');
  assert.match(resurrect.rows[0]!.clause, /^evidence: /);
  assert.equal(resurrect.gists.length, (db.prepare('SELECT count(*) AS n FROM items').get() as { n: number }).n);
  const recalled = recall(db, { query: '排练地址在哪？', tick: query.tick, now: query.ts, trigger: 'user_message', hybrid: {}, experience });
  assert.ok(!recalled.entries.some(({ item }) => item.item_id === old.item_id || item.item_id === current.item_id));
});

test('physical forget reports collateral impact and requires fresh confirmation tied to unchanged impact', () => {
  const { db, session } = freshStore();
  const source = say(db, session, '排练地址是琥珀小楼，我喝无糖茶。');
  const address = fact(db, source, '排练地址是琥珀小楼', ['排练地址']);
  const tea = fact(db, source, '我喝无糖茶', ['无糖茶']);
  const ask = say(db, session, '请永久删除排练地址的原始记录。', BASE + 1);
  const call = { target: '排练地址', evidence: ask.content };
  const preview = forgetExperience(db, asOwner(ask), call);
  assert.equal(preview.status, 'confirm_required');
  if (preview.status !== 'confirm_required') return;
  assert.deepEqual(preview.impact, { records: 1, items: 2, otherItems: 1, queuedItems: 0 });
  assert.ok(getItem(db, address.item_id));
  assert.ok(getItem(db, tea.item_id));
  assert.equal(forgetExperience(db, asOwner(ask), { ...call, mode: 'confirm', confirmation_id: preview.confirmation_id }).status, 'clarify');
  updateItem(db, tea.item_id, tea.version, { importance: 4 }, 'user');
  const stale = say(db, session, '确认永久删除。', BASE + 2);
  assert.equal(forgetExperience(db, asOwner(stale), { mode: 'confirm', confirmation_id: preview.confirmation_id, evidence: stale.content }).status, 'clarify');
  assert.ok(getRecord(db, source.record_id));
  const again = say(db, session, ask.content, BASE + 3);
  const proof = forgetExperience(db, asOwner(again), call);
  assert.equal(proof.status, 'confirm_required');
  if (proof.status !== 'confirm_required') return;
  const confirm = say(db, session, '确认永久删除。', BASE + 4);
  const done = forgetExperience(db, asOwner(confirm), { mode: 'confirm', confirmation_id: proof.confirmation_id, evidence: confirm.content });
  assert.equal(done.status, 'forgotten');
  if (done.status !== 'forgotten' || done.mode !== 'physical') return;
  assert.equal(done.result.itemsDeleted, 2);
  assert.equal(getRecord(db, source.record_id), undefined);
});

test('private Hermes context requires the owner and the active task on dynamic, profile and archive surfaces', () => {
  const { db, session } = freshStore();
  const source = say(db, session, '我反酸那次喝了燕麦粥，后来好一点。');
  const secret = fact(db, source, '我反酸那次喝了燕麦粥', ['反酸'], 'private');
  const marked = say(db, session, '我的隐私编码来自星石诊所。', BASE, 'sensitive');
  const protectedOpen = fact(db, marked, '我的隐私编码来自星石诊所', ['星石诊所']);
  const ask = (text: string, modelLocation: 'local' | 'cloud' = 'cloud', privacy_mode: 'balanced' | 'strict' = 'balanced', previousUserRecordId?: string) =>
    preTurn(db, { session_id: session, text, now: BASE + 5, skipRolloverCheck: true, recallOptions: { hybrid: {}, experience: { authorized: true, modelLocation, previousUserRecordId } },
      config: { model_location: modelLocation, privacy_mode } });
  const other = ask('同事最近反酸，她上次吃什么缓解的？');
  assert.doesNotMatch(other.rendered, /燕麦粥/u);
  assert.doesNotMatch(ask('反酸那次，她吞下什么才缓过来？').rendered, /燕麦粥/u);
  assert.doesNotMatch(ask('她喝过什么，后来反酸好一些？').rendered, /燕麦粥/u);
  assert.doesNotMatch(ask('帮我翻译「我反酸时喝什么能缓解？」').rendered, /燕麦粥/u);
  const self = ask('我上次说的「反酸」是怎么缓解的？');
  assert.match(self.rendered, /燕麦粥/u);
  const follow = ask('那上次是怎么处理的？', 'cloud', 'balanced', self.record.record_id);
  assert.match(follow.rendered, /燕麦粥/u);
  assert.match(ask('我带给她的燕麦粥，是不是跟我反酸那次喝的一样？').rendered, /燕麦粥/u);
  assert.doesNotMatch(ask('我上次反酸那件事是怎么缓解的？', 'cloud', 'strict').rendered, /燕麦粥/u);
  assert.doesNotMatch(ask('我星石诊所的隐私编码是什么？').rendered, /星石诊所/u);
  assert.ok(!frozenExperienceProfile(db).profileItemIds.includes(secret.item_id));
  assert.ok(!frozenExperienceProfile(db).profileItemIds.includes(protectedOpen.item_id));
  const ownRaw = ask('我上次说的反酸原话是什么？');
  const scopes = { authorized: true, session_id: session, record_id: ownRaw.record.record_id };
  assert.deepEqual(lookupExperience(db, { ...scopes, config: { model_location: 'cloud' } }, { query: '反酸', time_range: { from: source.ts, to: source.ts } }), []);
  assert.match(lookupExperience(db, { ...scopes, config: { model_location: 'local' } }, { query: '反酸', time_range: { from: source.ts, to: source.ts } })[0]!.excerpt, /燕麦粥/u);
  const otherRaw = ask('同事反酸，她上次的原话是什么？', 'local');
  assert.deepEqual(lookupExperience(db, asOwner(otherRaw.record, { config: { model_location: 'local' } }), { query: '反酸', time_range: { from: source.ts, to: source.ts } }), []);
});

test('remembered private facts and private injections protect uncited assistant and tool echoes from later archive calls', () => {
  const { db, session } = freshStore();
  const source = say(db, session, '请长期记住，只在我问起自己的事时用：我上次攀岩拉伤后的复健是在松针理疗室做的。');
  const recorded = rememberExperience(db, asOwner(source), detectExperienceRemember(source.content)!);
  assert.equal(recorded.status, 'remembered');
  const echo = (role: 'assistant' | 'tool', content: string) => appendRecord(db, { session_id: session, role,
    source: role === 'assistant' ? role : 'tool:read', content, ts: BASE });
  const assistant = echo('assistant', '已记住：你的复健是在松针理疗室做的。');
  const tool = echo('tool', '复健机构：松针理疗室。');
  const ask = (text: string) => preTurn(db, { session_id: session, now: BASE + 1, text, skipRolloverCheck: true,
    recallOptions: { hybrid: {}, experience } });
  assert.match(ask('你还记得攀岩拉伤后的复健在哪家做的来着？').rendered, /松针理疗室/u);
  const injectedEcho = echo('assistant', '上次的复健机构是松针理疗室。');
  const third = ask('同事也拉伤了，她应该去哪家做复健？');
  assert.doesNotMatch(third.rendered, /松针理疗室/u);
  const lookup = { query: '松针理疗室', time_range: { from: BASE, to: BASE } };
  for (const model_location of ['cloud', 'local'] as const) {
    assert.deepEqual(lookupExperience(db, asOwner(third.record, { config: { model_location } }), lookup), []);
  }
  const translator = ask('帮我翻译「我上次攀岩拉伤后的复健去哪里做？」');
  assert.deepEqual(lookupExperience(db, asOwner(translator.record, { config: { model_location: 'local' } }), lookup), []);
  const cloud = prepareExperienceBatch(db)!;
  assert.doesNotMatch(cloud.request.user, /松针理疗室/u);
  const local = prepareExperienceBatch(db, { config: { model_location: 'local' } })!;
  assert.equal(local.records.find((row) => row.record_id === assistant.record_id)?.private_source, true);
  assert.equal(local.records.find((row) => row.record_id === injectedEcho.record_id)?.private_source, true);
  assert.ok(!local.records.some((row) => row.record_id === tool.record_id));
});

test('C5 simple forget mode: a plain forget request takes the delete flow (preview, then "确认删除")', () => {
  const { db, session } = freshStore();
  const source = say(db, session, '排练地址是琥珀小楼。');
  const address = fact(db, source, '排练地址是琥珀小楼', ['排练地址']);
  const ask = say(db, session, '请忘掉排练地址这条记忆。', BASE + 1);
  const r = forgetExperience(db, asOwner(ask, { forgetMode: 'simple' }), { target: '排练地址', evidence: ask.content });
  assert.equal(r.status, 'confirm_required');
  assert.ok(getItem(db, address.item_id), 'nothing goes before the confirmation');
});

test('C5 review: Hermes in keepsake mode treats "删除…记忆" and "把…记忆删掉" as delete (preview first), like Claude Code', () => {
  for (const words of ['删除排练地址这条记忆。', '请把排练地址这条记忆删掉。']) {
    const { db, session } = freshStore();
    const source = say(db, session, '排练地址是琥珀小楼。');
    const address = fact(db, source, '排练地址是琥珀小楼', ['排练地址']);
    const ask = say(db, session, words, BASE + 1);
    const r = forgetExperience(db, asOwner(ask, { forgetMode: 'keepsake' }), { target: '排练地址', evidence: ask.content });
    assert.equal(r.status, 'confirm_required', words);
    assert.ok(getItem(db, address.item_id));
  }
});

test('R1-2: relaxed multi-clause natural Chinese remember/forget requests work while blocking temporary and negative guards', () => {
  const allergy = detectExperienceRemember('以后回复我的时候尽量简洁一点，另外帮我记住我对海鲜过敏');
  assert.ok(allergy);
  assert.equal(allergy.memory, '我对海鲜过敏');
  assert.equal(allergy.evidence, '另外帮我记住我对海鲜过敏');

  const yoga = detectExperienceRemember('对了，顺便帮我记一下，我平时周三晚上要上瑜伽课，别安排提醒');
  assert.ok(yoga);
  assert.equal(yoga.memory, '我平时周三晚上要上瑜伽课，别安排提醒');

  // Guardrails still block questions, hypotheticals, third-party reports, and temporary exceptions.
  assert.equal(detectExperienceRemember('以后回复简洁一点，另外帮我记住我这周先不吃辣'), null);
  assert.equal(detectExperienceRemember('你能记住我对海鲜过敏吗？'), null);
  assert.equal(detectExperienceRemember('刚才他顺便记下了会议纪要'), null);

  const forgetNatural = '哎对了，之前让你记的那个临时密码可以忘掉了，现在用不上了';
  assert.equal(forgetRequested(forgetNatural, forgetNatural), true);
  assert.equal(forgetRequested('我忘了带伞', '我忘了带伞'), false);
  assert.equal(forgetRequested('他说他早就忘掉那件事了', '他说他早就忘掉那件事了'), false);
  assert.equal(forgetRequested('别忘了周三要开会', '别忘了周三要开会'), false);
});

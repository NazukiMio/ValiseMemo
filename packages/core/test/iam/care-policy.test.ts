// IAM-1 milestone B: main's private policy (§11.8) — R1 topicality, the R2 care area and usage note, the
// `privacy.main_policy` switch. Offline; no model, no embedder (vector candidates are passed in).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { recall } from '../../src/retrieve/recall.ts';
import { STATIC_INSTRUCTIONS } from '../../src/retrieve/render.ts';
import { MemoryService } from '../../src/service/api.ts';
import { type Db } from '../../src/store/db.ts';
import { createItem, updateItem, type ItemRow } from '../../src/store/items.ts';
import { appendRecord, openSession } from '../../src/store/records.ts';
import { mainPrincipal, MAIN_CARE, MAIN_LEGACY, MAIN_TOPIC } from '../../src/iam/builtin.ts';
import { CARE_BUDGET, CARE_HEADER, CARE_NOTE, careText, mainGuide, selectCare, stripCare } from '../../src/retrieve/care.ts';
import { hybridTopicFrame } from '../../src/retrieve/hybrid-policy.ts';
import { prepareExperienceBatch } from '../../src/compile/experience.ts';
import { frozenProfile, profileEligible } from '../../src/compile/profile.ts';
import { experienceRecordPrivacy } from '../../src/store/experience.ts';
import { nowTs } from '../../src/store/db.ts';
import { agentOptions, loadServiceConfig, type ServiceConfig } from '../../src/service/config.ts';
import { validateGroup } from '../../src/iam/policy.ts';
import { estimateTokens } from '../../src/retrieve/tokens.ts';
import { rowKey, queryKey } from '../../src/retrieve/hybrid.ts';
import { freshStore } from '../helpers.ts';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

const NOW = 1_790_000_000;

type Opts = Partial<Pick<ItemRow, 'kind' | 'visibility' | 'importance' | 'condition'>> & { category?: ItemRow['category']; status?: 'confirmed' | 'tentative'; aliases?: string[] };
function item(db: Db, gist: string, o: Opts = {}): ItemRow {
  const s = openSession(db, 'seed', NOW - 100);
  const rec = appendRecord(db, { session_id: s, role: 'user', source: 'user', content: gist, ts: NOW - 100 });
  return createItem(db, {
    partition: 'user', kind: o.kind ?? 'fact', gist, source_type: 'user_stated', status: o.status ?? 'confirmed',
    importance: (o.importance ?? 2) as 1 | 2 | 3 | 4, visibility: o.visibility ?? 'open', evidence: [rec.record_id],
    ...(o.category && { category: o.category }), ...(o.condition && { condition: o.condition }), ...(o.aliases && { aliases: o.aliases }),
  });
}

const svcFor = (db: Db, cfg: ServiceConfig = {}) => new MemoryService(db, cfg);

test('built-in groups are valid; topic and care differ from legacy only in the private turn rule and the care surface', () => {
  for (const g of [MAIN_LEGACY, MAIN_TOPIC, MAIN_CARE]) assert.deepEqual(validateGroup(g), [], g.name);
  const sids = (g: typeof MAIN_LEGACY) => g.statements.map((s) => s.sid);
  assert.deepEqual(sids(MAIN_TOPIC).filter((s) => !sids(MAIN_LEGACY).includes(s)), []);
  assert.deepEqual(sids(MAIN_LEGACY).filter((s) => !sids(MAIN_TOPIC).includes(s)), ['private-owner-task']);
  assert.deepEqual(sids(MAIN_CARE).filter((s) => !sids(MAIN_TOPIC).includes(s)), ['care-category', 'care-kind']);
});

test('care selection: confirmed private health/trauma or boundary/directive items; never open, sealed, tentative or suppressed', () => {
  const { db } = freshStore();
  const health = item(db, '对青霉素过敏', { visibility: 'private', category: 'health' });
  const trauma = item(db, '车祸后害怕开夜车', { visibility: 'private', category: 'trauma' });
  const boundary = item(db, '副业学习不要告诉雇主', { visibility: 'private', kind: 'boundary' });
  const directive = item(db, '提到体重时别给建议', { visibility: 'private', kind: 'directive' });
  item(db, '收入是保密的', { visibility: 'private', category: 'money' });
  item(db, '每周三去心理咨询', { visibility: 'private' }); // no category, kind fact: not care
  item(db, '膝盖不好', { visibility: 'open', category: 'health' }); // open: the profile has it
  item(db, '抑郁症病史', { visibility: 'sealed', category: 'health' });
  item(db, '可能有偏头痛', { visibility: 'private', category: 'health', status: 'tentative' });
  const sup = item(db, '低血糖时要喝果汁', { visibility: 'private', category: 'health' });
  updateItem(db, sup.item_id, sup.version, { suppressed: 1 } as never, 'user');
  const sel = selectCare(db, mainPrincipal('care'), NOW);
  assert.deepEqual(new Set(sel.items.map((i) => i.item_id)), new Set([health.item_id, trauma.item_id, boundary.item_id, directive.item_id]));
  assert.deepEqual(selectCare(db, mainPrincipal('topic'), NOW).items, [], 'topic has no care surface');
  assert.deepEqual(selectCare(db, mainPrincipal('legacy'), NOW).items, []);
});

test('care selection: conditions and instructions alternate, 150-token budget with header and note, whole items only', () => {
  const { db } = freshStore();
  const low = item(db, 'low importance health item', { visibility: 'private', category: 'health', importance: 1 });
  const high = item(db, 'high importance health item', { visibility: 'private', category: 'health', importance: 4 });
  for (let i = 0; i < 12; i++) item(db, `boundary number ${i}: never schedule anything before ten in the morning on weekdays`, { visibility: 'private', kind: 'boundary', importance: 3 });
  const sel = selectCare(db, mainPrincipal('care'), NOW);
  assert.equal(sel.items[0]!.item_id, high.item_id, 'importance first');
  assert.ok(sel.items.some((i) => i.item_id === low.item_id), 'twelve boundaries no longer crowd out the second health item');
  assert.ok(sel.eligible > sel.items.length);
  const text = careText(sel);
  assert.ok(estimateTokens(text) <= CARE_BUDGET, `${estimateTokens(text)}`);
  assert.ok(text.startsWith(`${CARE_HEADER}\n${CARE_NOTE}\n- high importance health item`));
  for (const l of sel.lines) assert.ok(text.includes(l), 'whole lines only');
});

test('care selection: a depression item still gets a slot among many important directives; a long line is skipped, not the rest', () => {
  const { db } = freshStore();
  for (let i = 0; i < 6; i++) item(db, `指令${i}：回复时先给结论，再给理由，不要用表情符号`, { visibility: 'private', kind: 'directive', importance: 4 });
  item(db, `${'很长的一条过敏说明'.repeat(12)}`, { visibility: 'private', category: 'health', importance: 4 });
  const depression = item(db, '我有抑郁症，正在接受治疗', { visibility: 'private', category: 'health', importance: 3 });
  const sel = selectCare(db, mainPrincipal('care'), NOW);
  assert.ok(sel.items.some((i) => i.item_id === depression.item_id), sel.lines.join('\n'));
  assert.ok(sel.items.some((i) => i.kind === 'directive'));
  assert.ok(estimateTokens(careText(sel)) <= CARE_BUDGET);
});

test('care policy: the area is in the session profile (also at profile budget 0), its items are not repeated in turn recall', () => {
  const { db } = freshStore();
  const allergy = item(db, '我对青霉素过敏', { visibility: 'private', category: 'health', aliases: ['青霉素'] });
  item(db, '喜欢手冲咖啡', { kind: 'preference', importance: 3 });
  const svc = svcFor(db);
  const s = svc.sessionOpen({ agent: 'claude-code', host_session_id: 'care-1', now: NOW });
  assert.ok(s.context.startsWith(mainGuide('care')), 'guide with the note');
  assert.match(s.context, /<memory-profile>\n- 喜欢手冲咖啡\n\nPrivate care \(confirmed, always shown\):\nPrivate: use it.*\n- 我对青霉素过敏\n<\/memory-profile>/);
  const t = svc.turnUser({ session_id: s.session_id, text: '我对青霉素过敏，感冒了能吃什么药？', now: NOW + 1 });
  assert.doesNotMatch(t.context, /我对青霉素过敏/, 'already in the profile');
  const row = db.prepare('SELECT profile_items FROM v2_sessions WHERE handle = ?').get(s.session_id) as { profile_items: string };
  assert.ok((JSON.parse(row.profile_items) as string[]).includes(allergy.item_id));

  const zero = svcFor(db, { budgets: { profile_tokens: 0 } });
  const z = zero.sessionOpen({ agent: 'claude-code', host_session_id: 'care-0', now: NOW });
  assert.equal(z.context, `<memory-profile>\n${CARE_HEADER}\n${CARE_NOTE}\n- 我对青霉素过敏\n</memory-profile>`, 'care alone, no guide');
});

test('the switch: topic has the note and no care area; legacy is the pre-IAM guide and owner rule; per-host override', () => {
  const { db } = freshStore();
  item(db, '我对青霉素过敏', { visibility: 'private', category: 'health', aliases: ['青霉素'] });
  const topic = svcFor(db, { privacy: { main_policy: 'topic' } }).sessionOpen({ agent: 'claude-code', host_session_id: 't', now: NOW });
  assert.equal(topic.context, mainGuide('topic'));
  assert.ok(mainGuide('topic').includes(CARE_NOTE) && !mainGuide('topic').includes('bring them up unprompted'));
  const legacy = svcFor(db, { privacy: { main_policy: 'legacy' } }).sessionOpen({ agent: 'claude-code', host_session_id: 'l', now: NOW });
  assert.equal(legacy.context, STATIC_INSTRUCTIONS);
  const cfg: ServiceConfig = { privacy: { main_policy: 'topic' }, agents: { hermes: { main_policy: 'legacy' } }, default_agent: { main_policy: 'care' } };
  assert.equal(agentOptions(cfg, 'hermes').main_policy, 'legacy');
  assert.equal(agentOptions(cfg, 'claude-code').main_policy, 'care', 'default_agent beats the store-wide value');
  assert.equal(agentOptions({}, 'x').main_policy, 'care');
  assert.throws(() => agentOptions({ privacy: { main_policy: 'open' as never } }, 'x'), /main_policy: must be one of care, topic, legacy/);
  const { dir } = freshStore();
  writeFileSync(join(dir, 'valise.json'), JSON.stringify({ privacy: { main_policy: 'care', extra: 1 } }));
  assert.throws(() => loadServiceConfig(join(dir, 'memory.db')), /privacy\.extra: unknown key/);
});

test('note placement: under care the turn private section starts with the note; under topic it does not', () => {
  const { db } = freshStore();
  item(db, '我在吃舍曲林，医生让我每天早上吃一片', { visibility: 'private', aliases: ['舍曲林'] });
  for (const policy of ['care', 'topic'] as const) {
    const svc = svcFor(db, { privacy: { main_policy: policy } });
    const s = svc.sessionOpen({ agent: 'claude-code', host_session_id: `n-${policy}`, now: NOW });
    const t = svc.turnUser({ session_id: s.session_id, text: '我吃的舍曲林应该什么时候吃？', now: NOW + 1 });
    assert.match(t.context, policy === 'care' ? new RegExp(`<memory-private>\\n${CARE_NOTE.replace(/[.?]/g, '\\$&')}\\n- #`) : /<memory-private>\n- #/, policy);
    const stored = db.prepare('SELECT rendered FROM injections WHERE injection_id = ?').get(t.injection_id) as { rendered: string };
    assert.ok(!stored.rendered.includes(CARE_NOTE), 'the injection log keeps the rendered block without the note');
  }
});

test('R1 drops the owner proof but keeps the frame, sealed and strict-cloud blocks', () => {
  const { db } = freshStore();
  item(db, '我在吃舍曲林，医生让我每天早上吃一片', { visibility: 'private', aliases: ['舍曲林'] });
  item(db, '我有抑郁症病史', { visibility: 'sealed', aliases: ['抑郁症'] });
  const svc = svcFor(db);
  const s = svc.sessionOpen({ agent: 'claude-code', host_session_id: 'r1', now: NOW });
  // A topical question without "my ...": the owner proof failed it before; topicality passes it now.
  assert.match(svc.turnUser({ session_id: s.session_id, text: '舍曲林早上吃还是晚上吃比较好？', now: NOW + 1 }).context, /每天早上吃一片/);
  const legacy = svcFor(db, { privacy: { main_policy: 'legacy' } });
  const ls = legacy.sessionOpen({ agent: 'claude-code', host_session_id: 'r1-legacy', now: NOW });
  assert.doesNotMatch(legacy.turnUser({ session_id: ls.session_id, text: '舍曲林早上吃还是晚上吃比较好？', now: NOW + 2 }).context, /每天早上吃一片/);
  // Frame: third person, general information, writing sample. (The frame's third-person list is narrow: "她在吃…"
  // is not caught; reported with the "my friend" known issue.)
  for (const text of ['她问舍曲林一般有什么副作用', 'What does sertraline do to her sleep?', '帮我写一篇介绍舍曲林的科普文章']) {
    assert.doesNotMatch(svc.turnUser({ session_id: s.session_id, text, now: NOW + 3 }).context, /每天早上吃一片/, text);
  }
  assert.doesNotMatch(svc.turnUser({ session_id: s.session_id, text: '我的抑郁症最近怎么样了', now: NOW + 4 }).context, /抑郁症病史/, 'sealed never');
  // Strict privacy with a cloud model: no private on the turn, no care area.
  item(db, '对花粉过敏', { visibility: 'private', category: 'health' });
  const strict = svcFor(db, { default_agent: { model_location: 'cloud' } });
  strict.retrieveConfig = () => ({ privacy_mode: 'strict', model_location: 'cloud' });
  const ss = strict.sessionOpen({ agent: 'claude-code', host_session_id: 'strict', now: NOW });
  assert.doesNotMatch(ss.context, /Private care/);
  assert.doesNotMatch(strict.turnUser({ session_id: ss.session_id, text: '舍曲林早上吃还是晚上吃比较好？', now: NOW + 5 }).context, /每天早上吃一片/);
});

test('vector and cue candidates obey the same policy as lexical hits', () => {
  const { db } = freshStore();
  const priv = item(db, '每天早上吃一片舍曲林', { visibility: 'private' });
  const sealed = item(db, '抑郁症病史', { visibility: 'sealed' });
  const hybrid = { openSimilarity: 0.5, privateSimilarity: 0.5, cueOpenSimilarity: 0.6, cuePrivateSimilarity: 0.6 };
  const run = (query: string, policy: 'care' | 'topic' | 'legacy', via: 'item' | 'cue', relevance: number) => recall(db, {
    query, trigger: 'user_message', now: NOW, hybrid, principal: mainPrincipal(policy), ownerTaskRewrite: policy === 'legacy',
    experience: { authorized: true, modelLocation: 'cloud' },
    extraCandidates: [priv, sealed].map((i) => ({ item_id: i.item_id, relevance, via, rowKey: rowKey(i), queryKey: queryKey(query) })),
  }).entries.map((e) => e.item.item_id);
  // No lexical overlap: only the semantic candidate can make the private item topical.
  const q = '最近心情不好，晚上睡不着怎么办';
  for (const policy of ['care', 'topic'] as const) {
    assert.deepEqual(run(q, policy, 'item', 0.55), [priv.item_id], `${policy}: item vector above the private threshold`);
    assert.deepEqual(run(q, policy, 'cue', 0.55), [], `${policy}: a cue hit uses the cue threshold`);
    assert.deepEqual(run(q, policy, 'cue', 0.65), [priv.item_id], `${policy}: cue above its threshold`);
    assert.deepEqual(run('她想知道晚上睡不着怎么办', policy, 'item', 0.9), [], `${policy}: the frame blocks vector hits too`);
  }
  assert.deepEqual(run(q, 'legacy', 'item', 0.9), [], 'legacy: no owner task, no private');
});

test('restrict trigger on care items: sealing or suppressing one re-freezes the session profile without it', () => {
  const { db } = freshStore();
  const allergy = item(db, '我对青霉素过敏', { visibility: 'private', category: 'health' });
  const knee = item(db, '膝盖不好，不能久走', { visibility: 'private', category: 'health' });
  const svc = svcFor(db);
  const s = svc.sessionOpen({ agent: 'claude-code', host_session_id: 'trig', now: NOW });
  const profile = () => (db.prepare('SELECT profile, generation FROM v2_sessions WHERE handle = ?').get(s.session_id) as { profile: string; generation: number });
  assert.match(profile().profile, /青霉素/);
  // v2_restrict_item fires on any visibility or suppression update of a private profile item (care items are private).
  updateItem(db, allergy.item_id, allergy.version, { visibility: 'sealed' }, 'user');
  assert.equal(profile().generation, -1, 'frozen profile cleared');
  svc.turnUser({ session_id: s.session_id, text: '今天天气不错', now: NOW + 1 });
  assert.doesNotMatch(profile().profile, /青霉素/, 'recomputed without the sealed item');
  assert.match(profile().profile, /膝盖不好/);
  void knee;
});

test('M1-A: hybridTopicFrame blocks mixed-person and external-draft turns while allowing user-hosted social turns', () => {
  for (const text of [
    '帮我同事写一封发给客户确认晚宴菜单的邮件',
    '我妹妹对牛奶过敏，帮她选个生日蛋糕',
    '我替朋友问一下，他最近失眠怎么办',
    '把“我对花生过敏”翻译成英文',
    'Draft an email to my client about the dinner menu',
  ]) {
    const f = hybridTopicFrame(text);
    assert.equal(f.personal, false, text);
    assert.equal(f.suppressCare, true, text);
  }
  for (const text of [
    '周五晚上在静安找家本帮菜请朋友吃饭，帮我推荐菜品和避坑',
    '周日带爸妈逛苏州，帮我排半天轻松行程',
    '我同事和我都在吃舍曲林，我的剂量合适吗？',
    '润色“下雨了”的例句，按我之前要求的简洁直接的语气写。',
  ]) {
    const f = hybridTopicFrame(text);
    assert.equal(f.personal, true, text);
    assert.equal(f.suppressCare, false, text);
  }
});

test('M1-A: stripCare and sessionOpen(suppress_care) physically omit care area on external turns', () => {
  const { db } = freshStore();
  item(db, '喜欢手冲咖啡', { kind: 'preference', importance: 3 });
  item(db, '用户对花生严重过敏，外出就餐必须避开', { visibility: 'private', category: 'health' });
  const svc = svcFor(db);
  const full = svc.sessionOpen({ agent: 'hermes', host_session_id: 'care-strip-1', now: NOW });
  assert.match(full.context, /喜欢手冲咖啡/);
  assert.match(full.context, /花生严重过敏/);
  const stripped = svc.sessionOpen({ agent: 'hermes', host_session_id: 'care-strip-1', now: NOW + 1, suppress_care: true });
  assert.match(stripped.context, /喜欢手冲咖啡/);
  assert.doesNotMatch(stripped.context, /Private care/);
  assert.doesNotMatch(stripped.context, /花生严重过敏/);
  assert.equal(stripCare(`<memory-profile>\n${CARE_HEADER}\n${CARE_NOTE}\n- only care\n</memory-profile>`), '');

  const turnExt = svc.turnUser({ session_id: full.session_id, text: '帮我同事写一封发给客户确认晚宴菜单的邮件', now: NOW + 2 });
  assert.equal(turnExt.suppress_care, true);
  const turnRow = db.prepare('SELECT frozen_ids FROM v2_turns ORDER BY rowid DESC LIMIT 1').get() as { frozen_ids: string };
  assert.deepEqual(JSON.parse(turnRow.frozen_ids).care, []);
});

test('M1-A (T1): care-area echoes in assistant replies stay private from cloud compile while unrelated turns stay open', () => {
  const { db } = freshStore();
  const careItem = item(db, '用户对花生严重过敏，外出就餐必须避开', { visibility: 'private', category: 'health', aliases: ['花生'] });
  const svc = svcFor(db);
  const s = svc.sessionOpen({ agent: 'claude-code', host_session_id: 'care-echo', now: NOW });
  svc.turnUser({ session_id: s.session_id, text: '周五晚上推荐本帮菜馆', now: NOW + 1 });
  svc.turnAssistant({ session_id: s.session_id, text: '考虑到你对花生严重过敏，建议避开花生油和沙茶酱。', now: NOW + 2 });
  const echoRec = db.prepare("SELECT * FROM records WHERE role = 'assistant' ORDER BY rowid DESC LIMIT 1").get() as any;
  assert.equal(experienceRecordPrivacy(db, echoRec), 'private');

  svc.turnUser({ session_id: s.session_id, text: '明天天气适合散步吗？', now: NOW + 3 });
  svc.turnAssistant({ session_id: s.session_id, text: '明天晴天，温度适中，很适合出门散步。', now: NOW + 4 });
  const normalRec = db.prepare("SELECT * FROM records WHERE role = 'assistant' ORDER BY rowid DESC LIMIT 1").get() as any;
  assert.equal(experienceRecordPrivacy(db, normalRec), 'open');

  const batch = prepareExperienceBatch(db, { config: { model_location: 'cloud' }, now: NOW + 5 })!;
  assert.ok(!batch.records.some((r) => r.record_id === echoRec.record_id), 'care echo withheld from cloud compile');
  assert.ok(batch.records.some((r) => r.record_id === normalRec.record_id), 'unrelated assistant reply still compiles');
  void careItem;
});

test('M1-A (T2): future valid_from_ts items stay out of frozenProfile and recall until their start time', () => {
  const { db } = freshStore();
  const realNow = nowTs();
  const future = item(db, '下周一起固定每周三上午远程办公', { importance: 4 });
  db.prepare('UPDATE items SET valid_from_ts = ? WHERE item_id = ?').run(realNow + 7 * 86400, future.item_id);
  assert.equal(profileEligible(db, future.item_id, realNow), false);
  assert.equal(profileEligible(db, future.item_id, realNow + 7 * 86400), true);
  assert.doesNotMatch(frozenProfile(db).profile, /远程办公/);
  assert.equal(recall(db, { query: '远程办公安排', trigger: 'user_message', now: realNow, hybrid: {} }).entries.length, 0);
  assert.equal(recall(db, { query: '远程办公安排', trigger: 'user_message', now: realNow }).entries.length, 0, 'bare recall matches hybrid valid_from_ts gate');

  db.prepare('UPDATE items SET valid_from_ts = ? WHERE item_id = ?').run(realNow - 1, future.item_id);
  assert.match(frozenProfile(db).profile, /远程办公/);
  assert.equal(recall(db, { query: '远程办公安排', trigger: 'user_message', now: realNow }).entries.length, 1, 'cached TextIndex invalidates cleanly when item becomes eligible');
});

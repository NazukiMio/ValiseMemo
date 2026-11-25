// RETIRE-1: the four v1 compile protections, ported onto the batch path (F1-F4). Each one is locked here with the
// v1 fixture it was born from. 0 model calls: the replies are scripted.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { clipAtClause, directiveKind } from '../../src/capture/directives.ts';
import { skipExperienceTurn } from '../../src/compile/experience.ts';
import { BatchDriver, compileRoute, COMPILE_STATE_FLAG } from '../../src/service/batch-compile.ts';
import { getFlag, type Db } from '../../src/store/db.ts';
import { getItem } from '../../src/store/items.ts';
import { addStaging, appendRecord } from '../../src/store/records.ts';
import { preTurn } from '../../src/service/turn.ts';
import { addFrom, batchCompile, freshStore } from '../helpers.ts';

const say = (db: Db, s: string, content: string, role: 'user' | 'assistant' = 'user') => appendRecord(db, { session_id: s, role, source: role, content });
const items = (db: Db) => db.prepare('SELECT item_id, kind, gist, detail, status, source_type, visibility FROM items ORDER BY rowid').all() as
  { item_id: string; kind: string; gist: string; detail: string | null; status: string; source_type: string; visibility: string }[];
const batchRow = (db: Db) => JSON.parse((db.prepare("SELECT after FROM audit_log WHERE action = 'experience_batch' ORDER BY rowid DESC").get() as { after: string }).after);

// ---- F1: kinship terms the user never said (v1 M-fix-11 item 2) ----

test('F1: a seniority the user never stated is neutralized, counted, and the fact is kept', () => {
  const { db, session } = freshStore();
  say(db, session, 'My sister Mira lives in Hobart, 在海洋研究所上班');
  const r = batchCompile(db, ({ records }) => ({ changes: [addFrom(records, 'm', '用户的姐姐 Mira 住在 Hobart，在海洋研究所上班', 'My sister Mira lives in Hobart')] }))!;
  assert.equal(getItem(db, r.created[0]!)!.gist, '用户的姐妹 Mira 住在 Hobart，在海洋研究所上班');
  assert.equal(r.faithful.neutralized, 1);
  assert.equal(batchRow(db).faithful.neutralized, 1);
});

test('F1: a seniority the user did state is kept, and only the user\'s words license it', () => {
  const { db, session } = freshStore();
  say(db, session, '我姐住在马德里');
  const kept = batchCompile(db, ({ records }) => ({ changes: [addFrom(records, 'k', '用户的姐姐住在马德里', '我姐住在马德里')] }))!;
  assert.equal(getItem(db, kept.created[0]!)!.gist, '用户的姐姐住在马德里');
  assert.equal(kept.faithful.neutralized, 0);
  // The assistant saying 姐姐 does not license it.
  const { db: db2, session: s2 } = freshStore();
  say(db2, s2, '你姐姐的同学 Lea 也在柏林吗？', 'assistant');
  say(db2, s2, 'Lea 是我的老同学，在柏林做设计');
  const r = batchCompile(db2, ({ records }) => ({ changes: [addFrom(records, 'l', '用户姐姐的同学 Lea 在柏林做设计', 'Lea 是我的老同学，在柏林做设计')] }))!;
  assert.equal(getItem(db2, r.created[0]!)!.gist, '用户姐妹的同学 Lea 在柏林做设计');
});

// ---- F2: the assistant's advice is not the user's memory (v1 M-fix-16 / M-fix-18) ----
// RETIRE-1: F2 is not applied on the batch path (it deleted real user facts in three of three replay cases). The
// user-fact side runs as normal tests; the advice side is a documented known gap (skipped, with the reason).
const KNOWN_GAP = 'known gap: F2 (assistant-advice clause filter) is not applied on the batch path; lab report RETIRE-1, "F2 accepted gap" (BETA-1 known limitations)';

const U6 = '我最近睡得不好，半夜醒了就睡不着；不吃药，每天睡前做十分钟4-7-8呼吸练习';
const A6 = '记得。你不吃药，睡前做十分钟 4-7-8 呼吸。如果半夜醒了，可以再做一轮。';
const GIST = '用户不吃药，睡前做十分钟4-7-8呼吸，半夜醒了可再做一轮';

test('F2: the run-6 advice clause is dropped from a user item', { skip: KNOWN_GAP }, () => {
  const { db, session } = freshStore();
  say(db, session, U6);
  say(db, session, A6, 'assistant');
  const r = batchCompile(db, ({ records }) => ({ changes: [addFrom(records, 's', GIST, '不吃药，每天睡前做十分钟4-7-8呼吸练习')] }))!;
  assert.equal(getItem(db, r.created[0]!)!.gist, '用户不吃药，睡前做十分钟4-7-8呼吸');
});

test('F2: an echoed user fact is kept whole, reason included', () => {
  const U1 = '早。对了，攀岩馆那个不对，我改成每周四晚上去了，周三要加班。';
  const A1 = '早。记下了：攀岩改到每周四晚上，周三加班。';
  const { db, session } = freshStore();
  say(db, session, U1);
  say(db, session, A1, 'assistant');
  const r = batchCompile(db, ({ records }) => ({ changes: [addFrom(records, 'c', '用户改到每周四晚上去攀岩馆，周三要加班', '我改成每周四晚上去了',
    { reason: '周三要加班。可以试试周末早上去，人更少' })] }))!;
  const item = getItem(db, r.created[0]!)!;
  assert.equal(item.gist, '用户改到每周四晚上去攀岩馆，周三要加班', 'the echo of the user is kept');
  assert.equal(item.detail, '周三要加班。可以试试周末早上去，人更少');
});

test('F2: a gist that is all advice is kept only as the assistant\'s tentative inference', { skip: KNOWN_GAP }, () => {
  const { db, session } = freshStore();
  say(db, session, '我最近总是半夜醒');
  say(db, session, '可以试试睡前泡脚和听白噪音。', 'assistant');
  const r = batchCompile(db, ({ records }) => ({ changes: [addFrom(records, 'a', '睡前泡脚和听白噪音', '我最近总是半夜醒')] }))!;
  const item = getItem(db, r.created[0]!)!;
  assert.deepEqual([item.status, item.source_type], ['tentative', 'assistant_inferred']);
});

// ---- F3: a staged directive is never lost to a model omission; the model can veto one (v1 M2-min-1b, F9a) ----

function stageTwo(db: Db, session: string) {
  preTurn(db, { session_id: session, text: '以后回答先给结论' });
  preTurn(db, { session_id: session, text: '别再叫我宝贝了' });
  preTurn(db, { session_id: session, text: '今天下雨了' });
  assert.equal((db.prepare('SELECT count(*) n FROM staging WHERE compiled = 0').get() as { n: number }).n, 2);
}

test('F3: the reply returns nothing, both staged directives still become items with the right kinds', () => {
  const { db, session } = freshStore();
  stageTwo(db, session);
  const r = batchCompile(db, () => ({ changes: [] }))!;
  assert.equal(r.faithful.directive_fallbacks, 2);
  const [d, b] = items(db);
  assert.deepEqual([d!.kind, d!.gist, d!.status, d!.source_type, d!.visibility], ['directive', '以后回答先给结论', 'confirmed', 'user_stated', 'open']);
  assert.deepEqual([b!.kind, b!.gist], ['boundary', '别再叫我宝贝了']);
  assert.equal((db.prepare('SELECT count(*) n FROM staging WHERE compiled = 0').get() as { n: number }).n, 0);
  assert.equal(getFlag(db, 'profile_dirty'), '1', 'the profile is rebuilt with them');
});

test('F3: a directive the reply cites gets no fallback; an existing directive is not duplicated', () => {
  const { db, session } = freshStore();
  stageTwo(db, session);
  const r = batchCompile(db, ({ records }) => ({ changes: [addFrom(records, 'c', '回答先给结论', '以后回答先给结论', { kind: 'directive' })] }))!;
  assert.equal(r.faithful.directive_fallbacks, 1, 'only the uncited boundary');
  assert.equal(items(db).length, 2);
  preTurn(db, { session_id: session, text: '以后回答先给结论' });
  const again = batchCompile(db, () => ({ changes: [] }))!;
  assert.equal(again.faithful.directive_fallbacks, 0, 'a current directive already says it');
  assert.equal(items(db).length, 2);
});

test('F3: a staged directive the reply marks transient is the veto: no item, staging done, an ids-only audit row', () => {
  const { db, session } = freshStore();
  stageTwo(db, session);
  const r = batchCompile(db, ({ records }) => {
    const rec = records.find((x) => x.text.includes('宝贝'))!;
    return { changes: [{ op: 'transient', id: 't', evidence: [{ record_id: rec.record_id, quote: rec.text }] }] };
  })!;
  assert.deepEqual([r.faithful.directive_fallbacks, r.faithful.directive_vetoes], [1, 1]);
  assert.deepEqual(items(db).map((i) => i.gist), ['以后回答先给结论']);
  const veto = db.prepare("SELECT target, after FROM audit_log WHERE action = 'directive_veto'").all() as { target: string; after: string | null }[];
  assert.equal(veto.length, 1);
  assert.match(veto[0]!.target, /^stg_|^st/);
  assert.equal(veto[0]!.after, null);
});

test('F3: a secret directive is stored private', () => {
  const { db, session } = freshStore();
  preTurn(db, { session_id: session, text: '以后别在群里提我换工作的事，这件事别告诉别人' });
  batchCompile(db, () => ({ changes: [] }));
  const [secret] = items(db);
  assert.deepEqual([secret!.kind, secret!.visibility], ['boundary', 'private']);
});

test('F3: a long directive: gist cut at a clause boundary within 120 chars, full text in detail (v1 test, ported)', () => {
  const { db, session } = freshStore();
  const rec = appendRecord(db, { session_id: session, role: 'user', source: 'user', content: 'x' });
  const long = `以后回答先给结论，${'然后再按重要程度列出理由和依据，'.repeat(8)}最后用一句话总结。`;
  assert.ok([...long].length > 120);
  addStaging(db, rec.record_id, long);
  batchCompile(db, () => ({ changes: [] }));
  const it = items(db).find((i) => i.gist.includes('先给结论'))!;
  assert.ok([...it.gist].length <= 120);
  assert.ok(long.startsWith(it.gist));
  assert.match(long.slice([...it.gist].length), /^[，。；！？、,.;!?：:]/, 'cut right before a clause mark');
  assert.equal(it.detail, long);
});

test('clipAtClause and directiveKind (v1 test, ported with the helpers)', () => {
  assert.equal(clipAtClause('短句'), '短句');
  assert.equal(clipAtClause('a'.repeat(130)), `${'a'.repeat(119)}…`);
  assert.equal(clipAtClause('Always reply briefly, ' + 'and keep it friendly '.repeat(6), 60), 'Always reply briefly');
  for (const t of ['别再叫我宝贝了', '不要用表情包', '以后别叫我老板', "Don't call me sir.", 'Stop calling me buddy.', 'From now on, never use emojis.']) {
    assert.equal(directiveKind(t), 'boundary', t);
  }
  for (const t of ['以后回答先给结论', '你以后叫我小林就行', '记住，我不吃香菜', 'Always reply in short paragraphs.', 'From now on, call me Mio.', 'I prefer bullet points over long prose.']) {
    assert.equal(directiveKind(t), 'directive', t);
  }
});

// ---- F4: a record the model always refuses is skipped; later turns still compile (v1 M-final-2 N7) ----

function driver(db: Db, reply: (user: string) => unknown) {
  const timers: (() => void)[] = [];
  let calls = 0;
  const fetchImpl = (async (_u: unknown, init?: RequestInit) => {
    calls++;
    const user = JSON.parse(String(init!.body)).messages[1].content as string;
    return new Response(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(reply(user)) } }] }), { status: 200 });
  }) as typeof fetch;
  const route = compileRoute({ base_url: 'https://compile.example.test/v1', model: 'm', api_key_env: 'K', retry_delay_seconds: 0.05 }, { K: 'k' })!;
  const d = new BatchDriver(db, { route, retrieveConfig: {}, minTurns: 1, fetchImpl, setTimer: (fn) => { timers.push(fn); return { cancel() {} }; } });
  const drain = async () => {
    await d.runNow(true);
    for (let i = 0; i < 20 && timers.length; i++) {
      timers.shift()!();
      await d.running;
    }
  };
  return { drain, calls: () => calls, state: () => JSON.parse(getFlag(db, COMPILE_STATE_FLAG)!) };
}

test('F4: a refused oldest turn is skipped after the last attempt (ids audited), then the later turns compile', async () => {
  const { db, session } = freshStore();
  say(db, session, '这句模型永远拒绝处理');
  say(db, session, '好的。', 'assistant');
  for (let i = 0; i < 3; i++) say(db, session, `以后每周${'一二三'[i]}去游泳`);
  const h = driver(db, (user) => user.includes('永远拒绝') ? { refusal: 'no' } : {
    changes: (JSON.parse(user).records as { record_id: string; text: string; source: string }[]).filter((r) => r.source === 'user')
      .map((r, k) => ({ op: 'add', id: `c${k}`, kind: 'plan', gist: r.text.replace(/^以后/, '').replace('。', ''), status: 'confirmed', evidence: [{ record_id: r.record_id, quote: r.text }] })),
  });
  await h.drain();
  assert.equal(h.calls(), 3, 'three attempts, then no re-arm on this trigger');
  assert.deepEqual([h.state().state, h.state().error, h.state().skipped], ['failed', 'ExperienceReplyError', 2]);
  const skip = JSON.parse((db.prepare("SELECT after FROM audit_log WHERE action = 'compile_skip_records'").get() as { after: string }).after);
  assert.equal(skip.record_ids.length, 2);
  assert.equal(JSON.stringify(skip).includes('拒绝'), false, 'ids only');
  await h.drain(); // the next trigger
  assert.deepEqual(items(db).map((i) => i.gist).sort(), ['每周一去游泳', '每周三去游泳', '每周二去游泳'].sort());
  assert.equal((db.prepare("SELECT count(*) n FROM records WHERE content LIKE '%永远拒绝%'").get() as { n: number }).n, 1, 'the raw record stays');
});

test('F4: a transport failure never skips a record', async () => {
  const { db, session } = freshStore();
  say(db, session, '以后每周四去游泳');
  const timers: (() => void)[] = [];
  const route = compileRoute({ base_url: 'https://compile.example.test/v1', model: 'm', api_key_env: 'K' }, { K: 'k' })!;
  const d = new BatchDriver(db, { route, retrieveConfig: {}, minTurns: 1, fetchImpl: (async () => new Response('down', { status: 503 })) as typeof fetch,
    setTimer: (fn) => { timers.push(fn); return { cancel() {} }; } });
  await d.runNow(true);
  while (timers.length) { timers.shift()!(); await d.running; }
  assert.equal(JSON.parse(getFlag(db, COMPILE_STATE_FLAG)!).state, 'failed');
  assert.equal(getFlag(db, 'compiled_through_rowid') ?? '0', '0');
  assert.equal((db.prepare("SELECT count(*) n FROM audit_log WHERE action = 'compile_skip_records'").get() as { n: number }).n, 0);
});

test('F4: skipExperienceTurn takes the first user record and its replies, nothing when nothing is pending', () => {
  const { db, session } = freshStore();
  assert.deepEqual(skipExperienceTurn(db), []);
  const a = say(db, session, '第一句');
  const b = say(db, session, '回复', 'assistant');
  say(db, session, '第二句');
  assert.deepEqual(skipExperienceTurn(db), [a.record_id, b.record_id]);
  assert.equal(getFlag(db, 'compiled_through_rowid'), String((db.prepare('SELECT rowid FROM records WHERE record_id = ?').get(b.record_id) as { rowid: number }).rowid));
});

// ---- F2-en (RETIRE-1 replay finding): the two user clauses F2 dropped on the persona replays ----
// Synthetic pairs for the user clauses dropped on eng-s04 and chr-s04. The user side must stay whole; the true
// assistant-echo side is the accepted F2 gap (skipped with the reason).

const gistOf = (db: Db) => (db.prepare('SELECT gist FROM items ORDER BY rowid DESC').get() as { gist: string }).gist;

test('F2-en: a user clause sharing only function words plus one word with an unrelated reply is kept', () => {
  const { db, session } = freshStore();
  say(db, session, 'How do I see why this query is slow?');
  say(db, session, 'Run EXPLAIN in front of the query to see the plan and the timings.', 'assistant');
  say(db, session, 'Every Friday at nine I file the sprint summary for my squad, and it always runs long.');
  say(db, session, 'Try three headings and keep each one short.', 'assistant');
  const r = batchCompile(db, ({ records }) => ({ changes: [addFrom(records, 's', 'Files the sprint summary every Friday at 9; it tends to run long.',
    'Every Friday at nine I file the sprint summary for my squad, and it always runs long.', { kind: 'event' })] }))!;
  assert.equal(gistOf(db), 'Files the sprint summary every Friday at 9; it tends to run long.');
  assert.equal(r.created.length, 1);
});

test('F2-en: a clause echoing the reply in the cited turn is dropped (the true-echo side of the pair)', { skip: KNOWN_GAP }, () => {
  const { db, session } = freshStore();
  say(db, session, 'Every Friday at nine I file the sprint summary for my squad, and it always runs long.');
  say(db, session, 'Keep each section to two bullets so readers can scan it quickly.', 'assistant');
  const r = batchCompile(db, ({ records }) => ({ changes: [addFrom(records, 's', 'Files the sprint summary every Friday at 9; keeps each section to two bullets so readers can scan it.',
    'Every Friday at nine I file the sprint summary for my squad', { kind: 'event' })] }))!;
  assert.equal(gistOf(db), 'Files the sprint summary every Friday at 9.');
});

test('F2-en: a user clause whose words appear in a reply of another turn is kept', () => {
  const { db, session } = freshStore();
  say(db, session, 'What should I cook for the kids party?');
  say(db, session, 'Classic carb-heavy dinner ideas for a party: lasagna, baked pasta, mac and cheese.', 'assistant');
  say(db, session, 'Lately I want lighter food at night, nothing heavy on carbs, mostly on slow evenings.');
  say(db, session, 'Sure, soups and salads work well.', 'assistant');
  const r = batchCompile(db, ({ records }) => ({ changes: [addFrom(records, 'p', 'Wants lighter, less carb-heavy dinner ideas, especially for slow evenings.',
    'Lately I want lighter food at night, nothing heavy on carbs, mostly on slow evenings.', { kind: 'preference' })] }))!;
  assert.equal(gistOf(db), 'Wants lighter, less carb-heavy dinner ideas, especially for slow evenings.');
  assert.equal(r.created.length, 1);
});

test('F2-en: the same clause is dropped when the reply in the cited turn suggested it', { skip: KNOWN_GAP }, () => {
  const { db, session } = freshStore();
  say(db, session, 'Lately I want lighter food at night, mostly on slow evenings.');
  say(db, session, 'Try carb-light dinner ideas like miso soup or a big salad.', 'assistant');
  const r = batchCompile(db, ({ records }) => ({ changes: [addFrom(records, 'p', 'Wants lighter food at night, tries miso soup dinner ideas.',
    'Lately I want lighter food at night, mostly on slow evenings.', { kind: 'preference' })] }))!;
  assert.equal(gistOf(db), 'Wants lighter food at night.');
});

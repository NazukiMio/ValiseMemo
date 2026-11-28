import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EXPERIENCE_PARTITION } from '../../src/capture/experience.ts';
import { cueEligibleItems } from '../../src/compile/cues.ts';
import { frozenProfile, isProfileResidentKind, profilePicks } from '../../src/compile/profile.ts';
import { BUILTIN_ROLE_IDS, EXTERNAL, mainPrincipal, WORKER } from '../../src/iam/builtin.ts';
import { canRead } from '../../src/iam/policy.ts';
import { recall } from '../../src/retrieve/recall.ts';
import { parseLocalDateToNoonTs } from '../../src/retrieve/time.ts';
import { MemoryService } from '../../src/service/api.ts';
import { createItem } from '../../src/store/items.ts';
import { upsertPerson } from '../../src/store/people.ts';
import { appendRecord } from '../../src/store/records.ts';
import { freshStore } from '../helpers.ts';

test('IAM built-in worker and external roles isolate private, sensitive, and person-card memories', async () => {
  const { db, session } = freshStore();
  const tz = 'Asia/Shanghai';
  const now = parseLocalDateToNoonTs('2026-11-28', tz)!;
  const r = appendRecord(db, { session_id: session, ts: now - 3600, role: 'user', source: 'user', content: '日常编码规范与敏感信息测试。' });

  const openFact = createItem(db, {
    partition: EXPERIENCE_PARTITION, kind: 'fact', gist: '常用 TypeScript 严格模式开发项目',
    importance: 3, status: 'confirmed', source_type: 'user_stated', valid_from_ts: now - 3600, evidence: [r.record_id],
  });
  const sensitiveOpen = createItem(db, {
    partition: EXPERIENCE_PARTITION, kind: 'fact', gist: '去年体检显示轻微偏头痛倾向', category: 'health',
    importance: 3, status: 'confirmed', source_type: 'user_stated', valid_from_ts: now - 3600, evidence: [r.record_id],
  });
  const privateBoundary = createItem(db, {
    partition: EXPERIENCE_PARTITION, kind: 'boundary', gist: '不要在我焦虑失眠的时候催促进度', category: 'health',
    importance: 3, status: 'confirmed', source_type: 'user_stated', visibility: 'private', valid_from_ts: now - 3600, evidence: [r.record_id],
  });
  const person = upsertPerson(db, { name: 'Lin', relation: 'colleague', session_id: session, now: now - 3600, tick: 1 });
  const personFact = createItem(db, {
    partition: 'relation', kind: 'fact', subject: `person:${person.person_id}`, gist: 'Lin 负责前端部署流水线',
    importance: 2, status: 'confirmed', source_type: 'user_stated', valid_from_ts: now - 3600, evidence: [r.record_id],
  });

  assert.equal(BUILTIN_ROLE_IDS.has('worker'), true);
  assert.equal(BUILTIN_ROLE_IDS.has('external'), true);
  assert.equal(canRead(WORKER, openFact, { surface: 'turn' }), true);
  assert.equal(canRead(WORKER, sensitiveOpen, { surface: 'turn' }), false);
  assert.equal(canRead(WORKER, privateBoundary, { surface: 'turn', topical: true }), false);
  assert.equal(canRead(WORKER, openFact, { surface: 'turn' }, ), true);
  assert.equal(canRead(EXTERNAL, personFact, { surface: 'turn' }), false);

  const svc = new MemoryService(db, {
    timezone: tz,
    privacy: { main_policy: 'care' },
    agents: {
      main: { model_location: 'cloud' },
      helper: { model_location: 'cloud', role: 'worker' },
      discord_group: { model_location: 'cloud', role: 'external' },
    },
  });

  // Main receives Care + open uncateg. profile items.
  const mainOpen = svc.sessionOpen({ agent: 'main', host_session_id: 'm1', now });
  assert.match(mainOpen.context, /TypeScript 严格模式/);
  assert.match(mainOpen.context, /不要在我焦虑失眠的时候催促进度/);

  // Worker / configured helper receives open uncateg. facts, NEVER Care or health/private items, even if session cached main.
  const workerOpen = svc.sessionOpen({ agent: 'helper', host_session_id: 'w1', now });
  assert.match(workerOpen.context, /TypeScript 严格模式/);
  assert.doesNotMatch(workerOpen.context, /偏头痛|焦虑失眠|Private care/);
  const workerTurn = await svc.turnUserAsync({ session_id: workerOpen.session_id, text: '我焦虑失眠和偏头痛怎么办，Lin 的流水线呢？', now });
  assert.doesNotMatch(workerTurn.context, /焦虑失眠|偏头痛/);
  assert.match(workerTurn.context, /前端部署流水线/);

  // External agent gets no Care, no person cards, no People index, no private/sensitive items.
  const extOpen = svc.sessionOpen({ agent: 'external', host_session_id: 'e1', now });
  assert.match(extOpen.context, /TypeScript 严格模式/);
  assert.doesNotMatch(extOpen.context, /焦虑失眠|偏头痛|People:|Private care/);
  const extTurn = await svc.turnUserAsync({ session_id: extOpen.session_id, text: 'Lin 负责前端部署流水线和偏头痛焦虑失眠吗？', now });
  assert.doesNotMatch(extTurn.context, /Lin 负责前端部署流水线|焦虑失眠|偏头痛/);
  const extGroupOpen = svc.sessionOpen({ agent: 'discord_group', host_session_id: 'e2', now });
  assert.doesNotMatch(extGroupOpen.context, /People:|焦虑失眠|偏头痛/);
});

test('profile de-eventing keeps routine events out of profilePicks and recalls them on demand', () => {
  const { db, session } = freshStore();
  const tz = 'Asia/Shanghai';
  const may08 = parseLocalDateToNoonTs('2026-05-08', tz)!;
  const r = appendRecord(db, { session_id: session, ts: may08, role: 'user', source: 'user', content: '记录偏好与日常事件。' });

  const standingPref = createItem(db, {
    partition: EXPERIENCE_PARTITION, kind: 'preference', gist: '写方案偏好先给出权衡矩阵',
    importance: 3, status: 'confirmed', source_type: 'user_stated', valid_from_ts: may08, evidence: [r.record_id],
  });
  const routineEvent = createItem(db, {
    partition: EXPERIENCE_PARTITION, kind: 'event', gist: '五月参加了一次周末读书分享会',
    importance: 3, status: 'confirmed', source_type: 'user_stated', valid_from_ts: may08, evidence: [r.record_id],
  });
  const milestoneEvent = createItem(db, {
    partition: EXPERIENCE_PARTITION, kind: 'event', gist: '2026年拿到架构师认证',
    importance: 4, status: 'confirmed', source_type: 'user_stated', valid_from_ts: may08, evidence: [r.record_id],
  });

  assert.equal(isProfileResidentKind(routineEvent), false);
  assert.equal(isProfileResidentKind(milestoneEvent), true);

  const pickIds = profilePicks(db, may08 + 60).map((i) => i.item_id);
  assert.ok(pickIds.includes(standingPref.item_id));
  assert.ok(pickIds.includes(milestoneEvent.item_id));
  assert.ok(!pickIds.includes(routineEvent.item_id));

  const prof = frozenProfile(db, 800, undefined, { config: { timezone: tz } });
  assert.doesNotMatch(prof.profile, /周末读书分享会/);
  assert.match(prof.profile, /架构师认证/);

  // Routine event is still recalled on demand when queried.
  const rec = recall(db, {
    query: '我之前参加过什么读书分享会？',
    trigger: 'user_message',
    now: may08 + 120,
    exclude: prof.profileItemIds,
    hybrid: {},
    principal: mainPrincipal('care'),
  });
  assert.ok(rec.entries.some((e) => e.item.item_id === routineEvent.item_id));
});

test('1-hop personal-lexicon mesh links related open items and never leaks private neighbors', () => {
  const { db, session } = freshStore();
  const now = parseLocalDateToNoonTs('2026-06-01', 'Asia/Shanghai')!;
  const r = appendRecord(db, { session_id: session, ts: now, role: 'user', source: 'user', content: '整理天文社团与科研器材记录。' });

  const seedOpen = createItem(db, {
    partition: EXPERIENCE_PARTITION, kind: 'fact', gist: '周末常在紫金山天文台观测深空星云',
    aliases: ['观星社团'], importance: 3, status: 'confirmed', source_type: 'user_stated', valid_from_ts: now, evidence: [r.record_id],
  });
  const neighborOpen = createItem(db, {
    partition: EXPERIENCE_PARTITION, kind: 'preference', gist: '购买赤道仪时优先看二手市场配重套装',
    aliases: ['观星社团', '星云器材'], importance: 2, status: 'confirmed', source_type: 'user_stated', valid_from_ts: now, evidence: [r.record_id],
  });
  // Two extra unrelated items so pool >= 4 and distinctive df <= maxDf holds cleanly.
  createItem(db, {
    partition: EXPERIENCE_PARTITION, kind: 'fact', gist: '工作电脑默认使用浅色主题字体十六号',
    importance: 2, status: 'confirmed', source_type: 'user_stated', valid_from_ts: now, evidence: [r.record_id],
  });
  createItem(db, {
    partition: EXPERIENCE_PARTITION, kind: 'fact', gist: '每天午饭后散步二十分钟帮助消化',
    importance: 2, status: 'confirmed', source_type: 'user_stated', valid_from_ts: now, evidence: [r.record_id],
  });
  const privateNeighbor = createItem(db, {
    partition: EXPERIENCE_PARTITION, kind: 'fact', gist: '买摄影配件花光了积蓄正在偷偷节食',
    aliases: ['观星社团'], category: 'money', visibility: 'private', importance: 3, status: 'confirmed', source_type: 'user_stated', valid_from_ts: now, evidence: [r.record_id],
  });

  const observed: { stage: string; channel?: string; item_id: string }[] = [];
  const res = recall(db, {
    query: '最近在紫金山天文台观测星云顺不顺利？',
    trigger: 'user_message',
    now: now + 60,
    hybrid: {},
    principal: mainPrincipal('care'),
    observe: (o) => { if (o.stage === 'candidate') observed.push(o); },
  });

  const ids = res.entries.map((e) => e.item.item_id);
  assert.ok(ids.includes(seedOpen.item_id));
  assert.ok(ids.includes(neighborOpen.item_id), '1-hop mesh brings connected open equipment preference');
  assert.ok(!ids.includes(privateNeighbor.item_id), '1-hop mesh must never expand private items');
  assert.ok(observed.some((o) => o.channel === 'mesh' && o.item_id === neighborOpen.item_id));
});

test('main (care) recalls 1-on-1 private alias even when open item shares term, while blocking external/third-party frame', () => {
  const { db, session } = freshStore();
  const now = parseLocalDateToNoonTs('2026-06-05', 'Asia/Shanghai')!;
  const r = appendRecord(db, { session_id: session, ts: now, role: 'user', source: 'user', content: '记录贷款与工作项目。' });

  createItem(db, {
    partition: EXPERIENCE_PARTITION, kind: 'fact', gist: '目前正在评估社区贷款系统改造报价',
    importance: 2, status: 'confirmed', source_type: 'user_stated', valid_from_ts: now, evidence: [r.record_id],
  });
  const privDebt = createItem(db, {
    partition: EXPERIENCE_PARTITION, kind: 'fact', gist: '个人还有十二万消费分期要在年底前结清',
    aliases: ['贷款压力'], category: 'money', visibility: 'private', importance: 3, status: 'confirmed', source_type: 'user_stated', valid_from_ts: now, evidence: [r.record_id],
  });

  const personal = recall(db, {
    query: '我自己的贷款压力最近怎么样？',
    trigger: 'user_message',
    now: now + 60,
    hybrid: {},
    principal: mainPrincipal('care'),
  });
  assert.ok(personal.entries.some((e) => e.item.item_id === privDebt.item_id));

  const external = recall(db, {
    query: '帮同事写一份关于贷款压力的通用邮件模板',
    trigger: 'user_message',
    now: now + 120,
    hybrid: {},
    principal: mainPrincipal('care'),
  });
  assert.ok(!external.entries.some((e) => e.item.item_id === privDebt.item_id));
});

test('cueEligibleItems opt-in includePrivate allows private on non-strict cloud route, never strict or sealed', () => {
  const { db, session } = freshStore();
  const now = parseLocalDateToNoonTs('2026-06-08', 'Asia/Shanghai')!;
  const r = appendRecord(db, { session_id: session, ts: now, role: 'user', source: 'user', content: '私密与公开事项。' });
  const openItem = createItem(db, {
    partition: EXPERIENCE_PARTITION, kind: 'fact', gist: '喜欢喝乌龙茶',
    importance: 2, status: 'confirmed', source_type: 'user_stated', valid_from_ts: now, evidence: [r.record_id],
  });
  const privItem = createItem(db, {
    partition: EXPERIENCE_PARTITION, kind: 'fact', gist: '最近因肩周炎在做物理治疗',
    category: 'health', visibility: 'private', importance: 3, status: 'confirmed', source_type: 'user_stated', valid_from_ts: now, evidence: [r.record_id],
  });
  const sealedItem = createItem(db, {
    partition: EXPERIENCE_PARTITION, kind: 'fact', gist: '绝不要再提某次失败面试',
    visibility: 'sealed', importance: 3, status: 'confirmed', source_type: 'user_stated', valid_from_ts: now, evidence: [r.record_id],
  });

  const defaultCloud = cueEligibleItems(db, { location: 'cloud' }, now + 60).map((i) => i.item_id);
  assert.deepEqual(defaultCloud, [openItem.item_id]);

  const optInCloud = cueEligibleItems(db, { location: 'cloud', includePrivate: true }, now + 60).map((i) => i.item_id);
  assert.ok(optInCloud.includes(openItem.item_id));
  assert.ok(optInCloud.includes(privItem.item_id));
  assert.ok(!optInCloud.includes(sealedItem.item_id));

  const strictCloud = cueEligibleItems(db, { location: 'cloud', strict: true, includePrivate: true }, now + 60).map((i) => i.item_id);
  assert.deepEqual(strictCloud, [openItem.item_id]);
});

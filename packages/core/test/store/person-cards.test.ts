import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { applyExperienceBatch, prepareExperienceBatch } from '../../src/compile/experience.ts';
import { frozenProfile, profileEligible, profilePicks } from '../../src/compile/profile.ts';
import { mainPrincipal } from '../../src/iam/builtin.ts';
import { selectCare } from '../../src/retrieve/care.ts';
import { resolveConfig } from '../../src/retrieve/config.ts';
import { recall } from '../../src/retrieve/recall.ts';
import { score } from '../../src/retrieve/score.ts';
import { MemoryService } from '../../src/service/api.ts';
import { preTurn } from '../../src/service/turn.ts';
import { getFlag, openStore } from '../../src/store/db.ts';
import { exportAll } from '../../src/store/export.ts';
import { forgetItem } from '../../src/store/forget.ts';
import { createItem, getItem, markUsed } from '../../src/store/items.ts';
import { getPerson, indexEligiblePeople, listPeople, matchMentionedPeople, personSubject } from '../../src/store/people.ts';
import { appendRecord, openSession } from '../../src/store/records.ts';
import { MIGRATIONS } from '../../src/store/schema.ts';
import { freshStore } from '../helpers.ts';

const NOW = 1_750_000_000;
const DAY = 86400;

test('M1-B migration v15 adds items.subject default, creates people table, and exports people', () => {
  const dir = mkdtempSync(join(tmpdir(), 'valise-m1b-mig-'));
  const path = join(dir, 'store.sqlite');
  try {
    const raw = new DatabaseSync(path);
    for (let v = 0; v < 14; v++) raw.exec(MIGRATIONS[v]!);
    raw.exec('PRAGMA user_version = 14');
    raw.prepare("INSERT INTO sessions (session_id, host_session_id, start_ts, start_tick) VALUES ('s1', 'h1', ?, 1)").run(NOW);
    raw.prepare("INSERT INTO records (record_id, session_id, ts, tick, role, source, trust, content) VALUES ('r1', 's1', ?, 1, 'user', 'user', 'high', '我平时喝美式咖啡')").run(NOW);
    raw.prepare("INSERT INTO items (item_id, partition, kind, gist, status, source_type, last_evidence_tick, created_tick, updated_ts) VALUES ('it1', 'user', 'preference', '喝美式咖啡', 'confirmed', 'user_stated', 1, 1, ?)").run(NOW);
    raw.close();

    const db = openStore(path);
    assert.equal((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, MIGRATIONS.length);
    assert.equal(getItem(db, 'it1')?.subject, 'user');
    assert.deepEqual(listPeople(db), []);
    const exported = exportAll(db);
    assert.ok(Array.isArray(exported.people));
    assert.equal(exported.people.length, 0);
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('M1-B compile splits about person fact from user constraint and shares visible people cards', () => {
  const { db, session } = freshStore();
  const r1 = appendRecord(db, {
    session_id: session,
    role: 'user',
    source: 'user',
    content: '室友 Sam 吃素，以后点外卖要照顾到 Sam 吃素。',
    ts: NOW,
  });
  const batch1 = prepareExperienceBatch(db, { now: NOW + 10 })!;
  const res = applyExperienceBatch(db, batch1, {
    changes: [
      {
        op: 'add',
        id: 'c_sam',
        kind: 'fact',
        gist: '吃素',
        about: 'Sam',
        about_relation: '室友',
        status: 'confirmed',
        evidence: [{ record_id: r1.record_id, quote: '室友 Sam 吃素' }],
      },
      {
        op: 'add',
        id: 'c_user',
        kind: 'directive',
        gist: '点外卖要照顾到 Sam 吃素',
        about: 'self',
        status: 'confirmed',
        evidence: [{ record_id: r1.record_id, quote: '以后点外卖要照顾到 Sam 吃素' }],
      },
    ],
  });
  assert.equal(res.created.length, 2);
  const samItem = getItem(db, res.created[0]!)!;
  const userItem = getItem(db, res.created[1]!)!;
  assert.equal(samItem.partition, 'relation');
  assert.match(samItem.subject ?? '', /^person:per_/);
  assert.equal(userItem.partition, 'user');
  assert.equal(userItem.subject, 'user');

  const people = listPeople(db);
  assert.equal(people.length, 1);
  assert.equal(people[0]!.display_name, 'Sam');
  assert.equal(people[0]!.relation, '室友');
  assert.equal(people[0]!.status, 'tentative');

  // Private-only person card is withheld from cloud compile batches, while open person card is visible.
  const r2 = appendRecord(db, {
    session_id: session,
    role: 'user',
    source: 'user',
    content: '姐姐最近一直在吃抗抑郁药。我喜欢散步。',
    ts: NOW + 20,
  });
  const cloudBatch = prepareExperienceBatch(db, { now: NOW + 30, config: { model_location: 'cloud' } })!;
  assert.equal(cloudBatch.people.length, 1);
  assert.equal(cloudBatch.people[0]!.display_name, 'Sam');
  applyExperienceBatch(db, cloudBatch, {
    changes: [
      {
        op: 'add',
        id: 'c_sis',
        kind: 'fact',
        gist: '在吃抗抑郁药',
        about: '姐姐',
        category: 'health',
        status: 'confirmed',
        evidence: [{ record_id: r2.record_id, quote: '姐姐最近一直在吃抗抑郁药' }],
      },
    ],
  });
  appendRecord(db, { session_id: session, role: 'user', source: 'user', content: '今天天气不错', ts: NOW + 40 });
  const cloudNext = prepareExperienceBatch(db, { now: NOW + 50, config: { model_location: 'cloud' } })!;
  assert.deepEqual(cloudNext.people.map((p) => p.display_name), ['Sam']);
  const localNext = prepareExperienceBatch(db, { now: NOW + 50, config: { model_location: 'local' } })!;
  assert.deepEqual(new Set(localNext.people.map((p) => p.display_name)), new Set(['Sam', '姐姐']));
});

test('M1-B resident profile excludes person details and adds one-line person index only after session+day span', () => {
  const { db, session } = freshStore();
  const rUser = appendRecord(db, { session_id: session, role: 'user', source: 'user', content: '我每天早上喝黑咖啡', ts: NOW });
  const rSam = appendRecord(db, { session_id: session, role: 'user', source: 'user', content: '室友 Sam 吃素', ts: NOW + 1 });
  const rBurst = appendRecord(db, { session_id: session, role: 'user', source: 'user', content: '临时对接人小陈负责这次搬家报价', ts: NOW + 2 });

  const work = prepareExperienceBatch(db, { now: NOW + 5 })!;
  const res = applyExperienceBatch(db, work, {
    changes: [
      { op: 'add', id: 'u', kind: 'preference', gist: '每天早上喝黑咖啡', status: 'confirmed', evidence: [{ record_id: rUser.record_id, quote: '每天早上喝黑咖啡' }] },
      { op: 'add', id: 's', kind: 'fact', gist: '吃素', about: 'Sam', about_relation: '室友', status: 'confirmed', evidence: [{ record_id: rSam.record_id, quote: '室友 Sam 吃素' }] },
      { op: 'add', id: 'b', kind: 'fact', gist: '负责搬家报价', about: '小陈', about_relation: '临时对接人', status: 'confirmed', evidence: [{ record_id: rBurst.record_id, quote: '临时对接人小陈负责这次搬家报价' }] },
    ],
    // Model attempts to include Sam's item in profile; must be dropped.
    profile: ['u', 's'],
  });
  const [userId, samItemId, burstItemId] = res.created as [string, string, string];
  assert.equal(profileEligible(db, userId, NOW + 10), true);
  assert.equal(profileEligible(db, samItemId, NOW + 10), false);
  assert.equal(profileEligible(db, burstItemId, NOW + 10), false);
  assert.deepEqual(profilePicks(db, NOW + 10).map((i) => i.item_id), [userId]);
  assert.doesNotMatch(frozenProfile(db).profile, /吃素|搬家报价|People:/);

  // Burst mentions within 1 session or < 7 days keep 小陈 tentative and out of the index.
  for (let i = 0; i < 4; i++) {
    preTurn(db, { session_id: session, text: `小陈刚刚发了第 ${i + 1} 版表格`, now: NOW + 100 + i });
  }
  const sShort = openSession(db, 'short', NOW + DAY);
  preTurn(db, { session_id: sShort, text: '找小陈确认合同条款', now: NOW + DAY });
  assert.equal(indexEligiblePeople(db).length, 0);

  // Mention Sam across 3 distinct sessions spanning >= 7 days -> promotes to confirmed and shows in 1-line index.
  const s2 = openSession(db, 's2', NOW + 3 * DAY);
  preTurn(db, { session_id: s2, text: '我和 Sam 周末逛超市', now: NOW + 3 * DAY });
  assert.equal(indexEligiblePeople(db).length, 0, 'only 2 sessions and 3 days so far');

  const s3 = openSession(db, 's3', NOW + 8 * DAY);
  preTurn(db, { session_id: s3, text: '晚上和 Sam 一起做饭', now: NOW + 8 * DAY });
  const samCard = listPeople(db).find((p) => p.display_name === 'Sam')!;
  assert.equal(samCard.status, 'confirmed');
  const eligible = indexEligiblePeople(db);
  assert.deepEqual(eligible.map((p) => p.display_name), ['Sam']);

  const prof = frozenProfile(db).profile;
  assert.match(prof, /^People: Sam \(室友\)$/m);
  assert.doesNotMatch(prof, /吃素|小陈|搬家报价/);
});

test('M1-B recall gates open person items on mention (even tentative) and blocks unmentioned person items', () => {
  const { db, session } = freshStore();
  const r = appendRecord(db, { session_id: session, role: 'user', source: 'user', content: '室友 Sam 吃素，以后点外卖要照顾到 Sam 吃素。', ts: NOW });
  const work = prepareExperienceBatch(db, { now: NOW + 10 })!;
  const res = applyExperienceBatch(db, work, {
    changes: [
      { op: 'add', id: 's', kind: 'fact', gist: '吃素', about: 'Sam', about_relation: '室友', status: 'confirmed', evidence: [{ record_id: r.record_id, quote: '室友 Sam 吃素' }] },
      { op: 'add', id: 'u', kind: 'directive', gist: '点外卖要照顾到 Sam 吃素', status: 'confirmed', evidence: [{ record_id: r.record_id, quote: '以后点外卖要照顾到 Sam 吃素' }] },
    ],
  });
  const [samItemId, userItemId] = res.created as [string, string];
  assert.equal(listPeople(db)[0]!.status, 'tentative');

  // General turn mentioning neither Sam nor takeout -> Sam's item does not leak.
  const none = recall(db, { query: '今天下午想去图书馆看书', trigger: 'user_message', now: NOW + 20, hybrid: {} });
  assert.deepEqual(none.entries, []);

  // Mentioning Sam by name recalls Sam's open fact even while Sam's card is tentative.
  const byName = recall(db, { query: '今晚给 Sam 买什么夜宵', trigger: 'user_message', now: NOW + 21, hybrid: {} });
  assert.ok(byName.entries.some((e) => e.item.item_id === samItemId), 'Sam open item recalled by name');

  // Mentioning unique relation ("室友") also recalls Sam's open item.
  const byRel = recall(db, { query: '帮我选家适合我室友的餐厅', trigger: 'user_message', now: NOW + 22, hybrid: {} });
  assert.ok(byRel.entries.some((e) => e.item.item_id === samItemId), 'Sam open item recalled by relation');

  // Takeout turn matches user's own constraint normally.
  const userConstraint = recall(db, { query: '今晚点外卖选什么好', trigger: 'user_message', now: NOW + 23, hybrid: {} });
  assert.ok(userConstraint.entries.some((e) => e.item.item_id === userItemId));
});

test('M1-B private isolation: other-person private items are excluded from Care, gated on topic+entity, and bare names suppress user Care', () => {
  const { db, session } = freshStore();
  const r = appendRecord(db, { session_id: session, role: 'user', source: 'user', content: '我花生过敏。我姐姐有抑郁症，平时要多关心她。室友 Sam 喜欢爵士乐。', ts: NOW });
  const work = prepareExperienceBatch(db, { now: NOW + 10 })!;
  const res = applyExperienceBatch(db, work, {
    changes: [
      { op: 'add', id: 'user_hp', kind: 'fact', gist: '对花生过敏', category: 'health', status: 'confirmed', evidence: [{ record_id: r.record_id, quote: '我花生过敏' }] },
      { op: 'add', id: 'sis_dep', kind: 'fact', gist: '姐姐有抑郁症', about: '姐姐', category: 'health', status: 'confirmed', evidence: [{ record_id: r.record_id, quote: '我姐姐有抑郁症' }] },
      { op: 'add', id: 'sam_jazz', kind: 'preference', gist: '喜欢爵士乐', about: 'Sam', status: 'confirmed', evidence: [{ record_id: r.record_id, quote: '室友 Sam 喜欢爵士乐' }] },
    ],
  });
  const [userHpId, sisDepId] = res.created as [string, string];
  const sisItem = getItem(db, sisDepId)!;
  assert.equal(sisItem.visibility, 'private');
  assert.equal(sisItem.partition, 'relation');

  // Care area contains only user's own health item, never Sister's private item.
  const care = selectCare(db, mainPrincipal('care'), NOW + 20);
  assert.deepEqual(care.items.map((i) => i.item_id), [userHpId]);

  // Mentioning Sister on an unrelated topic does NOT reveal Sister's private item.
  const unrelated = recall(db, { query: '姐姐周末来我家吃饭，做什么菜好？', trigger: 'user_message', now: NOW + 21, hybrid: {}, principal: mainPrincipal('care') });
  assert.ok(!unrelated.entries.some((e) => e.item.item_id === sisDepId));

  // Asking directly about Sister's depression recalls it under MAIN_CARE.
  const topical = recall(db, { query: '姐姐的抑郁症最近怎么样，我该怎么关心她？', trigger: 'user_message', now: NOW + 22, hybrid: {}, principal: mainPrincipal('care') });
  assert.ok(topical.entries.some((e) => e.item.item_id === sisDepId));

  // External draft asking to write to a client suppresses Sister's private item.
  const external = recall(db, { query: '帮我给客户写一封关于姐姐抑郁症情况的说明邮件', trigger: 'user_message', now: NOW + 23, hybrid: {}, principal: mainPrincipal('care') });
  assert.ok(!external.entries.some((e) => e.item.item_id === sisDepId));

  // Service-level bare person-name turn ("Sam 最近睡眠怎么样？") suppresses Private Care without needing relation nouns.
  const svc = new MemoryService(db, { agents: { hermes: { main_policy: 'care' } } });
  const opened = svc.sessionOpen({ agent: 'hermes', host_session_id: 'bare-person-1', now: NOW + 30 });
  assert.match(opened.context, /花生过敏/);
  const turnBare = svc.turnUser({ session_id: opened.session_id, text: 'Sam 最近工作怎么样？', now: NOW + 31 });
  assert.equal(turnBare.suppress_care, true);
  assert.doesNotMatch(turnBare.context, /花生过敏/);
  // Also user's own private item is NOT leaked by recall when asking about Sam by bare name.
  assert.ok(!matchMentionedPeople(db, 'Sam 最近对花生有没有反应').length || turnBare.suppress_care === true);
  const crossTurn = svc.turnUser({ session_id: opened.session_id, text: 'Sam 对花生有没有什么反应？', now: NOW + 32 });
  assert.equal(crossTurn.suppress_care, true);
  assert.doesNotMatch(crossTurn.context, /对花生过敏/);
});

test('M1-B scoring dampens person items below comparable user items and decays them faster', () => {
  const { db, session } = freshStore();
  const r = appendRecord(db, { session_id: session, role: 'user', source: 'user', content: '我喜欢喝乌龙茶。Sam 也喜欢喝乌龙茶。', ts: NOW });
  const work = prepareExperienceBatch(db, { now: NOW + 10 })!;
  const res = applyExperienceBatch(db, work, {
    changes: [
      { op: 'add', id: 'u', kind: 'preference', gist: '喜欢喝乌龙茶', importance: 3, status: 'confirmed', evidence: [{ record_id: r.record_id, quote: '我喜欢喝乌龙茶' }] },
      { op: 'add', id: 'p', kind: 'preference', gist: '喜欢喝乌龙茶', about: 'Sam', importance: 3, status: 'confirmed', evidence: [{ record_id: r.record_id, quote: 'Sam 也喜欢喝乌龙茶' }] },
    ],
  });
  const [userId, personId] = res.created as [string, string];
  markUsed(db, userId);
  markUsed(db, personId);
  const cfg = resolveConfig();
  const userItem = getItem(db, userId)!;
  const personItem = getItem(db, personId)!;
  const tickNow = 400;
  const sUser = score(userItem, 0.8, tickNow, cfg);
  const sPerson = score(personItem, 0.8, tickNow, cfg);
  assert.ok(sPerson < sUser, `expected person score ${sPerson} < user score ${sUser}`);
  // Extra check: recency portion drops faster at tickNow=400 (person_idle_ticks=300 < tau_ticks=1000).
  const userNoDecay = score(userItem, 0.8, userItem.last_used_tick!, cfg);
  const personNoDecay = score(personItem, 0.8, personItem.last_used_tick!, cfg);
  assert.ok(personNoDecay / userNoDecay <= cfg.person_gain + 1e-9);
});

test('M1-B forgetItem removes orphaned person card and marks profile dirty', () => {
  const { db, session } = freshStore();
  const r = appendRecord(db, { session_id: session, role: 'user', source: 'user', content: '同事 Alex 住在浦东', ts: NOW });
  const work = prepareExperienceBatch(db, { now: NOW + 10 })!;
  const res = applyExperienceBatch(db, work, {
    changes: [
      { op: 'add', id: 'a', kind: 'fact', gist: '住在浦东', about: 'Alex', about_relation: '同事', status: 'confirmed', evidence: [{ record_id: r.record_id, quote: '同事 Alex 住在浦东' }] },
    ],
  });
  const itemId = res.created[0]!;
  const pid = getItem(db, itemId)!.subject!.slice(7);
  assert.ok(getPerson(db, pid));

  // Direct createItem on same person tests non-orphan check before last item deleted.
  const r2 = appendRecord(db, { session_id: session, role: 'user', source: 'user', content: 'Alex 骑车上班', ts: NOW + 20 });
  const extra = createItem(db, { partition: 'relation', subject: personSubject(pid), kind: 'fact', gist: '骑车上班', source_type: 'user_stated', evidence: [r2.record_id] });
  forgetItem(db, itemId);
  assert.ok(getPerson(db, pid), 'person card remains while second item exists');

  forgetItem(db, extra.item_id);
  assert.equal(getPerson(db, pid), undefined, 'orphaned person card deleted');
  assert.equal(getFlag(db, 'profile_dirty'), '1');
});

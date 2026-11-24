import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createItem, endSession, executeForget, getItem, preTurn, prefixRule, recall, saveSnapshot,
  sessionInjections, sessionStart, setStatus, startSession, supersede, updateItem,
  type CreateItemInput, type Db, type ItemRow, type ModelClient, type SessionStartResult,
} from '../../src/index.ts';
import { freshStore } from '../helpers.ts';

const START = Date.UTC(2026, 10, 10, 17) / 1000;
const DAY = 86400;
const NOW = START + 3 * DAY;
const HISTORY_QUESTION = '我之前每周哪天晚上去 Blue Heron 攀岩馆？';
const FROZEN_HISTORY_QUESTION = '在改到现在的日子之前，我每周哪天晚上去 Blue Heron 攀岩馆？';
const COMPARE_QUESTION = '我之前和现在分别是每周哪天去 Blue Heron 攀岩馆的？';
const ORIGINAL = '每周一晚上去 Blue Heron 攀岩馆';
const PREVIOUS = '每周三晚上去 Blue Heron 攀岩馆';
const CURRENT = '每周六晚上去 Blue Heron 攀岩馆';
const SHELF = '大厅的储物架编号是松果 B';

function fact(gist: string, extra: Partial<CreateItemInput> = {}): CreateItemInput {
  return { partition: 'user', kind: 'fact', source_type: 'user_stated', gist, ...extra };
}

function stamp(db: Db, session: SessionStartResult, text: string, now = NOW, options: Partial<Parameters<typeof preTurn>[1]> = {}) {
  return preTurn(db, {
    session_id: session.session_id,
    profileItemIds: session.profileItemIds,
    snapshot_id: session.snapshot_id,
    handles: session.handles,
    text,
    now,
    ...options,
  });
}

function buildHistory(db: Db) {
  const first = sessionStart(db, { hostSessionId: 'start', now: START });
  const firstRecord = stamp(db, first, '我每周一晚上去 Blue Heron 攀岩馆。', START).record;
  const original = createItem(db, fact(ORIGINAL, { evidence: [firstRecord.record_id] }));

  const second = sessionStart(db, { hostSessionId: 'update-one', now: START + DAY });
  const priorRecord = stamp(db, second, '改成每周三去 Blue Heron 攀岩馆。大厅的储物架编号是松果 B。', START + DAY).record;
  const previous = supersede(db, original.item_id, fact(PREVIOUS, { evidence: [priorRecord.record_id] }), 'compiler', START + DAY);
  const sibling = createItem(db, fact(SHELF, { evidence: [priorRecord.record_id] }));

  const third = sessionStart(db, { hostSessionId: 'update-two', now: START + 2 * DAY });
  const currentRecord = stamp(db, third, '这次再改为每周六晚上去 Blue Heron 攀岩馆。', START + 2 * DAY).record;
  const current = supersede(db, previous.item_id, fact(CURRENT, { evidence: [currentRecord.record_id] }), 'compiler', START + 2 * DAY);
  return { original, previous, current, sibling };
}

async function compileHistory(db: Db) {
  const compiler: ModelClient = {
    async complete({ task, user }) {
      if (task === 'extract') {
        const record = [...user.matchAll(/^\[(r\d+)\] user\/user: (.*)$/gm)].at(-1);
        assert.ok(record);
        const candidates = [ORIGINAL, PREVIOUS, CURRENT, SHELF]
          .filter((gist) => record[2]!.includes(gist))
          .map((gist) => ({ partition: 'user', kind: 'fact', gist, importance: 2, evidence: [record[1]], source: 'user_stated' }));
        return { candidates };
      }
      if (task === 'merge') {
        const [candidate = '', existing = ''] = user.split('Existing memories');
        const gist = [PREVIOUS, CURRENT].find((line) => candidate.includes(line));
        const target = /\[(m\d+)\][^\n]*Blue Heron/u.exec(existing)?.[1];
        return gist && target ? { relation: 'time_update', target, gist } : { relation: 'unrelated', target: null };
      }
      if (task === 'profile') {
        return { profile: [...user.matchAll(/^\[[a-z]+, \d\] (.*)$/gm)].map((line) => line[1]).join('\n') };
      }
      throw new Error(task);
    },
  };
  const sessions = [
    { text: `我${ORIGINAL}。`, superseded: 0 },
    { text: `改成${PREVIOUS}。${SHELF}。`, superseded: 1 },
    { text: `这次再改为${CURRENT}。`, superseded: 1 },
  ];
  for (const [index, { text, superseded }] of sessions.entries()) {
    const now = START + index * DAY;
    const session = await startSession(db, { now, hostSessionId: `compiled-${index}` });
    stamp(db, session, text, now);
    const result = await endSession(db, { now: now + 1 }, { compiler });
    assert.equal(result?.superseded, superseded);
  }
  const fromGist = (gist: string) => {
    const item = db.prepare('SELECT * FROM items WHERE gist = ?').get(gist) as ItemRow | undefined;
    assert.ok(item);
    return item;
  };
  return { original: fromGist(ORIGINAL), previous: fromGist(PREVIOUS), current: fromGist(CURRENT), sibling: fromGist(SHELF) };
}

function loggedIds(db: Db, injection: string): string[] {
  const log = db.prepare('SELECT item_ids FROM injections WHERE injection_id = ?').get(injection) as { item_ids: string };
  return (JSON.parse(log.item_ids) as { item_id: string }[]).map((item) => item.item_id);
}

test('a real previous-value question follows one compiled version link from a profile-excluded current fact', async () => {
  const { db } = freshStore();
  const { original, previous, current, sibling } = await compileHistory(db);
  assert.equal(previous.supersedes_id, original.item_id);
  assert.equal(current.supersedes_id, previous.item_id);
  const profileSession = await startSession(db, { hostSessionId: 'current-profile', now: NOW });
  assert.ok(profileSession.profileItemIds.includes(current.item_id));
  assert.ok(!profileSession.profileItemIds.includes(previous.item_id));
  assert.ok(profileSession.profile.includes(CURRENT));
  assert.ok(!profileSession.profile.includes(PREVIOUS));
  const config = { sibling_open_roots: true };

  const present = stamp(db, profileSession, '我现在每周哪天晚上去 Blue Heron 攀岩馆来着？', NOW, { config });
  assert.deepEqual(loggedIds(db, present.injection_id), []);
  assert.ok(!present.rendered.includes(PREVIOUS));

  const siblingEligible = profileSession.profileItemIds.filter((id) => id !== sibling.item_id);
  for (const query of [
    FROZEN_HISTORY_QUESTION, HISTORY_QUESTION, '改前每周哪天晚上去 Blue Heron 攀岩馆？',
    'Can you tell me what day I went to Blue Heron before the change?',
  ]) {
    const historical = stamp(db, profileSession, query, NOW, { config, profileItemIds: siblingEligible });
    assert.deepEqual(loggedIds(db, historical.injection_id), [previous.item_id], query);
    assert.match(historical.rendered, /\[fact, superseded until [^\]]+\]/);
    assert.ok(historical.rendered.includes(PREVIOUS));
    for (const omitted of [original, current, sibling]) assert.ok(!historical.rendered.includes(omitted.gist));
    assert.equal(historical.handles.resolve(historical.handles.handleOf(previous.item_id)!), previous.item_id);
  }
  assert.equal(getItem(db, previous.item_id)?.use_count, 0);
  assert.equal(getItem(db, previous.item_id)?.last_used_tick, null);

  saveSnapshot(db, '', [], 0);
  const separate = sessionStart(db, { hostSessionId: 'both-recalled', now: NOW });
  const comparative = stamp(db, separate, COMPARE_QUESTION);
  assert.deepEqual(new Set(loggedIds(db, comparative.injection_id)), new Set([previous.item_id, current.item_id]));
  assert.ok(comparative.rendered.includes(CURRENT));
  assert.ok(comparative.rendered.includes(PREVIOUS));
  assert.equal(getItem(db, previous.item_id)?.use_count, 0);
  const currentOnly = stamp(db, separate, '我现在每周哪天晚上去 Blue Heron 攀岩馆来着？');
  assert.deepEqual(loggedIds(db, currentOnly.injection_id), [current.item_id]);
});

test('history does not treat irrelevant, vague, narrative, negated, hypothetical, present-only or older questions as a request for the previous value', () => {
  const { db } = freshStore();
  const { previous, current } = buildHistory(db);
  saveSnapshot(db, CURRENT, [current.item_id], 50);
  const session = sessionStart(db, { now: NOW });
  for (const query of [
    '我以前每周哪天去海狸书店做志愿者？',
    '我以前在 Blue Heron 攀岩馆的教练叫什么？',
    '我去 Blue Heron 攀岩馆之前几点吃饭？',
    '改之前是每周几来着？',
    '以前我每周都去 Blue Heron 攀岩馆。',
    '我以前去 Blue Heron 攀岩馆，今天要带什么样的护腕？',
    '我以前常去 Blue Heron 攀岩馆现在是每周几？',
    'What is my current day at Blue Heron that I previously mentioned?',
    '今天 Blue Heron 攀岩馆几点开门，我以前也去过。',
    '我不问以前去 Blue Heron 攀岩馆是周几。',
    '我问的是 Blue Heron 攀岩馆现在是周几，而不是之前。',
    '假设我没改过，那我以前每周哪天去 Blue Heron 攀岩馆？',
    '如果 Blue Heron 攀岩馆之前改过，我以前每周哪天去？',
    '我以前每周三去 Blue Heron 攀岩馆你觉得怎么样？',
    '2024 年我以前每周哪天去 Blue Heron 攀岩馆？',
    '我上上次改期之前每周哪天去 Blue Heron 攀岩馆？',
    '我前两次的 Blue Heron 攀岩馆日程分别是周几？',
    '我以前每周哪天去 Blue Heron 攀岩馆？上次改动前又是周几？',
  ]) {
    const output = stamp(db, session, query);
    assert.ok(!loggedIds(db, output.injection_id).includes(previous.item_id), query);
  }
  const host = stamp(db, session, `Reminder: ${FROZEN_HISTORY_QUESTION}`, NOW, { hostRules: [prefixRule('notice', 'Reminder:')] });
  assert.equal(host.source, 'host');
  assert.ok(!loggedIds(db, host.injection_id).includes(previous.item_id));
});

test('more than one eligible current fact blocks history even when only one has a version link', () => {
  const { db } = freshStore();
  const { previous } = buildHistory(db);
  createItem(db, fact('User 每周五晚上去 Harbor Finch 攀岩馆'), 'user');
  const session = sessionStart(db, { now: NOW });
  const result = stamp(db, session, '我以前每周哪天攀岩？');
  assert.ok(!loggedIds(db, result.injection_id).includes(previous.item_id));
  const named = stamp(db, session, HISTORY_QUESTION);
  assert.ok(loggedIds(db, named.injection_id).includes(previous.item_id));
});

const JUNIPER_WEEKDAY = '我以前每周哪天去 Juniper 攀岩馆？';
const JUNIPER_CURRENT = '每周六去 Juniper 攀岩馆';
const JUNIPER_PREVIOUS = '每周三去 Juniper 攀岩馆';

test('a named venue alone cannot turn a membership-card color into a former weekday', () => {
  const { db } = freshStore();
  const previous = createItem(db, fact('Juniper 攀岩馆会员卡颜色是墨绿'), 'user');
  supersede(db, previous.item_id, fact('Juniper 攀岩馆会员卡颜色是橘黄'), 'user', START);
  const session = sessionStart(db, { now: NOW });
  for (const query of [JUNIPER_WEEKDAY, 'Juniper 攀岩馆以前是什么？']) {
    const output = stamp(db, session, query);
    assert.deepEqual(loggedIds(db, output.injection_id), [], query);
  }
  const named = stamp(db, session, 'Juniper 攀岩馆会员卡颜色以前是什么？');
  assert.deepEqual(loggedIds(db, named.injection_id), [previous.item_id]);
});

test('a time or weekday question picks the matching schedule among facts about the same venue', () => {
  const { db } = freshStore();
  const weekday = createItem(db, fact(JUNIPER_PREVIOUS), 'user');
  supersede(db, weekday.item_id, fact(JUNIPER_CURRENT), 'user', START);
  const clock = createItem(db, fact('每周晚上八点去 Juniper 攀岩馆'), 'user');
  supersede(db, clock.item_id, fact('每周晚上七点去 Juniper 攀岩馆'), 'user', START);
  const card = createItem(db, fact('Juniper 攀岩馆会员卡颜色是墨绿'), 'user');
  supersede(db, card.item_id, fact('Juniper 攀岩馆会员卡颜色周二改为橘黄，每周可用三次'), 'user', START);
  const session = sessionStart(db, { now: NOW });
  for (const text of [
    JUNIPER_WEEKDAY,
    '改期之前，我每周哪天去 Juniper 攀岩馆？',
    '我每周哪天去 Juniper 攀岩馆，改期之前？',
    '我以前每周哪天去 Juniper 攀岩馆，麻烦帮我回忆一下。',
    'Can you tell me what day I went to Juniper before the change?',
    '我以前每周三去 Juniper 攀岩馆吗？',
  ]) {
    const output = stamp(db, session, text);
    assert.deepEqual(loggedIds(db, output.injection_id), [weekday.item_id], text);
  }
  for (const text of ['我以前每周几点去 Juniper 攀岩馆？', 'What time did I go to Juniper before the change?']) {
    const output = stamp(db, session, text);
    assert.deepEqual(loggedIds(db, output.injection_id), [clock.item_id], text);
  }
});

test('an attendance question omits the venue closure schedule even when it is the only versioned fact', () => {
  const cases = [
    ['Juniper 攀岩馆每周三休馆', 'Juniper 攀岩馆每周五休馆', JUNIPER_WEEKDAY],
    ['Juniper 攀岩馆每周三休馆不能去', 'Juniper 攀岩馆每周五休馆不能去', JUNIPER_WEEKDAY],
    ['Juniper Climbing Gym closes every Wednesday', 'Juniper Climbing Gym closes every Friday',
      'Can you tell me what day I went to Juniper before the change?'],
  ] as const;
  for (const [former, latest, query] of cases) {
    const { db } = freshStore();
    const closure = createItem(db, fact(former), 'user');
    supersede(db, closure.item_id, fact(latest), 'user', START);
    const closedOnly = sessionStart(db, { now: NOW });
    assert.deepEqual(loggedIds(db, stamp(db, closedOnly, query).injection_id), [], latest);

    const attendance = createItem(db, fact(JUNIPER_PREVIOUS), 'user');
    supersede(db, attendance.item_id, fact(JUNIPER_CURRENT), 'user', START);
    const both = sessionStart(db, { now: NOW });
    assert.deepEqual(loggedIds(db, stamp(db, both, query).injection_id), [attendance.item_id], latest);
  }
});

test('the frozen attendance question excludes post-verbal inability claims and preserves a separate attendance clause', () => {
  for (const [former, latest] of [
    ['Blue Heron 攀岩馆每周三闭馆去不了', 'Blue Heron 攀岩馆每周五闭馆去不了'],
    ['Blue Heron 攀岩馆每周三去不成', 'Blue Heron 攀岩馆每周五去不成'],
  ] as const) {
    const { db } = freshStore();
    const closure = createItem(db, fact(former), 'user');
    supersede(db, closure.item_id, fact(latest), 'user', START);
    const closureOnly = sessionStart(db, { now: NOW });
    const rejected = stamp(db, closureOnly, FROZEN_HISTORY_QUESTION);
    assert.deepEqual(loggedIds(db, rejected.injection_id), [], former);

    const oldSchedule = createItem(db, fact(`${PREVIOUS}，周五闭馆去不了`), 'user');
    supersede(db, oldSchedule.item_id, fact(`${CURRENT}，周五闭馆去不成`), 'user', START);
    const mixed = sessionStart(db, { now: NOW });
    const recalled = stamp(db, mixed, FROZEN_HISTORY_QUESTION);
    assert.deepEqual(loggedIds(db, recalled.injection_id), [oldSchedule.item_id], latest);
    assert.match(recalled.rendered, /superseded until/u);
    assert.ok(recalled.rendered.includes(PREVIOUS));
  }
});

test('an inability predecessor fails the frozen attendance question even when its rationale is in a separate clause', () => {
  const { db } = freshStore();
  const original = createItem(db, fact(ORIGINAL), 'user');
  const unavailable = supersede(db, original.item_id, fact('我每周三去不了 Blue Heron 攀岩馆，因为当天闭馆'), 'user', START);
  supersede(db, unavailable.item_id, fact(CURRENT), 'user', START + DAY);
  const session = sessionStart(db, { now: NOW });
  assert.deepEqual(loggedIds(db, stamp(db, session, FROZEN_HISTORY_QUESTION).injection_id), []);
});

test('a subjectless question with an attendance action stays distinct from a venue hours question', () => {
  const { db } = freshStore();
  const closure = createItem(db, fact('Blue Heron 攀岩馆每周三闭馆'), 'user');
  supersede(db, closure.item_id, fact('Blue Heron 攀岩馆每周五闭馆'), 'user', START);
  const session = sessionStart(db, { now: NOW });
  const attendance = '以前每周哪天晚上去 Blue Heron 攀岩馆？';
  assert.deepEqual(loggedIds(db, stamp(db, session, attendance).injection_id), []);
  const hours = 'Blue Heron 攀岩馆以前每周哪天闭馆？';
  assert.deepEqual(loggedIds(db, stamp(db, session, hours).injection_id), [closure.item_id]);

  const oldSchedule = createItem(db, fact(PREVIOUS), 'user');
  supersede(db, oldSchedule.item_id, fact(CURRENT), 'user', START);
  const mixed = sessionStart(db, { now: NOW });
  assert.deepEqual(loggedIds(db, stamp(db, mixed, attendance).injection_id), [oldSchedule.item_id]);
});

test('trailing qualifiers and a separate withdrawal cancel a historical injection', () => {
  const { db } = freshStore();
  const previous = createItem(db, fact(JUNIPER_PREVIOUS), 'user');
  supersede(db, previous.item_id, fact(JUNIPER_CURRENT), 'user', START);
  const session = sessionStart(db, { now: NOW });
  for (const text of [
    '我以前每周哪天去 Juniper 攀岩馆，问的是前年。',
    '我以前每周哪天去 Juniper 攀岩馆，我说的是更早那一版。',
    '我以前每周哪天去 Juniper 攀岩馆，问的是 2024.03.04。',
    '我以前每周哪天去 Juniper 攀岩馆，算了不用回答。',
    '我以前每周哪天去 Juniper 攀岩馆，假设只有这一家馆。',
    '我以前每周哪天去 Juniper 攀岩馆，问的是前两次的安排。',
    '我以前每周哪天去 Juniper 攀岩馆，并非问以前。',
    `${JUNIPER_WEEKDAY} 算了，不用回答。`,
    `${JUNIPER_WEEKDAY} 我不问之前的了。`,
    `${JUNIPER_WEEKDAY} 我问的是前年。`,
    `${JUNIPER_WEEKDAY} 我说的是更早那一版。`,
    'Which day did I go to Juniper before the change? Never mind.',
  ]) {
    const output = stamp(db, session, text);
    assert.deepEqual(loggedIds(db, output.injection_id), [], text);
  }
});

test('a wrong-attribute or never-effective predecessor cannot fall back to an older value', () => {
  for (const middle of [
    fact(JUNIPER_PREVIOUS, { valid_from_ts: NOW + DAY }),
    fact('每周晚上八点去 Juniper 攀岩馆'),
    fact('Juniper 攀岩馆每周三休馆'),
  ]) {
    const { db } = freshStore();
    const original = createItem(db, fact('每周一去 Juniper 攀岩馆'), 'user');
    const previous = supersede(db, original.item_id, middle, 'user', START);
    supersede(db, previous.item_id, fact(JUNIPER_CURRENT), 'user', START + DAY);
    const session = sessionStart(db, { now: NOW });
    const output = stamp(db, session, JUNIPER_WEEKDAY);
    assert.deepEqual(loggedIds(db, output.injection_id), [], middle.gist);
  }
});

test('a legacy predecessor with no recorded start can still be recalled', () => {
  const { db } = freshStore();
  const previous = createItem(db, fact(JUNIPER_PREVIOUS), 'user');
  supersede(db, previous.item_id, fact(JUNIPER_CURRENT), 'user', START);
  assert.equal(getItem(db, previous.item_id)?.valid_from_ts, null);
  const session = sessionStart(db, { now: NOW });
  assert.deepEqual(loggedIds(db, stamp(db, session, JUNIPER_WEEKDAY).injection_id), [previous.item_id]);
});

test('history checks both scopes and shares the ordinary retrieval budget', () => {
  const { db } = freshStore();
  const old = createItem(db, fact(PREVIOUS, { scope: 'project:old' }), 'user');
  const current = supersede(db, old.item_id, fact(CURRENT, { scope: 'project:current' }), 'user', START);
  const ask = (scopes: string[], budget = 1500) => recall(db, {
    query: HISTORY_QUESTION, trigger: 'user_message', now: NOW, scopes, exclude: [current.item_id],
    config: { retrieval_budget_tokens: budget },
  });
  for (const scopes of [[], ['project:old'], ['project:current']]) assert.deepEqual(ask(scopes).entries, []);
  const scopes = ['project:old', 'project:current'];
  const result = ask(scopes);
  assert.deepEqual(result.entries.map((e) => e.item.item_id), [old.item_id]);
  assert.ok(result.tokens > 1);
  const tooSmall = ask(scopes, result.tokens - 1);
  assert.deepEqual(tooSmall.entries, []);
  assert.equal(tooSmall.tokens, 0);
  assert.deepEqual(tooSmall.droppedForBudget, [old.item_id]);
});

const gates = {
  private: (db: Db, item: ReturnType<typeof createItem>) => updateItem(db, item.item_id, item.version, { visibility: 'private' }, 'user'),
  sealed: (db: Db, item: ReturnType<typeof createItem>) => updateItem(db, item.item_id, item.version, { visibility: 'sealed' }, 'user'),
  suppressed: (db: Db, item: ReturnType<typeof createItem>) => updateItem(db, item.item_id, item.version, { suppressed: 1 }, 'user'),
  queued: (db: Db, item: ReturnType<typeof createItem>) => db.prepare('INSERT INTO rewrite_queue VALUES (?, ?, ?)').run(item.item_id, 'forget', NOW),
  archived: (db: Db, item: ReturnType<typeof createItem>) => setStatus(db, item.item_id, 'archived', 'user'),
};

for (const side of ['current', 'previous'] as const) {
  for (const [label, gate] of Object.entries(gates)) {
    test(`${label} ${side} fact cannot unlock history or skip to an older version`, () => {
      const { db } = freshStore();
      const items = buildHistory(db);
      gate(db, getItem(db, items[side].item_id)!);
      const session = sessionStart(db, { now: NOW });
      const output = stamp(db, session, HISTORY_QUESTION);
      for (const old of [items.original, items.previous]) {
        assert.ok(!loggedIds(db, output.injection_id).includes(old.item_id));
        assert.ok(!output.rendered.includes(old.gist));
      }
    });
  }
}

test('forget removes a historical injection and leaves no path from current to the older surviving value', () => {
  const { db } = freshStore();
  const { original, previous, current } = buildHistory(db);
  const first = sessionStart(db, { now: NOW });
  const historical = stamp(db, first, HISTORY_QUESTION);
  const handle = historical.handles.handleOf(previous.item_id)!;
  assert.deepEqual(loggedIds(db, historical.injection_id), [previous.item_id]);
  const result = executeForget(db, { type: 'item', itemId: historical.handles.resolve(handle)! });
  assert.ok(result.itemsDeleted >= 1);
  assert.equal(getItem(db, previous.item_id), undefined);
  assert.equal(getItem(db, current.item_id)?.supersedes_id, null);
  assert.ok(getItem(db, original.item_id));
  assert.ok(!sessionInjections(db, first.session_id).some((i) => i.injection_id === historical.injection_id));
  const later = sessionStart(db, { now: NOW + DAY });
  const next = stamp(db, later, HISTORY_QUESTION, NOW + DAY);
  assert.ok(!next.rendered.includes(PREVIOUS));
  assert.ok(!next.rendered.includes(ORIGINAL));
});

for (const [stored, asked] of [['睡不好', '睡得不好'], ['睡得不好', '睡不好']] as const) {
  test(`private sleep recall connects ${stored} with ${asked} through candidate search and rendering`, () => {
    const { db } = freshStore();
    const sleep = createItem(db, fact(`这几晚${stored}，天没亮就惊醒`, { visibility: 'private' }), 'user');
    const rawFtsMatch = createItem(db, fact(`有一段以“我这次${asked}”开头的短剧台词`), 'user');
    const session = sessionStart(db, { now: NOW });
    assert.ok(!session.profile.includes(sleep.gist));
    assert.deepEqual(JSON.parse(getItem(db, sleep.item_id)!.aliases), []);
    const config = { candidate_limit: 1 };
    const userQuery = `我这次${asked}，想问你早先发生了什么？`;
    // Leave the matching open line in the FTS pool to use the one ordinary search slot.
    const input = { profileItemIds: [], config };
    const output = stamp(db, session, userQuery, NOW, input);
    assert.ok(loggedIds(db, output.injection_id).includes(rawFtsMatch.item_id));
    assert.ok(loggedIds(db, output.injection_id).includes(sleep.item_id));
    assert.match(output.rendered, /<memory-private>[\s\S]*天没亮就惊醒[\s\S]*<\/memory-private>/u);
    assert.equal(getItem(db, sleep.item_id)?.aliases, '[]');
    const host = stamp(db, session, `Notice: ${userQuery}`, NOW, { ...input, hostRules: [prefixRule('notice', 'Notice:')] });
    assert.ok(!host.rendered.includes('<memory-private>'));
  });
}

test('private sleep equivalence leaves unrelated queries, public collisions, sealed rows, and aliases under the existing gates', () => {
  const { db } = freshStore();
  const city = createItem(db, fact('Tova 住在砾石港，周末去画室', { aliases: ['Tova', '砾石港'] }), 'user');
  const sleep = createItem(db, fact('最近睡得不好，半夜听见响声就醒来', { visibility: 'private', aliases: ['Tova', '砾石港'] }), 'user');
  createItem(db, fact('我订了蓝瓷花瓶当礼物', { visibility: 'private', aliases: ['Tova', '砾石港', '睡得不好'] }), 'user');
  createItem(db, fact('失业压力让我睡得不好', { visibility: 'sealed' }), 'user');
  const open = createItem(db, fact('露营的同伴睡得不好'), 'user');
  updateItem(db, open.item_id, open.version, { suppressed: 1 }, 'user');
  const session = sessionStart(db, { now: NOW });
  assert.ok(session.profileItemIds.includes(city.item_id));
  for (const query of ['小书桌要买防水桌垫，选浅蓝还是透明？', '砾石港在哪？', 'Tova？']) {
    assert.doesNotMatch(stamp(db, session, query).rendered, /<memory-private>/, query);
  }

  const output = stamp(db, session, '我这次睡不好，想问问怎么回事？');
  assert.deepEqual(loggedIds(db, output.injection_id), [sleep.item_id]);
  assert.match(output.rendered, /<memory-private>[\s\S]*半夜听见响声就醒来/u);
});

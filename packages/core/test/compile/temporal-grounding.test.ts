import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EXPERIENCE_PARTITION } from '../../src/capture/experience.ts';
import {
  applyExperienceBatch, frozenExperienceProfile, prepareExperienceBatch, type ExperienceBatchReply,
} from '../../src/compile/experience.ts';
import { formatProfileLine, frozenProfile, renderDeterministicProfile } from '../../src/compile/profile.ts';
import { formatDateWithWeekday, formatIsoDate, parseLocalDateToNoonTs } from '../../src/retrieve/time.ts';
import { MemoryService } from '../../src/service/api.ts';
import { saveSnapshot } from '../../src/store/injections.ts';
import { clipGist, createItem, gistFits, gistUnits } from '../../src/store/items.ts';
import { appendRecord } from '../../src/store/records.ts';
import { fallbackRows, freshStore } from '../helpers.ts';

test('time helpers format ISO/weekday dates and parse strict calendar dates to local noon across timezones', () => {
  for (const tz of ['Asia/Shanghai', 'Europe/Madrid', 'America/New_York']) {
    for (const ymd of ['2023-05-07', '2024-02-29', '2023-11-05', '2023-03-12']) {
      const ts = parseLocalDateToNoonTs(ymd, tz);
      assert.ok(ts !== null, `${ymd} in ${tz}`);
      assert.equal(formatIsoDate(ts!, tz), ymd, `${ymd} round-trip in ${tz}`);
      assert.match(formatDateWithWeekday(ts!, tz), new RegExp(`^${ymd} (?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)$`));
    }
  }
  assert.equal(parseLocalDateToNoonTs('2023-02-29', 'UTC'), null);
  assert.equal(parseLocalDateToNoonTs('2023-02-30', 'Asia/Shanghai'), null);
  assert.equal(parseLocalDateToNoonTs('2023-04-31', 'UTC'), null);
  assert.equal(parseLocalDateToNoonTs('1899-12-31', 'UTC'), null);
  assert.equal(parseLocalDateToNoonTs('yesterday', 'UTC'), null);
});

test('profile lines attach [YYYY-MM-DD] only to dated items without duplicating explicit dates', () => {
  const { db, session } = freshStore();
  const r = appendRecord(db, {
    session_id: session,
    ts: parseLocalDateToNoonTs('2023-05-08', 'Asia/Shanghai')!,
    role: 'user',
    source: 'user',
    content: '上周五去协和医院复查了膝盖，另外以后回答请保持简短，别加香菜。',
  });
  const ts = parseLocalDateToNoonTs('2023-05-05', 'Asia/Shanghai')!;
  const eventItem = createItem(db, {
    partition: EXPERIENCE_PARTITION,
    kind: 'event',
    gist: '去协和医院复查了膝盖',
    importance: 3,
    status: 'confirmed',
    source_type: 'user_stated',
    valid_from_ts: ts,
    evidence: [r.record_id],
  });
  const datedAlready = createItem(db, {
    partition: EXPERIENCE_PARTITION,
    kind: 'plan',
    gist: '计划 2023-05-05 回访物理治疗师',
    importance: 3,
    status: 'confirmed',
    source_type: 'user_stated',
    valid_from_ts: ts,
    evidence: [r.record_id],
  });
  const directiveItem = createItem(db, {
    partition: EXPERIENCE_PARTITION,
    kind: 'directive',
    gist: '回答问题请先给一句话结论',
    importance: 3,
    status: 'confirmed',
    source_type: 'user_stated',
    valid_from_ts: ts,
    evidence: [r.record_id],
  });
  const boundaryItem = createItem(db, {
    partition: EXPERIENCE_PARTITION,
    kind: 'boundary',
    gist: '点餐和做菜不能加香菜',
    importance: 3,
    status: 'confirmed',
    source_type: 'user_stated',
    valid_from_ts: ts,
    evidence: [r.record_id],
  });

  assert.equal(formatProfileLine(eventItem, 'Asia/Shanghai'), '- 去协和医院复查了膝盖 [2023-05-05]');
  assert.equal(formatProfileLine(datedAlready, 'Asia/Shanghai'), '- 计划 2023-05-05 回访物理治疗师');
  assert.equal(formatProfileLine(directiveItem, 'Asia/Shanghai'), '- 回答问题请先给一句话结论');
  assert.equal(formatProfileLine(boundaryItem, 'Asia/Shanghai'), '- 点餐和做菜不能加香菜');

  const rendered = renderDeterministicProfile(
    [boundaryItem, directiveItem, eventItem, datedAlready],
    500,
    'Asia/Shanghai',
  ).lines.join('\n');
  assert.equal(
    rendered,
    [
      'Constraints:',
      '- 点餐和做菜不能加香菜',
      '- 回答问题请先给一句话结论',
      'Profile:',
      '- 去协和医院复查了膝盖 [2023-05-05]',
      '- 计划 2023-05-05 回访物理治疗师',
    ].join('\n'),
  );
});

test('frozenProfile auto-upgrades legacy dateless deterministic snapshots while preserving custom snapshot text', () => {
  const { db, session } = freshStore();
  const ts = parseLocalDateToNoonTs('2023-05-07', 'Asia/Shanghai')!;
  const rec = appendRecord(db, {
    session_id: session,
    ts,
    role: 'user',
    source: 'user',
    content: '周日去参加了社区读书会。',
  });
  const ev = createItem(db, {
    partition: EXPERIENCE_PARTITION,
    kind: 'event',
    gist: '参加了社区读书会',
    importance: 3,
    status: 'confirmed',
    source_type: 'user_stated',
    valid_from_ts: ts,
    evidence: [rec.record_id],
  });

  saveSnapshot(db, '- 参加了社区读书会', [ev.item_id], 20);
  const upgraded = frozenProfile(db, 500, undefined, { config: { timezone: 'Asia/Shanghai' } });
  assert.equal(upgraded.profile, '- 参加了社区读书会 [2023-05-07]');

  saveSnapshot(db, '用户周末喜欢逛旧书店。', [ev.item_id], 12);
  const custom = frozenProfile(db, 500, undefined, { config: { timezone: 'Asia/Shanghai' } });
  assert.equal(custom.profile, '用户周末喜欢逛旧书店。');
});

test('experience compile batch supplies record dates, resolves past valid_from, ignores bad dates, and clamps future dates', () => {
  const { db, session } = freshStore();
  const tz = 'Asia/Shanghai';
  const may08 = parseLocalDateToNoonTs('2023-05-08', tz)!;
  const recYesterday = appendRecord(db, {
    session_id: session,
    ts: may08,
    role: 'user',
    source: 'user',
    content: '我昨天去协和医院复查了膝盖。',
  });
  const recFuture = appendRecord(db, {
    session_id: session,
    ts: may08 + 30,
    role: 'user',
    source: 'user',
    content: '以后每周三都要去协和医院做康复训练。',
  });
  const recBadDate = appendRecord(db, {
    session_id: session,
    ts: may08 + 60,
    role: 'user',
    source: 'user',
    content: '平时上班习惯只喝无糖黑咖啡。',
  });
  const seedRec = appendRecord(db, {
    session_id: session,
    ts: parseLocalDateToNoonTs('2023-05-01', tz)!,
    role: 'user',
    source: 'user',
    content: '五月起把夜跑习惯改在周三。',
  });
  createItem(db, {
    partition: EXPERIENCE_PARTITION,
    kind: 'fact',
    gist: '周三夜跑',
    importance: 2,
    status: 'confirmed',
    source_type: 'user_stated',
    valid_from_ts: seedRec.ts,
    evidence: [seedRec.record_id],
  });

  const prepared = prepareExperienceBatch(db, { now: may08 + 120, config: { timezone: tz } })!;
  const payload = JSON.parse(prepared.request.user) as {
    records: { record_id: string; date: string }[];
    items: { gist: string; valid_from_date?: string }[];
  };
  assert.equal(payload.records.find((r) => r.record_id === recYesterday.record_id)?.date, '2023-05-08 Mon');
  assert.equal(payload.items.find((i) => i.gist === '周三夜跑')?.valid_from_date, '2023-05-01');

  const reply = {
    changes: [
      {
        op: 'add',
        id: 'c_past',
        kind: 'event',
        gist: '2023-05-07 去协和医院复查了膝盖',
        status: 'confirmed',
        importance: 3,
        valid_from: '2023-05-07',
        evidence: [{ record_id: recYesterday.record_id, quote: '昨天去协和医院复查了膝盖' }],
      },
      {
        op: 'add',
        id: 'c_future',
        kind: 'plan',
        gist: '每周三去协和医院做康复训练（2023-05-19 启动）',
        status: 'confirmed',
        importance: 3,
        valid_from: '2023-05-19',
        evidence: [{ record_id: recFuture.record_id, quote: '每周三都要去协和医院做康复训练' }],
      },
      {
        op: 'add',
        id: 'c_bad_date',
        kind: 'preference',
        gist: '平时上班习惯只喝无糖黑咖啡',
        status: 'confirmed',
        importance: 3,
        valid_from: '2023-02-30',
        evidence: [{ record_id: recBadDate.record_id, quote: '平时上班习惯只喝无糖黑咖啡' }],
      },
    ],
    profile: ['c_past', 'c_future', 'c_bad_date'],
  } as unknown as ExperienceBatchReply;

  const result = applyExperienceBatch(db, JSON.parse(JSON.stringify(prepared)), reply);
  assert.equal(result.created.length, 3);
  assert.deepEqual(fallbackRows(db), []);

  const pastRow = db.prepare('SELECT valid_from_ts FROM items WHERE item_id = ?').get(result.created[0]!) as { valid_from_ts: number };
  assert.equal(formatIsoDate(pastRow.valid_from_ts, tz), '2023-05-07');

  const futureRow = db.prepare('SELECT valid_from_ts FROM items WHERE item_id = ?').get(result.created[1]!) as { valid_from_ts: number };
  assert.equal(futureRow.valid_from_ts, recFuture.ts);

  const badRow = db.prepare('SELECT valid_from_ts FROM items WHERE item_id = ?').get(result.created[2]!) as { valid_from_ts: number };
  assert.equal(badRow.valid_from_ts, recBadDate.ts);

  const snap = frozenExperienceProfile(db, { timezone: tz });
  assert.match(snap.profile, /- 2023-05-07 去协和医院复查了膝盖\n/);
  assert.match(snap.profile, /- 每周三去协和医院做康复训练（2023-05-19 启动） \[2023-05-08\]\n/);
  assert.match(snap.profile, /- 平时上班习惯只喝无糖黑咖啡 \[2023-05-08\]/);

  // Service session open uses configured timezone when formatting deterministic/upgraded profiles.
  const svc = new MemoryService(db, { timezone: tz });
  const opened = svc.sessionOpen({ agent: 'main', host_session_id: 'tg-1', now: may08 + 180 });
  assert.match(opened.context, /2023-05-08/);
});

test('script-aware gist limits allow 120 CJK / 240 Latin chars and stop silent English drops', () => {
  assert.equal(gistUnits('字'.repeat(120)), 120);
  assert.equal(gistFits('字'.repeat(120)), true);
  assert.equal(gistFits('字'.repeat(121)), false);

  assert.equal(gistUnits('a'.repeat(240)), 120);
  assert.equal(gistFits('a'.repeat(175)), true);
  assert.equal(gistFits('a'.repeat(240)), true);
  assert.equal(gistFits('a'.repeat(241)), false);

  assert.equal(gistFits('中'.repeat(60) + 'a'.repeat(120)), true);
  assert.equal(gistFits('中'.repeat(61) + 'a'.repeat(120)), false);
  assert.equal(clipGist('a'.repeat(250)), 'a'.repeat(240));
  assert.equal(clipGist('字'.repeat(130)), '字'.repeat(120));

  const { db, session } = freshStore();
  const tz = 'UTC';
  const ts = parseLocalDateToNoonTs('2023-06-10', tz)!;
  const longEnglish = 'Joined the weekly LGBTQ community mentorship and youth support group on 2023-06-09 to help transgender students prepare college essays and scholarship applications.';
  const overLimit = `${'b'.repeat(241)}`;
  const r1 = appendRecord(db, { session_id: session, ts, role: 'user', source: 'user', content: longEnglish });
  const r2 = appendRecord(db, { session_id: session, ts: ts + 10, role: 'user', source: 'user', content: overLimit });

  assert.ok(longEnglish.length > 120 && longEnglish.length < 240);
  const prepared = prepareExperienceBatch(db, { now: ts + 60, config: { timezone: tz } })!;
  const res = applyExperienceBatch(db, JSON.parse(JSON.stringify(prepared)), {
    changes: [
      {
        op: 'add',
        id: 'en_ok',
        kind: 'event',
        gist: longEnglish,
        status: 'confirmed',
        importance: 3,
        evidence: [{ record_id: r1.record_id, quote: longEnglish }],
      },
      {
        op: 'add',
        id: 'en_too_long',
        kind: 'fact',
        gist: overLimit,
        status: 'confirmed',
        importance: 2,
        evidence: [{ record_id: r2.record_id, quote: overLimit }],
      },
    ],
  });
  assert.equal(res.created.length, 1);
  assert.deepEqual(fallbackRows(db), [{ change: 'en_too_long', index: 1, rule: 'change_dropped', clause: 'change: gist' }]);
});

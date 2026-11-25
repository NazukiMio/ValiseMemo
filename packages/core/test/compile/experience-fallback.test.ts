// P2-compile-2: one invalid change no longer rejects the whole experience batch.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { applyExperienceBatch, ExperienceReplyError, prepareExperienceBatch } from '../../src/compile/experience.ts';
import { compiledThrough } from '../../src/compile/watermark.ts';
import { getFlag, type Db } from '../../src/store/db.ts';
import { createItem, getItem, type ItemRow } from '../../src/store/items.ts';
import { appendRecord, type RecordRow } from '../../src/store/records.ts';
import { fallbackRows, freshStore } from '../helpers.ts';

const NOW = Math.floor(Date.now() / 1000) - 1000;

function say(db: Db, session: string, content: string, offset: number): RecordRow {
  return appendRecord(db, { session_id: session, content, ts: NOW + offset, role: 'user', source: 'user' });
}

function stored(db: Db, source: RecordRow, gist: string, kind: ItemRow['kind'] = 'fact'): ItemRow {
  return createItem(db, { partition: 'user', kind, gist, source_type: 'user_stated', evidence: [source.record_id] });
}

function ev(row: RecordRow, quote = row.content) {
  return { record_id: row.record_id, quote };
}

function add(id: string, gist: string, row: RecordRow, quote = row.content, extra: Record<string, unknown> = {}) {
  return { op: 'add', id, kind: 'preference', gist, status: 'confirmed', evidence: [ev(row, quote)], ...extra };
}

function gists(db: Db): string[] {
  return (db.prepare('SELECT gist FROM items ORDER BY rowid').all() as { gist: string }[]).map((r) => r.gist);
}

/** Every row sits beside a good change; the good change must apply whatever happens to the bad one. */
interface Row {
  name: string;
  setup(db: Db, session: string): { reply: Record<string, unknown>; old?: ItemRow };
  rule: string;
  clause: string;
  bad: 'added' | 'dropped' | 'deduped';
}

const GOOD_TEXT = '我喜欢用橘色马克杯喝茶。';
const GOOD = (row: RecordRow) => add('good', '喜欢用橘色马克杯喝茶', row);

const ROWS: Row[] = [
  {
    name: 'supersede with a different kind becomes an add',
    rule: 'supersede_to_add', clause: 'supersession: kind', bad: 'added',
    setup(db, session) {
      const first = say(db, session, 'I applied to Northwind for the analyst role.', 1);
      const old = stored(db, first, 'Applied to Northwind for the analyst role', 'event');
      const later = say(db, session, 'I withdrew the Northwind application, no more Northwind interviews.', 2);
      const good = say(db, session, GOOD_TEXT, 3);
      return { old, reply: { changes: [GOOD(good), {
        op: 'supersede', id: 'bad', kind: 'boundary', gist: 'Withdrew the Northwind application', status: 'confirmed',
        previous: { item_id: old.item_id, version: old.version }, evidence: [ev(later)],
      }] } };
    },
  },
  {
    name: 'supersede the lexical subject check rejects becomes an add',
    rule: 'supersede_to_add', clause: 'supersession: subject', bad: 'added',
    setup(db, session) {
      const first = say(db, session, 'Send me vim shortcut tips.', 1);
      const old = stored(db, first, 'Wants vim shortcut tips', 'preference');
      const later = say(db, session, 'I switched to Zed as my editor.', 2);
      const good = say(db, session, GOOD_TEXT, 3);
      return { old, reply: { changes: [GOOD(good), {
        op: 'supersede', id: 'bad', kind: 'preference', gist: 'Switched to Zed as editor', status: 'confirmed',
        previous: { item_id: old.item_id, version: old.version }, evidence: [ev(later)],
      }] } };
    },
  },
  {
    name: 'supersede whose new value the evidence lacks is dropped',
    rule: 'change_dropped', clause: 'supersession: new_value', bad: 'dropped',
    setup(db, session) {
      const first = say(db, session, '我每周二去北壁攀岩。', 1);
      const old = stored(db, first, '每周二去北壁攀岩');
      const later = say(db, session, '以后我改到每周四去北壁攀岩。', 2);
      const good = say(db, session, GOOD_TEXT, 3);
      return { old, reply: { changes: [GOOD(good), {
        op: 'supersede', id: 'bad', kind: 'fact', gist: '每周三去北壁攀岩', status: 'confirmed',
        previous: { item_id: old.item_id, version: old.version }, evidence: [ev(later)],
      }] } };
    },
  },
  {
    name: 'repeated record in one evidence list keeps the first valid quote',
    rule: 'evidence_dedup', clause: 'evidence: duplicate record', bad: 'deduped',
    setup(db, session) {
      const row = say(db, session, '周报用中文写，代码注释用英文。', 1);
      const good = say(db, session, GOOD_TEXT, 3);
      return { reply: { changes: [GOOD(good), { ...add('bad', '周报用中文写', row, '周报用中文写'),
        evidence: [ev(row, '不存在的引文'), ev(row, '周报用中文写'), ev(row, '代码注释用英文')] }] } };
    },
  },
  {
    name: 'out-of-range enum drops only that change',
    rule: 'change_dropped', clause: 'change: kind', bad: 'dropped',
    setup(db, session) {
      const row = say(db, session, '周报用中文写。', 1);
      const good = say(db, session, GOOD_TEXT, 3);
      return { reply: { changes: [GOOD(good), add('bad', '周报用中文写', row, row.content, { kind: 'opinion' })] } };
    },
  },
  {
    name: 'missing gist drops only that change',
    rule: 'change_dropped', clause: 'change: gist', bad: 'dropped',
    setup(db, session) {
      const row = say(db, session, '周报用中文写。', 1);
      const good = say(db, session, GOOD_TEXT, 3);
      return { reply: { changes: [{ ...add('bad', 'x', row), gist: undefined }, GOOD(good)] } };
    },
  },
  {
    name: 'invalid quote drops only that change',
    rule: 'change_dropped', clause: 'evidence: quote', bad: 'dropped',
    setup(db, session) {
      const row = say(db, session, '周报用中文写。', 1);
      const good = say(db, session, GOOD_TEXT, 3);
      return { reply: { changes: [add('bad', '周报用英文写', row, '周报用英文写'), GOOD(good)] } };
    },
  },
  {
    name: 'unknown profile id is dropped and the rest of the profile applies',
    rule: 'profile_id_dropped', clause: 'profile: unknown', bad: 'dropped',
    setup(db, session) {
      const good = say(db, session, GOOD_TEXT, 3);
      return { reply: { changes: [GOOD(good)], profile: ['bad', 'good'] } };
    },
  },
];

for (const row of ROWS) {
  test(`fallback row: ${row.name}`, () => {
    const { db, session } = freshStore();
    const { reply, old } = row.setup(db, session);
    const work = prepareExperienceBatch(db, { now: NOW + 25 })!;
    const before = gists(db);
    const result = applyExperienceBatch(db, work, reply);
    const created = result.created.map((id) => getItem(db, id)!);
    assert.ok(created.some((item) => item.gist === '喜欢用橘色马克杯喝茶'), 'the good change applies');
    assert.equal(compiledThrough(db), result.watermark);
    assert.equal(result.fallbacks[row.rule as keyof typeof result.fallbacks], 1);
    assert.equal(Object.values(result.fallbacks).reduce((a, b) => a + b, 0), 1);
    const rows = fallbackRows(db);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.rule, row.rule);
    assert.equal(rows[0]!.clause, row.clause);
    if (row.rule !== 'profile_id_dropped') assert.equal(rows[0]!.change, 'bad');
    assert.deepEqual(result.superseded, []);
    if (old) {
      const after = getItem(db, old.item_id)!;
      assert.equal(after.status, old.status, 'the old item is untouched');
      assert.equal(after.version, old.version);
      assert.equal(after.valid_to_ts, null);
    }
    if (row.bad === 'dropped') assert.equal(gists(db).length, before.length + 1);
    if (row.bad === 'added' || row.bad === 'deduped') assert.equal(result.created.length, 2);
    if (row.bad === 'added') assert.equal(created.find((i) => i.gist !== '喜欢用橘色马克杯喝茶')!.supersedes_id, null);
    if (row.bad === 'deduped') {
      const bad = created.find((i) => i.gist === '周报用中文写')!;
      const quotes = db.prepare('SELECT quote FROM item_evidence WHERE item_id = ?').all(bad.item_id) as { quote: string }[];
      assert.deepEqual(quotes.map((q) => q.quote), ['周报用中文写']);
    }
    if (row.rule === 'profile_id_dropped') assert.ok(result.snapshot_id);
  });
}

test('chain: a supersede citing a downgraded change supersedes the added item and passes its own checks', () => {
  const { db, session } = freshStore();
  const first = say(db, session, 'I applied to Northwind for the analyst role.', 1);
  const old = stored(db, first, 'Applied to Northwind for the analyst role', 'event');
  const withdraw = say(db, session, 'I withdrew the Northwind application.', 2);
  const reapply = say(db, session, 'Northwind application: I reapplied for the designer role instead.', 3);
  const work = prepareExperienceBatch(db, { now: NOW + 25 })!;
  const result = applyExperienceBatch(db, work, { changes: [
    { op: 'supersede', id: 'a', kind: 'boundary', gist: 'Withdrew the Northwind application', status: 'confirmed',
      previous: { item_id: old.item_id, version: old.version }, evidence: [ev(withdraw)] },
    { op: 'supersede', id: 'b', kind: 'boundary', gist: 'Reapplied to the Northwind application for the designer role', status: 'confirmed',
      previous: { change_id: 'a' }, evidence: [ev(reapply)] },
  ] });
  assert.deepEqual(result.fallbacks, { supersede_to_add: 1, evidence_dedup: 0, change_dropped: 0, profile_id_dropped: 0 });
  const [a, b] = result.created as [string, string];
  assert.deepEqual(result.superseded, [a]);
  assert.equal(getItem(db, b)!.supersedes_id, a);
  assert.equal(getItem(db, a)!.supersedes_id, null);
  assert.equal(getItem(db, old.item_id)!.valid_to_ts, null);
});

test('chain: a supersede citing a dropped change falls back to an add on the target clause', () => {
  const { db, session } = freshStore();
  const row = say(db, session, '周报用中文写。', 1);
  const later = say(db, session, '以后周报改用英文写。', 2);
  const work = prepareExperienceBatch(db, { now: NOW + 25 })!;
  const result = applyExperienceBatch(db, work, { changes: [
    add('a', '周报用中文写', row, row.content, { kind: 'opinion' }),
    { op: 'supersede', id: 'b', kind: 'preference', gist: '周报改用英文写', status: 'confirmed', previous: { change_id: 'a' }, evidence: [ev(later)] },
  ] });
  assert.equal(result.created.length, 1);
  assert.deepEqual(fallbackRows(db).map((r) => [r.change, r.rule, r.clause]), [
    ['a', 'change_dropped', 'change: kind'], ['b', 'supersede_to_add', 'supersession: target'],
  ]);
});

test('privacy: a downgraded supersede keeps a private or sealed target as its floor', () => {
  for (const visibility of ['private', 'sealed'] as const) {
    const { db, session } = freshStore();
    const first = say(db, session, '我的体检报告放在蓝色文件夹。', 1);
    const later = say(db, session, '体检报告以后改放进灰色抽屉。', 2);
    const work = prepareExperienceBatch(db, { now: NOW + 25 })!;
    const result = applyExperienceBatch(db, work, { changes: [
      add('a', '体检报告放在蓝色文件夹', first, first.content, { kind: 'fact', visibility }),
      { op: 'supersede', id: 'b', kind: 'environment', gist: '体检报告放进灰色抽屉', status: 'confirmed',
        previous: { change_id: 'a' }, evidence: [ev(later)] },
    ] });
    assert.equal(result.fallbacks.supersede_to_add, 1);
    const [a, b] = result.created.map((id) => getItem(db, id)!) as [ItemRow, ItemRow];
    assert.equal(a.visibility, visibility);
    assert.equal(b.visibility, visibility, `downgraded add stays ${visibility}`);
    assert.equal(b.supersedes_id, null);
  }
});

test('privacy: a downgraded supersede with temporary evidence never becomes durable', () => {
  const { db, session } = freshStore();
  const first = say(db, session, '我每周四去北壁攀岩。', 1);
  const old = stored(db, first, '每周四去北壁攀岩');
  const temporary = say(db, session, '这周攀岩改到周六，平时还是周四。', 2);
  const work = prepareExperienceBatch(db, { now: NOW + 25 })!;
  const count = gists(db).length;
  const result = applyExperienceBatch(db, work, { changes: [
    { op: 'supersede', id: 'b', kind: 'plan', gist: '攀岩改到周六', status: 'confirmed',
      previous: { item_id: old.item_id, version: old.version }, evidence: [ev(temporary, '攀岩改到周六')] },
    { op: 'transient', id: 't', evidence: [ev(temporary, '这周攀岩改到周六')] },
  ] });
  assert.deepEqual(result.created, []);
  assert.equal(gists(db).length, count);
  assert.equal(getItem(db, old.item_id)!.valid_to_ts, null);
});

test('privacy: a handled (blanked) span stays uncitable under fallback', () => {
  const { db, session } = freshStore();
  const row = say(db, session, '这次前端构建用 npm，以后报告先给结论。', 1);
  db.prepare(`UPDATE records SET meta = json_set(coalesce(meta, '{}'), '$.experience_control', 'temporary',
    '$.experience_control_spans', json(?)) WHERE record_id = ?`).run(JSON.stringify([{ start: 0, end: row.content.indexOf('，') }]), row.record_id);
  const work = prepareExperienceBatch(db, { now: NOW + 25 })!;
  const result = applyExperienceBatch(db, work, { changes: [
    { ...add('handled', '前端构建用 npm', row, '前端构建用 npm'),
      evidence: [ev(row, '前端构建用 npm'), ev(row, '前端构建用 npm')] },
    add('ok', '报告先给结论', row, '以后报告先给结论', { kind: 'directive' }),
  ] });
  assert.deepEqual(result.created.map((id) => getItem(db, id)!.gist), ['报告先给结论']);
  assert.ok(!gists(db).some((g) => g.includes('npm')));
});

test('audit: fallback rows carry ids and clause names only, never reply text', () => {
  const { db, session } = freshStore();
  const first = say(db, session, '我的密码提示是秋天的银杏。', 1);
  const old = stored(db, first, '密码提示是秋天的银杏');
  const later = say(db, session, '银杏那条以后换成冬天的松针。', 2);
  const work = prepareExperienceBatch(db, { now: NOW + 25 })!;
  const result = applyExperienceBatch(db, work, { changes: [
    { op: 'supersede', id: 'x', kind: 'plan', gist: '提示换成冬天的松针', status: 'confirmed',
      previous: { item_id: old.item_id, version: old.version }, evidence: [ev(later)] },
    add('秋天的银杏 leaks?', '秋天的银杏', first, '秋天的银杏', { kind: 'opinion' }),
    { ...add('d', '冬天的松针', later), evidence: [ev(later), ev(later, '冬天的松针')] },
  ], profile: ['秋天的银杏', 'unknown id with spaces'] });
  const raw = db.prepare(`SELECT before, after FROM audit_log WHERE action = 'experience_fallback'`).all() as { before: null; after: string }[];
  assert.equal(raw.length, 5);
  for (const row of raw) {
    assert.equal(row.before, null);
    assert.doesNotMatch(row.after, /银杏|松针|秋天|冬天/u);
    assert.deepEqual(Object.keys(JSON.parse(row.after)).sort(), ['change', 'clause', 'index', 'rule']);
  }
  assert.deepEqual(fallbackRows(db).map((r) => r.change), ['x', null, 'd', null, null]);
  assert.deepEqual(result.fallbacks, { supersede_to_add: 1, evidence_dedup: 1, change_dropped: 1, profile_id_dropped: 2 });
  const summary = db.prepare(`SELECT after FROM audit_log WHERE action = 'experience_batch'`).get() as { after: string };
  assert.deepEqual(JSON.parse(summary.after).fallbacks, result.fallbacks);
});

test('profile: when every id is dropped the current profile is kept and marked stale', () => {
  const { db, session } = freshStore();
  const row = say(db, session, GOOD_TEXT, 1);
  const first = applyExperienceBatch(db, prepareExperienceBatch(db, { now: NOW + 25 })!, { changes: [GOOD(row)], profile: ['good'] });
  assert.ok(first.snapshot_id);
  say(db, session, '周报用中文写。', 2);
  const second = applyExperienceBatch(db, prepareExperienceBatch(db, { now: NOW + 25 })!, { changes: [], profile: ['nope'] });
  assert.equal(second.snapshot_id, null);
  assert.equal(second.fallbacks.profile_id_dropped, 1);
  assert.equal(getFlag(db, 'profile_dirty'), '1');
});

test('reply shape errors still reject the whole batch and name the clause', () => {
  const { db, session } = freshStore();
  const row = say(db, session, GOOD_TEXT, 1);
  const work = prepareExperienceBatch(db, { now: NOW + 25 })!;
  const cases: [unknown, string][] = [
    [null, 'reply: object'],
    [[GOOD(row)], 'reply: object'],
    [{ changes: GOOD(row) }, 'reply: changes'],
    [{ changes: Array.from({ length: 51 }, () => GOOD(row)) }, 'reply: changes'],
    [{ changes: [GOOD(row)], profile: 'good' }, 'reply: profile'],
    [{ changes: [GOOD(row)], rewrites: [{ item_id: 'nope', version: 1, disposition: 'archive', evidence: [] }] }, 'rewrite: ineligible'],
  ];
  for (const [reply, clause] of cases) {
    assert.throws(() => applyExperienceBatch(db, work, reply), (e: unknown) =>
      e instanceof ExperienceReplyError && e.clause === clause && e.message === clause);
    assert.equal(compiledThrough(db), 0);
    assert.deepEqual(gists(db), []);
    assert.deepEqual(fallbackRows(db), []);
  }
});

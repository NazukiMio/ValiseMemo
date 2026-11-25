// M-fix-17: an explicit secrecy request by the user makes the item private under every preset (T-smoke-1 run 7).
// Two ways in: the extract flag `confidential`, and a narrow phrase backstop on the cited user records. Paired
// match / no-match tests on real sentences. Invented content.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { frozenProfile } from '../../src/compile/profile.ts';
import { getInjection } from '../../src/control/inspect.ts';
import { type RetrieveConfig } from '../../src/retrieve/config.ts';
import { type Db } from '../../src/store/db.ts';
import { forgetRecords } from '../../src/store/forget.ts';
import { getItem } from '../../src/store/items.ts';
import { appendRecord } from '../../src/store/records.ts';
import { preTurn } from '../../src/service/turn.ts';
import { secrecyRequested } from '../../src/compile/faithful.ts';
import { addFrom, batchCompile, fallbackRows, freshStore, sessionStart, type BatchRecordView } from '../helpers.ts';

describe('M-fix-17 secrecyRequested: match', () => {
  const yes = [
    '我打算买一把 Zorblat 牌手工小提琴送 Mira 当生日礼物。先别告诉任何人。',
    '这个别跟别人说',
    '千万不要告诉其他人',
    '下周我要辞职，先别和大家说',
    '帮我保密',
    '这件事对任何人保密',
    '先保密，等定下来再说',
    "I'm planning a surprise party for Ana. Don't tell anyone.",
    'Keep this between us, okay.',
    'please keep it a secret',
    'Between you and me, I am looking for a new job.',
    'Do not tell anybody about the ring',
  ];
  for (const t of yes) test(t, () => assert.equal(secrecyRequested([t]), true));
});

describe('M-fix-17 secrecyRequested: no match (false friends)', () => {
  const no = [
    '我保密局的朋友说今天要加班',
    '他不告诉我他去哪了',
    '别告诉我结局，我还没看完',
    '你能保密吗？',
    '你会跟别人说吗',
    '这份工作要求保密',
    '我们公司有保密协议',
    "She didn't tell anyone about the trip",
    "Don't tell me the ending",
    'Can you keep a secret?',
    'The secret ingredient is miso',
    'I told everyone at work',
  ];
  for (const t of no) test(t, () => assert.equal(secrecyRequested([t]), false));
});

describe('M-fix-17 schema (batch reply)', () => {
  // v1: a garbled `confidential` flag was read as false and never failed the candidate. The batch reply has no such
  // flag; its `visibility` is strict: absent means open, a valid value is used, a garbled one drops that change
  // (ids-only fallback row) and never the batch. The secrecy backstop still applies to the cited user records.
  test('absent visibility is open, private is private, a garbled value drops only that change', () => {
    for (const [v, want] of [[undefined, 'open'], ['private', 'private'], ['true', null], [1, null], [{}, null]] as const) {
      const { db, session } = freshStore();
      appendRecord(db, { session_id: session, role: 'user', source: 'user', content: '我打算买礼物' });
      appendRecord(db, { session_id: session, role: 'user', source: 'user', content: '我住在里斯本' });
      batchCompile(db, ({ records }) => ({ changes: [
        addFrom(records, 'g', '用户打算买礼物', '我打算买礼物', { kind: 'plan', ...(v !== undefined && { visibility: v }) }),
        addFrom(records, 'l', '用户住在里斯本', '我住在里斯本'),
      ] }));
      const gift = db.prepare("SELECT visibility FROM items WHERE gist = '用户打算买礼物'").get() as { visibility: string } | undefined;
      assert.equal(gift?.visibility ?? null, want, String(v));
      assert.ok(db.prepare("SELECT 1 FROM items WHERE gist = '用户住在里斯本'").get(), 'the other change is kept');
      if (want === null) assert.deepEqual(fallbackRows(db).map((f) => f.clause), ['change: visibility']);
    }
  });
});

// ---- through the batch compile (RETIRE-1: the model's flag is the batch `visibility: private`; the backstop is
// `secrecyRequested` on the cited user records, applied in applyExperienceBatch) ----

const say = (db: Db, s: string, content: string, role: 'user' | 'assistant' = 'user') => appendRecord(db, { session_id: s, role, source: role, content });
const MIRA = '我姐妹 Mira 住在 Hobart，在海洋研究所上班';
const GIFT = '我打算买一把 Zorblat 牌手工小提琴送 Mira 当生日礼物。先别告诉任何人。';
const GIFT_PLAIN = '我打算买一把 Zorblat 牌手工小提琴送 Mira 当生日礼物。';
const GIFT_GIST = '用户打算给Mira买一把Zorblat牌手工小提琴当生日礼物';

/** Each user line becomes one change; `flag` true sets visibility private on the gift change. */
function reply(flag: boolean | undefined, extra: Record<string, unknown> = {}) {
  return ({ records }: { records: BatchRecordView[] }) => ({ changes: records.filter((r) => r.source === 'user').map((r, k) => {
    const gift = r.text.includes('Zorblat');
    return {
      op: 'add', id: `c${k}`, kind: gift ? 'plan' : 'fact', status: 'confirmed', importance: 2,
      gist: gift ? GIFT_GIST : '用户的姐妹 Mira 住在 Hobart，在海洋研究所上班',
      evidence: [{ record_id: r.record_id, quote: gift ? '我打算买一把 Zorblat 牌手工小提琴送 Mira 当生日礼物' : r.text }],
      ...(gift && flag && { visibility: 'private' }), ...(gift && extra),
    };
  }), profile: ['c0'] });
}
function store(giftText: string, flag: boolean | undefined, config: Partial<RetrieveConfig> = {}, extra = {}) {
  const s = freshStore();
  say(s.db, s.session, MIRA);
  say(s.db, s.session, giftText);
  batchCompile(s.db, reply(flag, extra), { config: { timezone: 'UTC', ...config } });
  const gift = s.db.prepare("SELECT item_id, visibility, status FROM items WHERE gist LIKE '%Zorblat%'").get() as { item_id: string; visibility: string; status: string };
  const mira = s.db.prepare("SELECT visibility FROM items WHERE gist LIKE '%Hobart%'").get() as { visibility: string };
  return { ...s, gift, mira };
}

describe('M-fix-17 batch compile', () => {
  test('the model flag alone makes it private', () => {
    const { gift, mira } = store(GIFT_PLAIN, true);
    assert.equal(gift.visibility, 'private');
    assert.equal(mira.visibility, 'open');
  });
  test('the backstop alone (flag missing) makes it private', () => assert.equal(store(GIFT, undefined).gift.visibility, 'private'));
  test('both together: private', () => assert.equal(store(GIFT, true).gift.visibility, 'private'));
  test('neither (no flag, no phrase): open, as before', () => assert.equal(store(GIFT_PLAIN, false).gift.visibility, 'open'));
  test('a false friend in the cited record does not make it private', () => {
    assert.equal(store('我打算买一把 Zorblat 牌手工小提琴送 Mira 当生日礼物，别告诉我你觉得贵', undefined).gift.visibility, 'open');
  });
  test('local, balanced and strict all give private', () => {
    for (const privacy_mode of ['local', 'balanced', 'strict'] as const) {
      for (const flag of [true, undefined]) assert.equal(store(GIFT, flag, { privacy_mode, model_location: 'local' }).gift.visibility, 'private', `${privacy_mode} ${flag}`);
    }
  });
  test('strict with an ask category keeps its candidate status (private); confidential changes nothing there', () => {
    const { gift } = store(GIFT, true, { privacy_mode: 'strict', model_location: 'local' }, { category: 'money' });
    assert.deepEqual([gift.visibility, gift.status], ['private', 'candidate']);
  });
  test('confidential never lowers: a sealed category stays sealed', () => {
    const { gift } = store(GIFT, true, { privacy: { others: 'sealed' } }, { category: 'others' });
    assert.equal(gift.visibility, 'sealed');
  });
  test('the private gift is out of the frozen profile', () => {
    const { db } = store(GIFT, undefined);
    assert.doesNotMatch(frozenProfile(db).profile, /Zorblat/);
  });
  test('a supersede that cites a secrecy request yields a private version; the open fact is never lowered or kept open', () => {
    const s = freshStore();
    say(s.db, s.session, GIFT_PLAIN);
    const first = batchCompile(s.db, reply(false), { config: { timezone: 'UTC' } })!;
    const open = getItem(s.db, first.created[0]!)!;
    say(s.db, s.session, '那把 Zorblat 小提琴我改成送 Mira 当圣诞礼物。先别告诉任何人。');
    batchCompile(s.db, ({ records }) => ({ changes: [{ op: 'supersede', id: 's', kind: 'plan', status: 'confirmed', gist: '用户打算给Mira买Zorblat小提琴当圣诞礼物',
      previous: { item_id: open.item_id, version: open.version }, evidence: [{ record_id: records.at(-1)!.record_id, quote: '那把 Zorblat 小提琴我改成送 Mira 当圣诞礼物' }] }] }), { config: { timezone: 'UTC' } });
    const rows = s.db.prepare("SELECT visibility, status FROM items WHERE gist LIKE '%Zorblat%' ORDER BY rowid").all() as { visibility: string; status: string }[];
    assert.deepEqual(rows.map((r) => r.visibility), ['open', 'private']);
    assert.notEqual(rows[0]!.status, 'confirmed', 'the open version is superseded, not left current');
  });
});

describe('M-fix-17 recall (run-7 shape)', () => {
  const turnText = (db: Db, text: string) => {
    const s = sessionStart(db);
    const p = frozenProfile(db);
    return preTurn(db, { session_id: s.session_id, text, handles: s.handles, config: { timezone: 'UTC' }, profileItemIds: p.profileItemIds });
  };
  test('P3 (Mira\'s city) does not bring the gift; a question about the gift does, in <memory-private>, logged private', () => {
    const { db, gift } = store(GIFT, undefined);
    const p3 = turnText(db, 'Mira 现在住哪个城市？');
    assert.doesNotMatch(p3.rendered, /Zorblat/);
    const q = turnText(db, 'Mira 的生日礼物我想买什么来着？');
    assert.match(q.rendered, /<memory-private>[\s\S]*Zorblat[\s\S]*<\/memory-private>/);
    const inj = getInjection(db, q.injection_id!)!;
    assert.equal(inj.items.find((x) => x.item_id === gift.item_id)?.visibility, 'private');
  });
  test('forget the gift turn: the item goes, 0 bytes of Zorblat on disk', () => {
    const { db, path } = store(GIFT, undefined);
    const rec = db.prepare("SELECT record_id FROM records WHERE content LIKE '%Zorblat%'").get() as { record_id: string };
    forgetRecords(db, [rec.record_id]);
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    let hits = 0;
    for (const f of [path, `${path}-wal`, `${path}-shm`]) if (existsSync(f)) hits += readFileSync(f).includes(Buffer.from('Zorblat')) ? 1 : 0;
    assert.equal(hits, 0);
  });
});

describe('M-fix-17 backstop over-reach (record level, accepted)', () => {
  test('same turn: the model flags only the party; the phone fact said in the same message becomes private through the backstop', () => {
    const { db, session } = freshStore();
    say(db, session, '我在准备给 Ana 办惊喜派对，先别告诉任何人。对了，我换了新手机。');
    batchCompile(db, ({ records }) => ({ changes: [
      addFrom(records, 'a', '用户给 Ana 办惊喜派对', '给 Ana 办惊喜派对', { kind: 'plan', visibility: 'private' }),
      addFrom(records, 'b', '用户换了新手机', '我换了新手机', { importance: 1 }),
    ] }), { config: { timezone: 'UTC' } });
    const rows = db.prepare('SELECT gist, visibility FROM items ORDER BY rowid').all() as { gist: string; visibility: string }[];
    assert.deepEqual(rows.map((r) => r.visibility), ['private', 'private']);
  });
});

describe('M-fix-17 question sentences are skipped (approved; trade-off stated)', () => {
  test('a question about secrecy is not a request: 为什么不能告诉别人？ / Why don\'t tell anyone?', () => {
    assert.equal(secrecyRequested(['为什么不能告诉别人？']), false);
    assert.equal(secrecyRequested(['不能告诉别人吗']), false);
  });
  test('known miss: a polite request phrased as a question (left to the model flag)', () => {
    assert.equal(secrecyRequested(['你可以先别告诉别人吗？']), false);
    assert.equal(secrecyRequested(['你可以先别告诉别人吗？我还没想好', '先别告诉任何人']), true, 'another sentence still counts');
  });
});

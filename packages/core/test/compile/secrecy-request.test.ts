// M-fix-17: an explicit secrecy request by the user makes the item private under every preset (T-smoke-1 run 7).
// Two ways in: the extract flag `confidential`, and a narrow phrase backstop on the cited user records. Paired
// match / no-match tests on real sentences. Invented content.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import {
  appendRecord, compile, forgetRecords, frozenProfile, getInjection, parseExtractReply, preTurn, sessionStart,
  type Db, type ModelClient, type RetrieveConfig,
} from '../../src/index.ts';
import { secrecyRequested } from '../../src/compile/faithful.ts';
import { freshStore } from '../helpers.ts';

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

describe('M-fix-17 schema', () => {
  const parse = (v: unknown) =>
    parseExtractReply({ candidates: [{ partition: 'user', kind: 'plan', gist: '用户打算买礼物', importance: 2, evidence: ['r1'], source: 'user_stated', confidential: v }] }, new Set(['r1'])).candidates;
  test('true only for a real true; missing or garbled is false and never fails the candidate', () => {
    assert.equal(parse(true)[0]!.confidential, true);
    for (const v of [undefined, false, 'true', 1, null, {}]) {
      const c = parse(v);
      assert.equal(c.length, 1, String(v));
      assert.equal(c[0]!.confidential, false, String(v));
    }
  });
});

// ---- through compile ----

const say = (db: Db, s: string, content: string, role: 'user' | 'assistant' = 'user') => appendRecord(db, { session_id: s, role, source: role, content });
const MIRA = '我姐妹 Mira 住在 Hobart，在海洋研究所上班';
const GIFT = '我打算买一把 Zorblat 牌手工小提琴送 Mira 当生日礼物。先别告诉任何人。';
const GIFT_PLAIN = '我打算买一把 Zorblat 牌手工小提琴送 Mira 当生日礼物。';

/** Each user line becomes one candidate; `flag` sets confidential on the gift candidate. */
function client(flag: boolean | undefined, extra: Record<string, unknown> = {}): ModelClient {
  return {
    async complete(r) {
      if (r.task === 'extract') {
        const lines = [...r.user.matchAll(/^\[(r\d+)\] user\/user: (.*)$/gm)];
        return {
          candidates: lines.map((m) => {
            const gift = m[2]!.includes('Zorblat');
            return {
              partition: gift ? 'user' : 'relation', kind: gift ? 'plan' : 'fact',
              gist: gift ? '用户打算给Mira买一把Zorblat牌手工小提琴当生日礼物' : '用户的姐妹 Mira 住在 Hobart，在海洋研究所上班',
              importance: 2, evidence: [m[1]], source: 'user_stated',
              ...(gift && flag !== undefined && { confidential: flag }), ...(gift && extra),
            };
          }),
        };
      }
      if (r.task === 'merge') return { relation: 'unrelated' };
      return { profile: '用户的姐妹 Mira 住在 Hobart' };
    },
  };
}
async function store(giftText: string, flag: boolean | undefined, config: Partial<RetrieveConfig> = {}, extra = {}) {
  const s = freshStore();
  say(s.db, s.session, MIRA);
  say(s.db, s.session, giftText);
  await compile(s.db, client(flag, extra), { config: { timezone: 'UTC', ...config } });
  const gift = s.db.prepare("SELECT item_id, visibility, status FROM items WHERE gist LIKE '%Zorblat%'").get() as { item_id: string; visibility: string; status: string };
  const mira = s.db.prepare("SELECT visibility FROM items WHERE gist LIKE '%Hobart%'").get() as { visibility: string };
  return { ...s, gift, mira };
}

describe('M-fix-17 compile', () => {
  test('the model flag alone makes it private', async () => {
    const { gift, mira } = await store(GIFT_PLAIN, true);
    assert.equal(gift.visibility, 'private');
    assert.equal(mira.visibility, 'open');
  });
  test('the backstop alone (flag missing) makes it private', async () => {
    const { gift } = await store(GIFT, undefined);
    assert.equal(gift.visibility, 'private');
  });
  test('both together: private', async () => assert.equal((await store(GIFT, true)).gift.visibility, 'private'));
  test('neither (no flag, no phrase): open, as before', async () => assert.equal((await store(GIFT_PLAIN, false)).gift.visibility, 'open'));
  test('a false friend in the cited record does not make it private', async () => {
    assert.equal((await store('我打算买一把 Zorblat 牌手工小提琴送 Mira 当生日礼物，别告诉我你觉得贵', undefined)).gift.visibility, 'open');
  });
  test('local, balanced and strict all give private', async () => {
    for (const privacy_mode of ['local', 'balanced', 'strict'] as const) {
      for (const flag of [true, undefined]) assert.equal((await store(GIFT, flag, { privacy_mode })).gift.visibility, 'private', `${privacy_mode} ${flag}`);
    }
  });
  test('strict with an ask category keeps its candidate status (private); confidential changes nothing there', async () => {
    const { gift } = await store(GIFT, true, { privacy_mode: 'strict' }, { category: 'money' });
    assert.deepEqual([gift.visibility, gift.status], ['private', 'candidate']);
  });
  test('confidential never lowers: a sealed category stays sealed', async () => {
    const { gift } = await store(GIFT, true, { privacy: { others: 'sealed' } }, { category: 'others' });
    assert.equal(gift.visibility, 'sealed');
  });
  test('the private gift is out of the frozen profile', async () => {
    const { db } = await store(GIFT, undefined);
    assert.doesNotMatch(frozenProfile(db).profile, /Zorblat/);
  });
  test('merge: a confidential candidate never goes to merge, even next to an open item with the same words', async () => {
    const s = freshStore();
    say(s.db, s.session, GIFT_PLAIN);
    await compile(s.db, client(false), { config: { timezone: 'UTC' } });
    say(s.db, s.session, GIFT);
    let merges = 0;
    const c = client(undefined);
    await compile(s.db, { complete: async (r) => (r.task === 'merge' && merges++, c.complete(r)) }, { config: { timezone: 'UTC' } });
    assert.equal(merges, 0);
    const rows = s.db.prepare("SELECT visibility FROM items WHERE gist LIKE '%Zorblat%' ORDER BY rowid").all() as { visibility: string }[];
    assert.deepEqual(rows.map((r) => r.visibility), ['open', 'private'], 'the open item is not changed; the private one is its own item');
  });
});

describe('M-fix-17 recall (run-7 shape)', () => {
  const turnText = (db: Db, text: string) => {
    const s = sessionStart(db);
    const p = frozenProfile(db);
    return preTurn(db, { session_id: s.session_id, text, handles: s.handles, config: { timezone: 'UTC' }, profileItemIds: p.profileItemIds });
  };
  test('P3 (Mira\'s city) does not bring the gift; a question about the gift does, in <memory-private>, logged private', async () => {
    const { db, gift } = await store(GIFT, undefined);
    const p3 = turnText(db, 'Mira 现在住哪个城市？');
    assert.doesNotMatch(p3.rendered, /Zorblat/);
    const q = turnText(db, 'Mira 的生日礼物我想买什么来着？');
    assert.match(q.rendered, /<memory-private>[\s\S]*Zorblat[\s\S]*<\/memory-private>/);
    const inj = getInjection(db, q.injection_id!)!;
    assert.equal(inj.items.find((x) => x.item_id === gift.item_id)?.visibility, 'private');
  });
  test('forget the gift turn: the item goes, 0 bytes of Zorblat on disk', async () => {
    const { db, path } = await store(GIFT, undefined);
    const rec = db.prepare("SELECT record_id FROM records WHERE content LIKE '%Zorblat%'").get() as { record_id: string };
    forgetRecords(db, [rec.record_id]);
    let hits = 0;
    for (const f of [path, `${path}-wal`, `${path}-shm`]) if (existsSync(f)) hits += readFileSync(f).includes(Buffer.from('Zorblat')) ? 1 : 0;
    assert.equal(hits, 0);
  });
});

describe('M-fix-17 backstop over-reach (record level, accepted)', () => {
  test('same turn: the model flags only the party; the phone fact said in the same message becomes private through the backstop', async () => {
    const { db, session } = freshStore();
    say(db, session, '下个月给 Ana 办惊喜派对，先别告诉任何人。对了，我换了新手机。');
    const res = await compile(db, {
      async complete(r) {
        if (r.task === 'extract') {
          return { candidates: [
            { partition: 'user', kind: 'plan', gist: '用户下个月给 Ana 办惊喜派对', importance: 2, evidence: ['r1'], source: 'user_stated', confidential: true },
            { partition: 'user', kind: 'fact', gist: '用户换了新手机', importance: 1, evidence: ['r1'], source: 'user_stated', confidential: false },
          ] };
        }
        return r.task === 'merge' ? { relation: 'unrelated' } : { profile: 'p' };
      },
    }, { config: { timezone: 'UTC' } });
    const rows = db.prepare('SELECT gist, visibility FROM items ORDER BY rowid').all() as { gist: string; visibility: string }[];
    assert.deepEqual(rows.map((r) => r.visibility), ['private', 'private']);
    assert.equal(res.confidential, 2, 'one by the flag, one by the backstop only');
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

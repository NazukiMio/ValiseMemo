// M-fix-11: findings of the first complete real-model smoke (handoff/reports/T-smoke-1.md, Part 2 run 2).
// 1 the frozen profile is rebuilt when a compile touches an item in it (or eligible for it);
// 2 an elder/younger kinship term the user never said is neutralized, the fact kept;
// 3 the extract prompt asks for the user's confidentiality request to be stated;
// 5 forget says that host copies are not touched. Scripted models; invented content.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  appendRecord, compile, createItem, latestSnapshot, neutralizeKinship, runCli, startSession, turn, endSession,
  type Db, type ModelClient, type ModelRequest,
} from '../src/index.ts';
import { freshStore } from './helpers.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const user = (db: Db, s: string, content: string) => appendRecord(db, { session_id: s, role: 'user', source: 'user', content });

type Cand = { gist: string; importance?: number; category?: string; kind?: string; source?: string };
/** extract → the given candidates (citing the last user line); merge → the given decision; profile → gists joined. */
function client(opts: { extract: (u: string) => Cand[]; merge?: (r: ModelRequest) => unknown }): ModelClient & { calls: ModelRequest[] } {
  const calls: ModelRequest[] = [];
  return {
    calls,
    async complete(r) {
      calls.push(r);
      if (r.task === 'extract') {
        const last = [...r.user.matchAll(/^\[(r\d+)\] user\/user: (.*)$/gm)].at(-1);
        if (!last) return { candidates: [] };
        return {
          candidates: opts.extract(last[2]!).map((c) => ({
            partition: 'user', kind: c.kind ?? 'fact', gist: c.gist, importance: c.importance ?? 2, evidence: [last[1]],
            source: c.source ?? 'user_stated', category: c.category ?? null,
          })),
        };
      }
      if (r.task === 'merge') return opts.merge?.(r) ?? { relation: 'unrelated', target: null };
      if (r.task === 'profile') return { profile: [...r.user.matchAll(/^\[[a-z]+, \d\] (.*)$/gm)].map((m) => m[1]).join('。') };
      throw new Error(r.task);
    },
  };
}
const profileCalls = (c: { calls: ModelRequest[] }) => c.calls.filter((r) => r.task === 'profile').length;

describe('M-fix-11 item 1: the profile follows a correction', () => {
  test('run-2 replay: Wednesday climbing (importance 2) in the profile, then a correction → the new snapshot says Thursday, and startSession returns it', async () => {
    const { db } = freshStore();
    const s1 = await startSession(db);
    await turn(db, { session_id: s1.session_id, text: '我每周三晚上去 Blue Heron 攀岩', handles: s1.handles });
    const c1 = client({ extract: () => [{ gist: '用户每周三晚上去 Blue Heron 攀岩' }] });
    await endSession(db, {}, { compiler: c1 });
    assert.match(latestSnapshot(db)!.content, /周三/);

    const s2 = await startSession(db, {}, { compiler: c1 });
    await turn(db, { session_id: s2.session_id, text: '更正一下，攀岩改到每周四晚上了，周三我要加班', handles: s2.handles });
    const c2 = client({
      extract: () => [{ gist: '用户每周四晚上去 Blue Heron 攀岩' }],
      merge: () => ({ relation: 'time_update', target: 'm1', gist: '用户每周四晚上去 Blue Heron 攀岩' }),
    });
    await endSession(db, {}, { compiler: c2 });
    assert.equal(profileCalls(c2), 1, 'the correction compile rewrites the profile');
    const snap = latestSnapshot(db)!.content;
    assert.match(snap, /周四/);
    assert.doesNotMatch(snap, /每周三晚上去/);
    const s3 = await startSession(db, {}, { compiler: c2 });
    assert.match(s3.profile, /周四/);
  });

  test('a supplement to a low-importance profiled item rewrites the profile', async () => {
    const { db, session } = freshStore();
    user(db, session, '我喝咖啡只喝燕麦拿铁');
    await compile(db, client({ extract: () => [{ gist: '用户只喝燕麦拿铁' }] }));
    user(db, session, '而且不加糖');
    const c = client({ extract: () => [{ gist: '用户的燕麦拿铁不加糖' }], merge: () => ({ relation: 'supplement', target: 'm1', gist: '用户只喝燕麦拿铁，不加糖' }) });
    await compile(db, c);
    assert.equal(profileCalls(c), 1);
    assert.match(latestSnapshot(db)!.content, /不加糖/);
  });

  test('controls: nothing created, only a private item, or only a tentative item → no profile call', async () => {
    const { db, session } = freshStore();
    user(db, session, '我住在里斯本');
    await compile(db, client({ extract: () => [{ gist: '用户住在里斯本' }] }));
    const before = latestSnapshot(db)!.snapshot_id;
    for (const [line, cands] of [
      ['今天天气不错', []],
      ['我最近在看心理医生', [{ gist: '用户在看心理医生', category: 'health' }]], // private under balanced (M-priv-1)
      ['我可能会去学钢琴吧', [{ gist: '用户可能想学钢琴', source: 'assistant_inferred' }]],
    ] as [string, Cand[]][]) {
      user(db, session, line);
      const c = client({ extract: () => cands });
      await compile(db, c);
      assert.equal(profileCalls(c), 0, line);
    }
    assert.equal(latestSnapshot(db)!.snapshot_id, before);
  });
});

describe('M-fix-11 item 2: kinship terms the user never said', () => {
  const KEEP: [string, string][] = [
    ['我姐下个月来马德里', '用户的姐姐下个月来马德里'],
    ['我妹妹在读大学', '用户的妹妹在读大学'],
    ['我哥刚换了工作', '用户的哥哥刚换了工作'],
    ['我弟今年考研', '用户的弟弟今年考研'],
    ['我姐和我弟都在上海', '用户的姐姐和弟弟都在上海'],
    ['my big sister lives in Hobart', '用户的姐姐住在 Hobart'],
    ['my big sister lives in Hobart', "The user's older sister lives in Hobart"],
    ['我妹说她下周来', "The user's younger sister visits next week"],
    ['My sister Mira lives in Hobart', '用户的姐妹 Mira 住在 Hobart'],
  ];
  for (const [rec, gist] of KEEP) {
    test(`keep: ${rec} → ${gist}`, () => assert.deepEqual(neutralizeKinship(gist, [rec]), { text: gist, count: 0 }));
  }
  const FIX: [string, string, string][] = [
    ['My sister Mira lives in Hobart', '用户的姐姐 Mira 住在 Hobart', '用户的姐妹 Mira 住在 Hobart'],
    ['我妹下周生日', '用户的姐姐下周生日', '用户的姐妹下周生日'],
    ['我有个弟弟在读高中', '用户的哥哥在读高中', '用户的兄弟在读高中'],
    ['我和兄弟一起开店', '用户和弟弟一起开店', '用户和兄弟一起开店'],
    ['I called my brother', 'The user called their younger brother', 'The user called their brother'],
    ['my sister is a nurse', "The user's big sister is a nurse", "The user's sister is a nurse"],
  ];
  for (const [rec, gist, want] of FIX) {
    test(`neutralize: ${rec} → ${gist}`, () => assert.deepEqual(neutralizeKinship(gist, [rec]), { text: want, count: 1 }));
  }

  test('through compile: the Mira fact is kept with a neutral term, counted in the result and the compile audit row', async () => {
    const { db, session, path } = freshStore();
    user(db, session, 'My sister Mira lives in Hobart, 在海洋研究所上班');
    const res = await compile(db, client({ extract: () => [{ gist: '用户的姐姐 Mira 住在 Hobart，在海洋研究所上班' }] }));
    assert.equal(res.neutralized, 1);
    const items = db.prepare('SELECT gist FROM items').all() as { gist: string }[];
    assert.deepEqual(items.map((i) => i.gist), ['用户的姐妹 Mira 住在 Hobart，在海洋研究所上班']);
    const row = db.prepare("SELECT after FROM audit_log WHERE action = 'compile'").get() as { after: string };
    assert.equal(JSON.parse(row.after).neutralized, 1);
    db.close();
    let out = '';
    await runCli(['--db', path, 'inspect', 'compile-calls'], { out: (t) => void (out += t), err: (t) => void (out += t), confirm: async () => false, env: {} });
    assert.match(out, /kinship terms neutralized: 1/);
  });

  test('only cited user records count: the assistant saying 姐姐 does not license it', () => {
    assert.equal(neutralizeKinship('用户的姐姐 Mira 在 Hobart', ['my sister Mira is in Hobart']).count, 1);
  });
});

describe('M-fix-11 item 3: extract prompt rules', () => {
  const prompt = readFileSync(join(HERE, '../../prompts/extract.md'), 'utf8');
  test('faithfulness: nothing the cited user records do not say; kinship, age, gender, numbers, dates as stated', () => {
    assert.match(prompt, /only what the cited records say/i);
    assert.match(prompt, /kinship/i);
  });
  test('confidentiality: a request to keep something from others is stated in the gist or condition', () => {
    assert.match(prompt, /keep (it|something) from others|not to tell/i);
    assert.match(prompt, /condition/);
  });
});

describe('M-fix-11 item 5: forget says host copies are not touched', () => {
  test('preview and result both carry the one-line notice', async () => {
    const { db, session, path } = freshStore();
    const r = user(db, session, '我在准备一个惊喜');
    createItem(db, { partition: 'user', kind: 'plan', gist: '用户在准备惊喜', source_type: 'user_stated', evidence: [r.record_id] });
    db.close();
    let out = '';
    const code = await runCli(['--db', path, 'forget', 'record', r.record_id, '--yes'], { out: (t) => void (out += t), err: (t) => void (out += t), confirm: async () => true, env: {} });
    assert.equal(code, 0);
    const lines = out.split('\n').filter((l) => /copies kept by the host/i.test(l));
    assert.equal(lines.length, 2, out);
    assert.match(lines[0]!, /Pi session files/);
  });
});

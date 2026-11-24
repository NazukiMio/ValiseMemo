// M-fix-16: the assistant's own advice must not become a detail of the user's memory (T-smoke-1 run 6).
// A clause of a user_stated gist / detail is dropped when ≥ 2 of its novel content keys (keys no cited user
// record has) appear in an assistant record. Paired keep / drop tests on real sentences. Invented content.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { appendRecord, compile, forgetRecords, runCli, type Db, type ModelClient } from '../../src/index.ts';
import { dropAssistantClauses } from '../../src/compile/faithful.ts';
import { freshStore } from '../helpers.ts';

const A = (id: string, text: string) => ({ id, text });

describe('M-fix-16 dropAssistantClauses: drop', () => {
  test('the run-6 item: the last clause came from the assistant\'s advice', () => {
    const r = dropAssistantClauses(
      '用户不吃药，睡前做十分钟4-7-8呼吸，半夜醒了可再做一轮',
      ['我最近睡得不好，半夜醒了就睡不着；不吃药，每天睡前做十分钟4-7-8呼吸练习'],
      [A('a1', '记得。你不吃药，睡前做十分钟 4-7-8 呼吸。如果半夜醒了，可以再做一轮。')],
    );
    assert.equal(r.text, '用户不吃药，睡前做十分钟4-7-8呼吸');
    assert.deepEqual(r.dropped, ['a1']);
    assert.equal(r.allDropped, false);
  });
  test('a clause equal to the assistant\'s advice', () => {
    const r = dropAssistantClauses('用户周三去攀岩，攀岩前先做五分钟热身', ['我每周三去攀岩'], [A('a1', '攀岩前先做五分钟热身，能减少受伤。')]);
    assert.equal(r.text, '用户周三去攀岩');
    assert.equal(r.dropped.length, 1);
  });
  test('English: an advice clause', () => {
    const r = dropAssistantClauses(
      'The user drinks oat lattes, and switches to decaf after 3pm',
      ['I only drink oat lattes'],
      [A('a1', 'You could switch to decaf after 3pm to sleep better.')],
    );
    assert.equal(r.text, 'The user drinks oat lattes');
    assert.equal(r.dropped.length, 1);
  });
});

describe('M-fix-16 dropAssistantClauses: keep', () => {
  const advice = [A('a1', '如果半夜醒了，可以再做一轮4-7-8呼吸；也可以试试白噪音。')];
  test('a user restatement in other words', () => {
    const g = '用户夜里醒来后很难再入睡';
    assert.deepEqual(dropAssistantClauses(g, ['我半夜醒了就睡不着'], advice), { text: g, dropped: [], allDropped: false });
  });
  test('a user quote the assistant repeated (shares content with a user record)', () => {
    const g = '用户不吃药，半夜醒了会再做一轮呼吸';
    const u = ['我不吃药，半夜醒了我会再做一轮呼吸'];
    assert.equal(dropAssistantClauses(g, u, advice).text, g);
  });
  test('one common word with the assistant only (below the threshold)', () => {
    // 呼吸 is the only key of the clause that the assistant's text also has.
    const g = '用户不吃药，喜欢在公园呼吸新鲜空气';
    assert.equal(dropAssistantClauses(g, ['我不吃药', '我喜欢去公园'], advice).text, g);
  });
  test('(drop) a liking the user never stated, named only in the assistant\'s suggestion', () => {
    // Was first written as a keep case; 白噪音 is in no user record, only in the advice: dropping it is right.
    assert.equal(dropAssistantClauses('用户不吃药，喜欢白噪音', ['我不吃药', '我喜欢听雨声'], advice).text, '用户不吃药');
  });
  test('a model paraphrase that matches neither side', () => {
    const g = '用户拒绝药物治疗，靠呼吸练习助眠';
    assert.equal(dropAssistantClauses(g, ['我不吃药，每天做呼吸练习'], advice).text, g);
  });
  test('the user adopted the advice in their own message', () => {
    const g = '用户打算半夜醒了再做一轮呼吸';
    assert.equal(dropAssistantClauses(g, ['好，以后半夜醒了我就再做一轮呼吸'], advice).text, g);
  });
  test('decimals and English abbreviations are not split', () => {
    const g = 'The user runs 4.5 km on Saturdays';
    assert.equal(dropAssistantClauses(g, ['I run 4.5 km on Saturdays'], [A('a1', 'Nice, 4.5 km is a good distance.')]).text, g);
  });
  test('every clause from the assistant: text kept, allDropped set', () => {
    const r = dropAssistantClauses('用户半夜醒了可再做一轮呼吸', ['我最近睡得不好'], advice);
    assert.equal(r.allDropped, true);
    assert.equal(r.text, '用户半夜醒了可再做一轮呼吸');
  });
});

// ---- through compile ----

const say = (db: Db, s: string, content: string, role: 'user' | 'assistant' = 'user') => appendRecord(db, { session_id: s, role, source: role, content });

function client(cand: (ids: { user: string[]; assistant: string[] }) => Record<string, unknown>[]): ModelClient {
  return {
    async complete(r) {
      if (r.task === 'extract') {
        const user = [...r.user.matchAll(/^\[(r\d+)\] user\/user: /gm)].map((m) => m[1]!);
        const assistant = [...r.user.matchAll(/^\[(r\d+)\] assistant\/assistant: /gm)].map((m) => m[1]!);
        return { candidates: cand({ user, assistant }).map((c) => ({ partition: 'user', kind: 'procedure', importance: 3, source: 'user_stated', ...c })) };
      }
      if (r.task === 'merge') return { relation: 'unrelated' };
      return { profile: 'p' };
    },
  };
}

function run6() {
  const s = freshStore();
  const u = say(s.db, s.session, '我最近睡得不好，半夜醒了就睡不着；不吃药，每天睡前做十分钟4-7-8呼吸练习');
  const a = say(s.db, s.session, '记得。你不吃药，睡前做十分钟 4-7-8 呼吸。如果半夜醒了，可以再做一轮。', 'assistant');
  return { ...s, u, a };
}
const GIST = '用户不吃药，睡前做十分钟4-7-8呼吸，半夜醒了可再做一轮';

describe('M-fix-16 through compile', () => {
  test('run-6 shape: the advice clause is dropped, counted, and its source ids (no text) are in the audit row', async () => {
    const { db, path, u, a } = run6();
    const res = await compile(db, client(({ user, assistant }) => [{ gist: GIST, evidence: [user[0], assistant[0]] }]));
    const it = db.prepare('SELECT gist, source_type, status FROM items').get() as { gist: string; source_type: string; status: string };
    assert.equal(it.gist, '用户不吃药，睡前做十分钟4-7-8呼吸');
    assert.equal(it.source_type, 'user_stated');
    assert.equal(res.assistantClausesDropped, 1);
    const row = JSON.parse((db.prepare("SELECT after FROM audit_log WHERE action = 'compile'").get() as { after: string }).after);
    assert.equal(row.assistantClausesDropped, 1);
    assert.deepEqual(row.assistantClauseSources, [{ assistant: [a.record_id], cited: [u.record_id, a.record_id] }]);
    const audit = JSON.stringify(db.prepare('SELECT * FROM audit_log').all());
    assert.ok(!audit.includes('再做一轮'), 'no clause text in the audit log');
    db.close();
    let out = '';
    await runCli(['--db', path, 'inspect', 'compile-calls'], { out: (t) => void (out += t), err: (t) => void (out += t), confirm: async () => false, env: {} });
    assert.match(out, /assistant-advice clauses dropped: 1/);
  });
  test('an assistant record that was shown but not cited counts too', async () => {
    const { db } = run6();
    const res = await compile(db, client(({ user }) => [{ gist: GIST, evidence: [user[0]] }]));
    assert.equal(res.assistantClausesDropped, 1);
    assert.equal((db.prepare('SELECT gist FROM items').get() as { gist: string }).gist, '用户不吃药，睡前做十分钟4-7-8呼吸');
  });
  test('detail is guarded too; condition is not touched', async () => {
    const { db } = run6();
    await compile(db, client(({ user }) => [{ gist: '用户不吃药，睡前做4-7-8呼吸', detail: '每次十分钟，半夜醒了可再做一轮', evidence: [user[0]] }]));
    assert.equal((db.prepare('SELECT detail FROM items').get() as { detail: string }).detail, '每次十分钟');
  });
  test('all clauses from the assistant: kept as assistant_inferred, tentative', async () => {
    const { db } = run6();
    const res = await compile(db, client(({ user }) => [{ gist: '用户半夜醒了可再做一轮', evidence: [user[0]] }]));
    const it = db.prepare('SELECT gist, source_type, status FROM items').get() as { gist: string; source_type: string; status: string };
    assert.deepEqual([it.gist, it.source_type, it.status], ['用户半夜醒了可再做一轮', 'assistant_inferred', 'tentative']);
    assert.equal(res.assistantClausesDropped, 0);
  });
  test('other partitions and sources are untouched', async () => {
    const { db } = run6();
    await compile(db, client(({ user }) => [
      { gist: GIST, evidence: [user[0]], source: 'assistant_inferred' },
      { gist: '助手建议半夜醒了可再做一轮', evidence: [user[0]], partition: 'relation', kind: 'fact' },
    ]));
    const gists = (db.prepare('SELECT gist FROM items ORDER BY rowid').all() as { gist: string }[]).map((r) => r.gist);
    assert.deepEqual(gists, [GIST, '助手建议半夜醒了可再做一轮']);
  });
  test('forget: of the user record, or of the assistant record, removes the item, 0 bytes', async () => {
    // Each record's own words (the other record does not hold them) must be gone from disk.
    for (const [which, marker] of [['u', '就睡不着'], ['a', '可以再做一轮']] as const) {
      const s = run6();
      await compile(s.db, client(({ user, assistant }) => [{ gist: GIST, evidence: [user[0], assistant[0]] }]));
      forgetRecords(s.db, [s[which].record_id]);
      const gist = (s.db.prepare('SELECT gist FROM items').get() as { gist: string } | undefined)?.gist;
      assert.ok(gist === undefined || gist === '[pending rewrite]', `${which}: ${gist}`);
      let hits = 0;
      for (const f of [s.path, `${s.path}-wal`, `${s.path}-shm`]) if (existsSync(f)) hits += readFileSync(f).includes(Buffer.from(marker, 'utf8')) ? 1 : 0;
      assert.equal(hits, 0);
    }
  });
});

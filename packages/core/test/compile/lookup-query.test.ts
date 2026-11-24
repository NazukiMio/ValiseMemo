// M-perf-2: the subject marker (用户 / user) is stripped from the merge-lookup query, so it can never be the only
// shared term that triggers a merge call. Related pairs must still reach merge. Invented content.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { appendRecord, compile, createItem, setFlag, type Db, type ModelClient } from '../../src/index.ts';
import { lookupQuery, WATERMARK } from '../../src/compile/compile.ts';
import { freshStore } from '../helpers.ts';

/** One existing item, then one compiled candidate; returns how many merge calls the candidate caused. */
async function mergeCalls(existing: string, candidate: string): Promise<number> {
  const { db, session } = freshStore();
  const r0 = appendRecord(db, { session_id: session, role: 'user', source: 'user', content: 'seed' });
  createItem(db, { partition: 'user', kind: 'preference', gist: existing, importance: 2, source_type: 'user_stated', evidence: [r0.record_id] });
  // The seed record is not part of this compile.
  setFlag(db, WATERMARK, String(rowid(db, r0.record_id)));
  appendRecord(db, { session_id: session, role: 'user', source: 'user', content: 'x' });
  let merges = 0;
  const client: ModelClient = {
    async complete(r) {
      if (r.task === 'extract') {
        const id = /^\[(r\d+)\] user\/user:/m.exec(r.user)![1];
        return { candidates: [{ partition: 'user', kind: 'preference', gist: candidate, importance: 2, evidence: [id], source: 'user_stated' }] };
      }
      if (r.task === 'merge') {
        merges++;
        return { relation: 'unrelated' };
      }
      return { profile: 'p' };
    },
  };
  await compile(db, client);
  return merges;
}
const rowid = (db: Db, id: string) => (db.prepare('SELECT rowid AS n FROM records WHERE record_id = ?').get(id) as { n: number }).n;

describe('M-perf-2 lookupQuery', () => {
  test('strips 用户 (substring) and user / users / user\'s (whole words, any case); keeps the rest', () => {
    assert.equal(lookupQuery('用户每周四去攀岩').includes('用户'), false);
    assert.match(lookupQuery('不要给用户推荐有猫的咖啡馆'), /不要给\s*推荐有猫的咖啡馆/);
    assert.doesNotMatch(lookupQuery("The user's sister; USERS like it; user drinks oat lattes"), /\buser/i);
    assert.match(lookupQuery('The user drinks oat lattes'), /drinks oat lattes/);
    assert.match(lookupQuery('The username is mio'), /username/, 'only whole words in English');
    assert.match(lookupQuery('用药提醒'), /用药/);
  });
});

describe('M-perf-2 merge calls', () => {
  const unrelated: [string, string][] = [
    ['用户每周六去攀岩', '用户喝燕麦拿铁'],
    ['用户喝燕麦拿铁', '用户养了一只猫'],
    ['用户每周六去攀岩', '用户在马德里上班'],
    ['The user climbs on Saturdays', 'The user owns a cat named Mochi'],
  ];
  for (const [e, c] of unrelated) {
    test(`unrelated, only the subject marker shared → no merge call: ${c} vs ${e}`, async () => assert.equal(await mergeCalls(e, c), 0));
  }
  const related: [string, string, string][] = [
    ['duplicate', '用户喝咖啡只喝燕麦拿铁', '用户只喝燕麦拿铁，不加糖'],
    ['supplement', '用户每周三去攀岩', '用户的攀岩教练叫老周'],
    ['time update', '用户每周三去攀岩', '用户每周四去攀岩'],
    ['correction', '用户的姐妹 Mira 住在墨尔本', '用户的姐妹 Mira 搬到了 Hobart'],
    ['exception', '用户不吃辣', '用户吃火锅时可以吃辣'],
    ['English duplicate', 'The user drinks oat lattes', 'The user only drinks oat lattes'],
  ];
  for (const [label, e, c] of related) {
    test(`related (${label}) still reaches merge: ${c} vs ${e}`, async () => assert.equal(await mergeCalls(e, c), 1));
  }
});

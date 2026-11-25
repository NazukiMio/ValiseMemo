// M-fix-16: the assistant's own advice must not become a detail of the user's memory (T-smoke-1 run 6).
// RETIRE-1: the clause filter (F2, dropAssistantClauses) is not applied on the batch path and was deleted; its unit
// cases went with it. The batch cases that need it are a documented known gap (skipped with the reason); the
// assistant-origin and forget cases still run. Invented content.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { type Db } from '../../src/store/db.ts';
import { forgetRecords } from '../../src/store/forget.ts';
import { appendRecord } from '../../src/store/records.ts';
import { addFrom, batchCompile, freshStore, type BatchRecordView } from '../helpers.ts';

const KNOWN_GAP = 'known gap: F2 (assistant-advice clause filter) is not applied on the batch path; lab report RETIRE-1, "F2 accepted gap" (BETA-1 known limitations)';

// ---- through the batch compile (RETIRE-1, F2) ----

const say = (db: Db, s: string, content: string, role: 'user' | 'assistant' = 'user') => appendRecord(db, { session_id: s, role, source: role, content });
const U6 = '我最近睡得不好，半夜醒了就睡不着；不吃药，每天睡前做十分钟4-7-8呼吸练习';
const A6 = '记得。你不吃药，睡前做十分钟 4-7-8 呼吸。如果半夜醒了，可以再做一轮。';
const Q = '不吃药，每天睡前做十分钟4-7-8呼吸练习';

function run6() {
  const s = freshStore();
  const u = say(s.db, s.session, U6);
  const a = say(s.db, s.session, A6, 'assistant');
  return { ...s, u, a };
}
const GIST = '用户不吃药，睡前做十分钟4-7-8呼吸，半夜醒了可再做一轮';
const procedure = (records: BatchRecordView[], gist: string, extra: Record<string, unknown> = {}) => addFrom(records, 'p', gist, Q, { kind: 'procedure', importance: 3, ...extra });

describe('M-fix-16 through the batch compile', () => {
  test('run-6 shape, citing both records: the advice clause is dropped and counted; no clause text in the audit log', { skip: KNOWN_GAP }, () => {
    const { db, a } = run6();
    batchCompile(db, ({ records }) => ({ changes: [{ ...procedure(records, GIST), evidence: [
      { record_id: records[0]!.record_id, quote: Q }, { record_id: a.record_id, quote: '如果半夜醒了，可以再做一轮' }] }] }))!;
    const it = db.prepare('SELECT gist, source_type, status FROM items').get() as { gist: string; source_type: string; status: string };
    assert.deepEqual([it.gist, it.source_type], ['用户不吃药，睡前做十分钟4-7-8呼吸', 'user_stated']);
    assert.ok(!JSON.stringify(db.prepare('SELECT * FROM audit_log').all()).includes('再做一轮'), 'no clause text in the audit log');
  });
  test('an assistant record that was shown but not cited counts too', { skip: KNOWN_GAP }, () => {
    const { db } = run6();
    batchCompile(db, ({ records }) => ({ changes: [procedure(records, GIST)] }))!;
    assert.equal((db.prepare('SELECT gist FROM items').get() as { gist: string }).gist, '用户不吃药，睡前做十分钟4-7-8呼吸');
  });
  test('the reason (v1 detail) is guarded too; condition is not touched', { skip: KNOWN_GAP }, () => {
    const { db } = run6();
    batchCompile(db, ({ records }) => ({ changes: [procedure(records, '用户不吃药，睡前做4-7-8呼吸', { reason: '每次十分钟，半夜醒了可再做一轮', condition: '半夜醒了可再做一轮' })] }));
    const it = db.prepare('SELECT detail, condition FROM items').get() as { detail: string; condition: string };
    assert.deepEqual([it.detail, it.condition], ['每次十分钟', '半夜醒了可再做一轮']);
  });
  test('all clauses from the assistant: kept as assistant_inferred, tentative', { skip: KNOWN_GAP }, () => {
    const { db } = run6();
    batchCompile(db, ({ records }) => ({ changes: [procedure(records, '用户半夜醒了可再做一轮')] }))!;
    const it = db.prepare('SELECT gist, source_type, status FROM items').get() as { gist: string; source_type: string; status: string };
    assert.deepEqual([it.gist, it.source_type, it.status], ['用户半夜醒了可再做一轮', 'assistant_inferred', 'tentative']);
  });
  test('a change whose origin is the assistant is untouched', () => {
    const { db, a } = run6();
    batchCompile(db, () => ({ changes: [{ op: 'add', id: 'x', kind: 'procedure', gist: '助手建议半夜醒了可再做一轮', status: 'tentative',
      evidence: [{ record_id: a.record_id, quote: '如果半夜醒了，可以再做一轮' }] }] }));
    assert.deepEqual((db.prepare('SELECT gist FROM items').all() as { gist: string }[]).map((r) => r.gist), ['助手建议半夜醒了可再做一轮']);
  });
  test('forget: of the user record, or of the assistant record, removes the item, 0 bytes', () => {
    // Each record's own words (the other record does not hold them) must be gone from disk.
    for (const [which, marker] of [['u', '就睡不着'], ['a', '可以再做一轮']] as const) {
      const s = run6();
      batchCompile(s.db, ({ records }) => ({ changes: [{ ...procedure(records, GIST), evidence: [
        { record_id: s.u.record_id, quote: Q }, { record_id: s.a.record_id, quote: '如果半夜醒了，可以再做一轮' }] }] }));
      forgetRecords(s.db, [s[which].record_id]);
      const gist = (s.db.prepare('SELECT gist FROM items').get() as { gist: string } | undefined)?.gist;
      assert.ok(gist === undefined || gist === '[pending rewrite]', `${which}: ${gist}`);
      s.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
      let hits = 0;
      for (const f of [s.path, `${s.path}-wal`, `${s.path}-shm`]) if (existsSync(f)) hits += readFileSync(f).includes(Buffer.from(marker, 'utf8')) ? 1 : 0;
      assert.equal(hits, 0);
    }
  });
});

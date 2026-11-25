// M0-fix-3: forgetting (reviews/M0.md H1, H2, H3, M2, M3, M4, M6) and zero-residue on every entry point.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { truncateWal, tx, openStore, nowTs, getFlag, type Db } from '../../src/store/db.ts';
import { forgetRecords, forgetItem, forgetRange, expireRecords } from '../../src/store/forget.ts';
import { saveSnapshot, logInjection, recordFeedback } from '../../src/store/injections.ts';
import { createItem, getItem, discardCandidate, updateItem } from '../../src/store/items.ts';
import { appendRecord, addStaging, closeSession, openSession } from '../../src/store/records.ts';
import { MIGRATIONS } from '../../src/store/schema.ts';
import { freshStore, userSays } from '../helpers.ts';

function count(db: Db, sql: string, ...args: (string | number)[]): number {
  return (db.prepare(sql).get(...args) as { n: number }).n;
}

function onDisk(path: string): string {
  let s = '';
  for (const f of [path, `${path}-wal`, `${path}-shm`]) if (existsSync(f)) s += readFileSync(f).toString('latin1');
  return s;
}

function filler(db: Db, session: string, n = 40): void {
  for (let i = 0; i < n; i++) userSays(db, session, `filler message number ${i} with some padding text`);
}

// ---- H1: retention expiry is not forgetting ----

test('H1: expireRecords deletes records only; core and locked items stay (audit scenario)', () => {
  const { db, session } = freshStore();
  const r = appendRecord(db, { session_id: session, role: 'user', source: 'user', content: '我叫小林，是你的创造者', ts: 500 });
  const core = createItem(db, { partition: 'user', kind: 'fact', gist: '用户叫小林', source_type: 'user_stated', importance: 4, evidence: [r.record_id] });
  const canon = createItem(db, { partition: 'self', kind: 'persona', gist: '我是小林创造的助理', source_type: 'user_stated', locked: true, evidence: [r.record_id] }, 'user');
  const recent = userSays(db, session, '今天天气不错');
  const res = expireRecords(db, 1000, 'compiler');
  assert.equal(res.records, 1);
  assert.equal(res.evidenceDetached, 2);
  assert.ok(getItem(db, core.item_id), 'core item must survive retention');
  assert.ok(getItem(db, canon.item_id), 'locked item must survive retention');
  assert.equal(count(db, 'SELECT count(*) n FROM item_evidence'), 0);
  assert.equal(count(db, 'SELECT count(*) n FROM records WHERE record_id = ?', recent.record_id), 1);
  assert.equal(count(db, 'SELECT count(*) n FROM rewrite_queue'), 0);
});

test('H1/M3: a non-user forget never deletes a locked item; it goes to the user as forget_locked', () => {
  const { db, session } = freshStore();
  const r = appendRecord(db, { session_id: session, role: 'user', source: 'user', content: '你的名字叫阿澄', ts: 500 });
  const canon = createItem(db, { partition: 'self', kind: 'persona', gist: '名字叫阿澄', source_type: 'user_stated', locked: true, evidence: [r.record_id] }, 'user');
  const plain = createItem(db, { partition: 'user', kind: 'fact', gist: '起名的那天', source_type: 'user_stated', evidence: [r.record_id] });
  const res = forgetRange(db, 0, 1000, 'compiler');
  assert.ok(getItem(db, canon.item_id));
  assert.equal(getItem(db, plain.item_id), undefined);
  assert.equal(res.itemsQueuedForUser, 1);
  assert.equal(count(db, "SELECT count(*) n FROM rewrite_queue WHERE item_id = ? AND reason = 'forget_locked'", canon.item_id), 1);
  assert.throws(() => forgetItem(db, canon.item_id, 'compiler'), /locked/);
});

test('M3: a locked item with remaining evidence is queued as forget_locked and the compiler cannot edit it', () => {
  const { db, session } = freshStore();
  const a = userSays(db, session, '你说话要温柔');
  const b = userSays(db, session, '你说话要简洁');
  const canon = createItem(db, { partition: 'self', kind: 'style', gist: '说话温柔简洁', source_type: 'user_stated', locked: true, evidence: [a.record_id, b.record_id] }, 'user');
  forgetRecords(db, [a.record_id]);
  const q = db.prepare('SELECT reason FROM rewrite_queue WHERE item_id = ?').get(canon.item_id) as { reason: string } | undefined;
  assert.equal(q?.reason, 'forget_locked');
  assert.throws(() => updateItem(db, canon.item_id, getItem(db, canon.item_id)!.version, { gist: 'x' }, 'compiler'), /locked/);
});

test('decision 1: user forget deletes a locked item whose evidence is all forgotten', () => {
  const { db, session } = freshStore();
  const a = userSays(db, session, '你以前叫小白');
  const canon = createItem(db, { partition: 'self', kind: 'persona', gist: '以前叫小白', source_type: 'user_stated', locked: true, evidence: [a.record_id] }, 'user');
  forgetRecords(db, [a.record_id], 'user');
  assert.equal(getItem(db, canon.item_id), undefined);
});

test('decision 2: an exception child with no evidence of its own goes with its parent', () => {
  const { db, session } = freshStore();
  const a = userSays(db, session, '周末不想被打扰');
  const parent = createItem(db, { partition: 'user', kind: 'boundary', gist: '周末别打扰', source_type: 'user_stated', evidence: [a.record_id] });
  const child = createItem(db, { partition: 'user', kind: 'boundary', gist: '紧急情况除外', source_type: 'assistant_inferred', parent_id: parent.item_id });
  const res = forgetRecords(db, [a.record_id]);
  assert.equal(res.itemsDeleted, 2);
  assert.equal(getItem(db, child.item_id), undefined);
});

// ---- H2: staging and handoff copies in later injections ----

test('H2a: a directive re-injected in a later turn is dropped; unrelated injections stay', () => {
  const { db, session } = freshStore();
  const MARK = 'DIRECTIVEMARK4417';
  const u1 = userSays(db, session, `以后回答都加上 ${MARK}`);
  const stg = addStaging(db, u1.record_id, `加上 ${MARK}`);
  const u2 = userSays(db, session, '那今天吃什么');
  const later = logInjection(db, { session_id: session, record_id: u2.record_id, rendered: `<directives>加上 ${MARK}</directives>`, staging_ids: [stg], items: [], token_estimate: 5 });
  const u3 = userSays(db, session, '随便聊聊');
  const unrelated = logInjection(db, { session_id: session, record_id: u3.record_id, rendered: '<memory>-</memory>', items: [], token_estimate: 1 });
  const res = forgetRecords(db, [u1.record_id]);
  assert.equal(count(db, 'SELECT count(*) n FROM injections WHERE injection_id = ?', later), 0);
  assert.equal(count(db, 'SELECT count(*) n FROM injections WHERE injection_id = ?', unrelated), 1);
  assert.equal(res.injectionsDropped, 1);
  assert.equal(count(db, 'SELECT count(*) n FROM injections WHERE rendered LIKE ?', `%${MARK}%`), 0);
});

test('H2b: a handoff injected into the next session is dropped', () => {
  const { db, session: a } = freshStore();
  const MARK = 'HANDOFFMARK9921';
  const r = userSays(db, a, `我在写一封给 ${MARK} 的信`);
  closeSession(db, a, 'idle', `进行中：给 ${MARK} 写信`);
  const b = openSession(db);
  const rb = userSays(db, b, '继续');
  const inj = logInjection(db, { session_id: b, record_id: rb.record_id, rendered: `<handoff>给 ${MARK} 写信</handoff>`, handoff_from: a, items: [], token_estimate: 5 });
  forgetRecords(db, [r.record_id]);
  assert.equal(count(db, 'SELECT count(*) n FROM injections WHERE injection_id = ?', inj), 0);
  assert.equal(count(db, 'SELECT count(*) n FROM sessions WHERE handoff LIKE ?', `%${MARK}%`), 0);
});

test('H2: migration v2 adds staging_ids / handoff_from to an existing v1 store', () => {
  const { dir } = freshStore();
  const p = join(dir, 'v1.db');
  const raw = new DatabaseSync(p);
  raw.exec(MIGRATIONS[0]!);
  raw.exec('PRAGMA user_version = 1');
  // an M0-shaped store with history: a session, a record, an injection row
  raw.exec("INSERT INTO sessions (session_id, start_ts, start_tick) VALUES ('ses_v1', 1, 0)");
  raw.exec("INSERT INTO records (record_id, session_id, ts, tick, role, source, trust, content) VALUES ('rec_v1', 'ses_v1', 1, 1, 'user', 'user', 'high', '旧库里的一句话 OLDMARK')");
  raw.exec("INSERT INTO injections (injection_id, session_id, record_id, rendered, item_ids, token_estimate) VALUES ('inj_v1', 'ses_v1', 'rec_v1', '<memory now=\"x\">\n</memory>', '[]', 1)");
  raw.close();
  const db = openStore(p);
  const cols = (db.prepare('PRAGMA table_info(injections)').all() as { name: string }[]).map((c) => c.name);
  assert.ok(cols.includes('staging_ids') && cols.includes('handoff_from'), cols.join(','));
  assert.equal((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, MIGRATIONS.length);
  const row = db.prepare("SELECT staging_ids, handoff_from FROM injections WHERE injection_id = 'inj_v1'").get() as { staging_ids: string; handoff_from: string | null };
  assert.deepEqual({ ...row }, { staging_ids: '[]', handoff_from: null });
  // the migrated row is still found and dropped by forgetting its trigger record
  const res = forgetRecords(db, ['rec_v1']);
  assert.equal(res.injectionsDropped, 1);
  db.close();
});

// ---- H3: audit text of discarded candidates ----

test('H3: create audit keeps metadata only; discard + forget leaves no gist text in audit_log', () => {
  const { db, session } = freshStore();
  const MARK = 'CANDIDATEMARK5150';
  const r = userSays(db, session, `我好像对 ${MARK} 过敏`);
  const c = createItem(db, { partition: 'user', kind: 'fact', gist: `对 ${MARK} 过敏`, detail: MARK, source_type: 'user_stated', status: 'candidate', evidence: [r.record_id] });
  assert.equal(count(db, 'SELECT count(*) n FROM audit_log WHERE after LIKE ?', `%${MARK}%`), 0, 'create audit must not store gist');
  discardCandidate(db, c.item_id);
  assert.equal(count(db, "SELECT count(*) n FROM audit_log WHERE target = ? AND action != 'discard'", c.item_id), 0);
  forgetRecords(db, [r.record_id]);
  assert.equal(count(db, 'SELECT count(*) n FROM audit_log WHERE coalesce(before, \'\') || coalesce(after, \'\') LIKE ?', `%${MARK}%`), 0);
});

// ---- M6: forgetRange covers feedback and audit text in the period ----

test('M6: forgetRange deletes feedback and scrubs audit text in the range; outside the range stays', () => {
  const { db, session } = freshStore();
  const now = nowTs();
  const old = appendRecord(db, { session_id: session, role: 'user', source: 'user', content: '很久以前的事', ts: 1000 });
  const oldFb = recordFeedback(db, { session_id: session, text: '这条反馈很早', ts: 1000 });
  const r = userSays(db, session, '我妈住院了');
  const it = createItem(db, { partition: 'user', kind: 'event', gist: '妈妈住院', source_type: 'user_stated' }, 'user');
  updateItem(db, it.item_id, 1, { gist: '妈妈住院了，在协和' }, 'user');
  const fb = recordFeedback(db, { session_id: session, text: '你忘了我妈住院了', kind: 'forgot' });
  const res = forgetRange(db, now - 60, now + 60);
  assert.equal(res.feedbackDropped, 1);
  assert.equal(count(db, 'SELECT count(*) n FROM feedback WHERE feedback_id = ?', fb.feedback_id), 0);
  assert.equal(count(db, 'SELECT count(*) n FROM feedback WHERE feedback_id = ?', oldFb.feedback_id), 1);
  assert.equal(count(db, 'SELECT count(*) n FROM records WHERE record_id = ?', old.record_id), 1);
  assert.equal(count(db, 'SELECT count(*) n FROM records WHERE record_id = ?', r.record_id), 0);
  assert.equal(count(db, "SELECT count(*) n FROM audit_log WHERE coalesce(before, '') || coalesce(after, '') LIKE '%协和%'"), 0);
  // the user-created item had no evidence in the range, so it stays (only its audit text is scrubbed)
  assert.ok(getItem(db, it.item_id));
});

// ---- M4: WAL truncation, concurrent readers, outer transactions ----

test('M4: a concurrent reader blocks truncation; residueMayRemain is reported and truncateWal clears it later', () => {
  const { db, path, session } = freshStore();
  const MARK = 'READERMARK3141';
  filler(db, session);
  const r = userSays(db, session, `secret ${MARK} story`);
  const reader = new DatabaseSync(path);
  reader.exec('BEGIN');
  reader.prepare('SELECT count(*) FROM records').get();
  const res = forgetRecords(db, [r.record_id]);
  assert.equal(res.residueMayRemain, true);
  assert.equal(getFlag(db, 'wal_truncate_pending'), '1');
  reader.exec('COMMIT');
  reader.close();
  assert.equal(truncateWal(db), true);
  assert.equal(getFlag(db, 'wal_truncate_pending'), undefined);
  assert.ok(!onDisk(path).includes(MARK), 'marker must be gone after the reader releases and truncateWal runs');
});

test('M4: forget inside an outer tx() defers truncation until the outer commit', () => {
  const { db, path, session } = freshStore();
  const MARK = 'OUTERTXMARK2718';
  filler(db, session);
  const r = userSays(db, session, `secret ${MARK} story`);
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  const res = tx(db, () => forgetRecords(db, [r.record_id]));
  assert.equal(res.residueMayRemain, true);
  assert.ok(!onDisk(path).includes(MARK), 'after-commit hook should have truncated the WAL');
  assert.equal(getFlag(db, 'wal_truncate_pending'), undefined);
});

test('M4: a rolled-back outer tx keeps everything', () => {
  const { db, session } = freshStore();
  const r = userSays(db, session, 'keep me');
  assert.throws(() => tx(db, () => { forgetRecords(db, [r.record_id]); throw new Error('abort'); }), /abort/);
  assert.equal(count(db, 'SELECT count(*) n FROM records WHERE record_id = ?', r.record_id), 1);
});

// ---- zero residue on every entry point (Chinese markers, byte-level, no helper checkpoint) ----

function diskHits(path: string, marker: string): number {
  const needle = Buffer.from(marker, 'utf8');
  let n = 0;
  for (const f of [path, `${path}-wal`, `${path}-shm`]) {
    if (!existsSync(f)) continue;
    const buf = readFileSync(f);
    for (let i = buf.indexOf(needle); i !== -1; i = buf.indexOf(needle, i + 1)) n++;
  }
  return n;
}

type Entry = 'forgetRecords' | 'forgetRange' | 'forgetItem' | 'expireRecords';

/** RAW lives only in raw-text copies; ITEM in the derived item and snapshot; FB in the user's feedback. */
function seedEverywhere(db: Db, RAW: string, ITEM: string, FB: string, toolCarriesRaw: boolean) {
  const a = openSession(db);
  filler(db, a);
  const u1 = appendRecord(db, { session_id: a, role: 'user', source: 'user', content: `我跟你说个秘密：${RAW}`, ts: 1000, meta: { note: `元数据${RAW}` } });
  // A separate tool record: only the time-range paths (forgetRange, expireRecords) reach it.
  appendRecord(db, { session_id: a, role: 'tool', source: 'tool:notes', content: toolCarriesRaw ? `工具输出${RAW}` : '工具输出（无关）', ts: 1000, meta: { args: toolCarriesRaw ? `--note ${RAW}` : '--note x' } });
  const stg = addStaging(db, u1.record_id, `记住${RAW}`);
  const it = createItem(db, { partition: 'user', kind: 'event', gist: `说过${ITEM}`, detail: `细节${ITEM}`, condition: `条件${ITEM}`, source_type: 'user_stated', evidence: [u1.record_id] });
  const cand = createItem(db, { partition: 'user', kind: 'fact', gist: `候选${RAW}`, source_type: 'user_stated', status: 'candidate', evidence: [u1.record_id] });
  discardCandidate(db, cand.item_id);
  const snap = saveSnapshot(db, `画像${ITEM}`, [it.item_id], 3);
  const u2 = userSays(db, a, '下一句');
  logInjection(db, { session_id: a, record_id: u2.record_id, snapshot_id: snap, rendered: `<memory now="x">\n<directives>\n- this session: 记住${RAW}\n</directives>\n</memory>`, staging_ids: [stg], items: [{ item_id: it.item_id, score: 1 }], token_estimate: 2 });
  recordFeedback(db, { session_id: a, text: `你忘了${FB}`, ts: 1000 });
  closeSession(db, a, 'idle', `进行中：${RAW}`);
  const b = openSession(db);
  const ub = userSays(db, b, '继续');
  logInjection(db, { session_id: b, record_id: ub.record_id, rendered: `<memory now="x">\n<handoff>\n进行中：${RAW}\n</handoff>\n</memory>`, handoff_from: a, items: [], token_estimate: 2 });
  const keep = userSays(db, b, '我喜欢喝茶');
  const keepItem = createItem(db, { partition: 'user', kind: 'preference', gist: '喜欢喝茶', source_type: 'user_stated', evidence: [keep.record_id] });
  return { u1, it, keep, keepItem };
}

for (const entry of ['forgetRecords', 'forgetRange', 'forgetItem', 'expireRecords'] as Entry[]) {
  test(`zero residue on disk after ${entry} (Chinese markers; content, meta, tool record, staging, candidate audit, injections, handoff, feedback)`, () => {
    const { db, path } = freshStore();
    const RAW = `斑马袋鼬${entry}原话`;
    const ITEM = `斑马袋鼬${entry}条目`;
    const FB = `斑马袋鼬${entry}反馈`;
    const s = seedEverywhere(db, RAW, ITEM, FB, entry === 'forgetRange' || entry === 'expireRecords');
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    assert.ok(diskHits(path, RAW) > 0 && diskHits(path, ITEM) > 0 && diskHits(path, FB) > 0, 'markers should be on disk before');
    const res =
      entry === 'forgetRecords' ? forgetRecords(db, [s.u1.record_id])
      : entry === 'forgetRange' ? forgetRange(db, 500, 1500)
      : entry === 'forgetItem' ? forgetItem(db, s.it.item_id)
      : expireRecords(db, 1500);
    assert.equal(res.residueMayRemain, false);
    // no checkpoint here: the entry point itself must leave nothing behind
    assert.equal(diskHits(path, RAW), 0, `${RAW} still on disk after ${entry}`);
    if (entry === 'expireRecords') {
      // retention keeps the item, its snapshot and the user's feedback by design (05 §5.10, 04 §4.13)
      assert.ok(getItem(db, s.it.item_id));
      assert.ok(diskHits(path, ITEM) > 0);
      assert.ok(diskHits(path, FB) > 0);
    } else {
      assert.equal(diskHits(path, ITEM), 0, `${ITEM} still on disk after ${entry}`);
      assert.equal(diskHits(path, FB), 0, `${FB} still on disk after ${entry} (feedback on a dropped injection)`);
    }
    // must not over-delete
    assert.ok(getItem(db, s.keepItem.item_id));
    assert.equal(count(db, 'SELECT count(*) n FROM records WHERE record_id = ?', s.keep.record_id), 1);
  });
}

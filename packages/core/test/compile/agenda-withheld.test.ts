// AG-3 (user decision 2026-11-29: the same cloud provider already saw it in the experience compile; round 3). The
// agenda pass may read a record that a private memory row cites when some experience batch on a cloud route of the
// same provider sent that record and created that row, unchanged since. Everything else keeps the record withheld:
// another provider, no provider, a local compile, a row the user made private afterwards, sealed. A failed pass
// followed by a new batch still stores the row (late pass). The agenda row is never at a lower level than a memory
// row citing its record. Invented content.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { applyAgendaPass, pendingAgendaRecords, prepareAgendaPass, runAgendaPass } from '../../src/compile/agenda.ts';
import { applyExperienceBatch, prepareExperienceBatch } from '../../src/compile/experience.ts';
import { privacyClass } from '../../src/iam/level.ts';
import { parseLocalDateToNoonTs } from '../../src/retrieve/time.ts';
import type { Db } from '../../src/store/db.ts';
import { updateItem, type ItemRow } from '../../src/store/items.ts';
import { appendRecord } from '../../src/store/records.ts';
import { addFrom, freshStore, type BatchRecordView } from '../helpers.ts';

const TZ = 'UTC';
const cloud = { timezone: TZ, privacy_mode: 'balanced' as const, model_location: 'cloud' as const };
const local = { ...cloud, model_location: 'local' as const };
const P = 'api.example-a.test', Q = 'api.example-b.test';
const ts = (ymd: string) => parseLocalDateToNoonTs(ymd, TZ)!;

const CASES = [
  // The memory row cites a lasting fact (a dated one-off alone is short-lived for the experience compile).
  { lang: 'zh', text: '我一直在看甲状腺的病，12月16号要去医院复查，这事别告诉别人。', plain: '我一直在看甲状腺的病，12月16号要去医院复查。', memQuote: '我一直在看甲状腺的病', memGist: '一直在看甲状腺的病', quote: '12月16号要去医院复查', gist: '去医院复查甲状腺' },
  { lang: 'en', text: 'I have a thyroid follow-up at the hospital on December 16. Please keep this between us.', plain: 'I have a thyroid follow-up at the hospital on December 16.', memQuote: 'I have a thyroid follow-up at the hospital on December 16', memGist: 'Thyroid follow-up at the hospital', quote: 'I have a thyroid follow-up at the hospital on December 16', gist: 'Thyroid follow-up at the hospital' },
] as const;

/** One experience batch on `route` with `provider`, as the product runs it. */
function compile(db: Db, route: typeof cloud | typeof local, provider: string | undefined, reply: (records: BatchRecordView[]) => unknown) {
  const work = prepareExperienceBatch(db, { config: route });
  if (!work) return null;
  const input = JSON.parse(work.request.user) as { records?: BatchRecordView[] };
  return applyExperienceBatch(db, work, reply(input.records ?? []), { ...(provider && { provider }) });
}

/** The experience compile stores the fact as a private (or sealed) health memory row, or with `extra`; `plain` drops the secrecy request. */
function world(c: (typeof CASES)[number], route: typeof cloud | typeof local, provider: string | undefined, extra: Record<string, unknown> = { category: 'health', visibility: 'private' }, plain = false) {
  const { db, session } = freshStore();
  const rec = appendRecord(db, { session_id: session, role: 'user', source: 'user', content: plain ? c.plain : c.text, ts: ts('2026-11-20') });
  compile(db, route, provider, (records) => ({ changes: [addFrom(records, 'm1', c.memGist, c.memQuote, { kind: c.lang === 'zh' ? 'fact' : 'plan', ...extra })] }));
  const mem = db.prepare("SELECT * FROM items WHERE tier = 'memory'").get() as unknown as ItemRow;
  return { db, session, rec, mem };
}
const reaches = (db: Db, rec: { record_id: string }, route: typeof cloud | typeof local, provider?: string) =>
  prepareAgendaPass(db, { config: route, ...(provider && { provider }) })?.records.some((r) => r.record_id === rec.record_id) ?? false;
const add = (c: (typeof CASES)[number], rec: { record_id: string }) => ({ agenda: [{ id: 'a1', op: 'add', kind: 'plan', gist: c.gist,
  anchor_phrase: c.lang === 'zh' ? '12月16号' : 'December 16', direction: 'future', evidence: [{ record_id: rec.record_id, quote: c.quote }] }] });

for (const c of CASES) {
  test(`withheld (${c.lang}): the same batch on the same cloud provider sends the record; the row is private with the category`, () => {
    const { db, rec, mem } = world(c, cloud, P);
    assert.equal(mem.visibility, 'private');
    const page = prepareAgendaPass(db, { config: cloud, provider: P });
    const shown = page?.records.find((r) => r.record_id === rec.record_id);
    assert.ok(shown, 'the record is in the agenda request');
    assert.equal(shown!.private_source, true, 'marked private for the model');
    // The reply gives no category and no visibility: the row still ends private and health.
    applyAgendaPass(db, page!, add(c, rec));
    const row = db.prepare("SELECT * FROM items WHERE tier = 'agenda'").get() as unknown as ItemRow;
    assert.equal(row.visibility, 'private');
    assert.equal(row.category, 'health');
  });

  test(`withheld (${c.lang}): another provider, no provider, or a local compile keeps the record withheld`, () => {
    const a = world(c, cloud, P);
    assert.equal(reaches(a.db, a.rec, cloud, Q), false, 'another provider');
    assert.equal(reaches(a.db, a.rec, cloud), false, 'no provider on the agenda route');
    const b = world(c, cloud, undefined);
    assert.equal(reaches(b.db, b.rec, cloud, P), false, 'no provider on the compile route');
    const d = world(c, local, undefined);
    assert.equal(reaches(d.db, d.rec, cloud, P), false, 'local compile');
  });

  test(`withheld (${c.lang}): an earlier batch of the same provider still allows the record after a later batch`, () => {
    const { db, session, rec } = world(c, cloud, P);
    appendRecord(db, { session_id: session, role: 'user', source: 'user', content: c.lang === 'zh' ? '我最近在学做面包。' : 'I have been learning to bake bread.', ts: ts('2026-11-21') });
    compile(db, cloud, Q, () => ({ changes: [] }));
    assert.equal(reaches(db, rec, cloud, P), true, 'the earlier batch of P sent it');
    assert.equal(reaches(db, rec, cloud, Q), false, 'Q never saw it');
  });

  test(`withheld (${c.lang}): a failed agenda pass, then a new batch: the retry still stores the private row (late pass)`, async () => {
    const { db, session, rec } = world(c, cloud, P);
    const failed = await runAgendaPass(db, { location: 'cloud', strict: false, provider: P }, async () => { throw new Error('ECONNRESET'); }, { config: cloud });
    assert.notEqual(failed.state, 'ok');
    appendRecord(db, { session_id: session, role: 'user', source: 'user', content: c.lang === 'zh' ? '我最近在学做面包。' : 'I have been learning to bake bread.', ts: ts('2026-11-21') });
    compile(db, cloud, P, () => ({ changes: [] }));
    const seen: string[] = [];
    await runAgendaPass(db, { location: 'cloud', strict: false, provider: P }, async (req) => {
      seen.push(req.user);
      return { reply: add(c, rec) };
    }, { config: cloud });
    assert.ok(seen.join('').includes(c.lang === 'zh' ? '甲状腺' : 'thyroid'), 'the record reaches the retry');
    const row = db.prepare("SELECT * FROM items WHERE tier = 'agenda'").get() as unknown as ItemRow | undefined;
    assert.equal(row?.visibility, 'private');
    assert.equal(pendingAgendaRecords(db), 0);
  });

  test(`withheld (${c.lang}): a row the user made private after the compile keeps the record withheld`, () => {
    const { db, rec, mem } = world(c, cloud, P, {}, true);
    assert.equal(mem.visibility, 'open');
    updateItem(db, mem.item_id, mem.version, { visibility: 'private' }, 'user');
    assert.equal(reaches(db, rec, cloud, P), false);
  });

  test(`withheld (${c.lang}): a sealed memory row keeps the record withheld on every route`, () => {
    const { db, rec } = world(c, cloud, P, { category: 'health', visibility: 'sealed' });
    assert.equal(reaches(db, rec, cloud, P), false);
    assert.equal(reaches(db, rec, local), false);
  });

  test(`N1 (${c.lang}): an agenda row is never at a lower level than an open memory row citing its record`, () => {
    const { db, rec, mem } = world(c, cloud, P, { category: 'others' }, true);
    assert.equal(privacyClass(mem), 'c2');
    const page = prepareAgendaPass(db, { config: cloud, provider: P })!;
    applyAgendaPass(db, page, add(c, rec));
    const row = db.prepare("SELECT * FROM items WHERE tier = 'agenda'").get() as unknown as ItemRow;
    assert.equal(row.category, 'others');
    assert.ok(privacyClass(row) >= privacyClass(mem), `${privacyClass(row)} < ${privacyClass(mem)}`);
  });
}

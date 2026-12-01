// AG-3 rounds 5–6: the round-4 and final reviews' AG-3 findings as product tests. The cloud proof counts every private
// row citing the record, notebook rows included (repro 46). A replay only narrows the first delivery, so a dm retry of
// a shared turn never reveals a private row (repro 63; round 6), even after later turns and new rows (final :136). A
// delivered schedule line or private row marks the turn so the reply stays out of shared handoffs (repro 72); the mark
// follows what survives the final budget (final :157). A replay never writes back to the stored injection
// (final :168). Invented content, zh and en.
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { prepareAgendaPass } from '../../src/compile/agenda.ts';
import { applyExperienceBatch, prepareExperienceBatch } from '../../src/compile/experience.ts';
import { forgetToNotebook } from '../../src/control/notebook.ts';
import { MemoryService, type TurnUserInput } from '../../src/service/api.ts';
import type { Db } from '../../src/store/db.ts';
import { createItem } from '../../src/store/items.ts';
import { appendRecord, openSession, type RecordRow } from '../../src/store/records.ts';
import { freshStore } from '../helpers.ts';

const NOW = Date.UTC(2026, 10, 29, 12) / 1000;
const DAY = 86_400;
const CLOUD = { model_location: 'cloud' as const, privacy_mode: 'balanced' as const, timezone: 'UTC' };
const P = 'api.example-a.test';
const HEAD = '# Schedule\n\n## Recurring\n\n| ID | Arrangement | Day | Time | From | Through | Receipt |\n| --- | --- | --- | --- | --- | --- | --- |\n';
const MID = '\n## Date overrides\n\n| ID | Original date | Date | Time | Status | Receipt |\n| --- | --- | --- | --- | --- | --- |\n\n## History\n\n| At | Record | Receipt | Operation | ID | Original date | Before | After |\n| --- | --- | --- | --- | --- | --- | --- | --- |\n\n## Dated events\n\n| ID | Arrangement | Date | Time | Receipt |\n| --- | --- | --- | --- | --- |\n';

const L10N = [
  { lang: 'zh', text: '我一直在看心理医生，最近还在吃安眠药。', mem: '我一直在看心理医生', second: '最近还在吃安眠药',
    ask: '下周有什么安排？', priv: '去做心理咨询', open: '去广场散步', appt: '看紫藤牙医', apptReply: '下一步：确认看紫藤牙医。', cont: '继续' },
  { lang: 'en', text: 'I have been seeing a therapist. I also take sleeping pills lately.', mem: 'I have been seeing a therapist', second: 'I also take sleeping pills lately',
    ask: 'What are my plans next week?', priv: 'Orchid workshop', open: 'Town square walk', appt: 'Violet appointment', apptReply: 'Next: confirm the Violet appointment.', cont: 'continue' },
] as const;

function service(db: Db, schedulePath?: string) {
  const svc = new MemoryService(db, { timezone: 'UTC', compile: { agenda: true } }, {}, schedulePath ? { schedulePath } : {});
  const session_id = svc.sessionOpen({ agent: 'hermes', host_session_id: 'a', now: NOW }).session_id;
  const turn = (text: string, occasion: 'dm' | 'shared', extra: Partial<TurnUserInput> = {}) => svc.turnUser({ session_id, text, occasion, now: NOW, ...extra });
  const lastAssistant = () => db.prepare("SELECT * FROM records WHERE source = 'assistant' ORDER BY rowid DESC LIMIT 1").get() as unknown as RecordRow;
  return { svc, session_id, turn, lastAssistant };
}
const agendaRow = (db: Db, evidence: string, gist: string, visibility: 'open' | 'private') => createItem(db, {
  partition: 'user', kind: 'plan', gist, tier: 'agenda', status: 'confirmed', source_type: 'user_stated', importance: 2, visibility,
  ...(visibility === 'private' && { category: 'health' as const }), occurs_from_ts: NOW + 2 * DAY, occurs_to_ts: NOW + 2 * DAY, occurs_precision: 'day', evidence: [evidence],
});

for (const L of L10N) {
  test(`proof (${L.lang}): a private row the proving batch never saw keeps the record withheld, even in the notebook`, () => {
    const { db } = freshStore();
    const s = openSession(db, 'seed', NOW - 6 * DAY);
    const rec = appendRecord(db, { session_id: s, role: 'user', source: 'user', content: L.text, ts: NOW - 5 * DAY });
    const created = applyExperienceBatch(db, prepareExperienceBatch(db, { config: CLOUD })!, { changes: [{ id: 'm', op: 'add', kind: 'fact',
      status: 'confirmed', gist: L.mem, visibility: 'private', category: 'health', evidence: [{ record_id: rec.record_id, quote: L.mem }] }] }, { provider: P }).created;
    assert.equal(created.length, 1);
    const reaches = () => prepareAgendaPass(db, { config: CLOUD, provider: P })?.records.some((r) => r.record_id === rec.record_id) ?? false;
    assert.equal(reaches(), true, 'the proving batch created the only private row');
    const extra = createItem(db, { partition: 'user', kind: 'fact', gist: L.second, status: 'confirmed', source_type: 'user_stated', importance: 2,
      visibility: 'private', category: 'health', evidence: [rec.record_id] });
    assert.equal(reaches(), false, 'a second private row the batch never saw');
    assert.ok(forgetToNotebook(db, extra.item_id));
    assert.equal(reaches(), false, 'still withheld after the second row moves to the notebook');
  });

  test(`replay (${L.lang}): a dm retry of a shared turn never reveals a private row, even after later turns and new rows`, () => {
    const { db } = freshStore();
    const w = service(db);
    w.turn(L.text, 'dm');
    const rec = db.prepare("SELECT record_id FROM records WHERE source = 'user' ORDER BY rowid DESC LIMIT 1").get() as { record_id: string };
    agendaRow(db, rec.record_id, L.priv, 'private');
    agendaRow(db, rec.record_id, L.open, 'open');
    const first = w.turn(L.ask, 'shared', { host_message_id: 'm' }).context;
    assert.ok(first.includes(L.open) && !first.includes(L.priv), first);
    const replay = w.turn(L.ask, 'dm', { host_message_id: 'm' }).context;
    assert.ok(replay.includes(L.open) && !replay.includes(L.priv), replay);
    // Delayed: another turn, a new private row, then the same retry (final review :136).
    w.turn(L.cont, 'shared');
    agendaRow(db, rec.record_id, `${L.priv}2`, 'private');
    const late = w.turn(L.ask, 'dm', { host_message_id: 'm' }).context;
    assert.ok(late.includes(L.open) && !late.includes(L.priv), late);
    const original = db.prepare("SELECT meta FROM records WHERE record_id = (SELECT record_id FROM host_messages WHERE host_message_id = 'm')").get() as { meta: string | null };
    assert.notEqual(JSON.parse(original.meta ?? '{}').experience_private_injected, 1, 'nothing private was delivered');
  });

  test(`schedule mark (${L.lang}): a dm answer naming a schedule-only appointment is never repeated in a shared handoff`, () => {
    const { db, dir } = freshStore();
    const schedulePath = join(dir, 'schedule.md');
    writeFileSync(schedulePath, HEAD + MID + `| violet | ${L.appt} | 2026-12-03 | 15:00 | |\n`);
    const w = service(db, schedulePath);
    assert.ok(w.turn(L.ask, 'dm').context.includes(L.appt));
    w.svc.turnAssistant({ session_id: w.session_id, text: L.apptReply, now: NOW + 1 });
    const out = w.turn(L.cont, 'shared', { context_tokens: 99_999, context_window: 100_000, now: NOW + 2 }).context;
    assert.ok(!out.includes(L.appt), out);
    // The mark is only set when something private was shown: a shared turn with open rows only is not marked.
    const marked = (db.prepare("SELECT count(*) n FROM records WHERE json_extract(meta, '$.experience_private_injected') = 1").get() as { n: number }).n;
    assert.equal(marked, 1);
  });

  test(`no mark (${L.lang}): a turn that shows only open rows, on either occasion, is not marked`, () => {
    const { db } = freshStore();
    const w = service(db);
    w.turn(L.text, 'dm');
    const rec = db.prepare("SELECT record_id FROM records WHERE source = 'user' ORDER BY rowid DESC LIMIT 1").get() as { record_id: string };
    agendaRow(db, rec.record_id, L.open, 'open');
    for (const occasion of ['shared', 'dm'] as const) assert.ok(w.turn(L.ask, occasion).context.includes(L.open));
    const marked = (db.prepare("SELECT count(*) n FROM records WHERE json_extract(meta, '$.experience_private_injected') = 1").get() as { n: number }).n;
    assert.equal(marked, 0);
  });
}

for (const L of L10N) {
  for (const budgets of [{ turn_tokens: 0 }, { max_chars: 100 }]) {
    test(`mark (${L.lang}, ${JSON.stringify(budgets)}): a schedule line cut by the final budget does not mark the turn`, () => {
      const { db, dir } = freshStore();
      const schedulePath = join(dir, 'schedule.md');
      writeFileSync(schedulePath, HEAD + MID + `| violet | ${L.appt} | 2026-12-03 | 15:00 | |\n`);
      const svc = new MemoryService(db, { timezone: 'UTC', compile: { agenda: true }, budgets }, {}, { schedulePath });
      const session_id = svc.sessionOpen({ agent: 'hermes', host_session_id: 'a', now: NOW }).session_id;
      assert.ok(!svc.turnUser({ session_id, text: L.ask, now: NOW, occasion: 'dm' }).context.includes(L.appt));
      svc.turnAssistant({ session_id, text: L.lang === 'zh' ? '公开的草稿我写完了。' : 'I finished the public draft.', now: NOW + 1 });
      const reply = db.prepare("SELECT record_id FROM records WHERE source = 'assistant' ORDER BY rowid DESC LIMIT 1").get() as { record_id: string };
      assert.ok(prepareExperienceBatch(db, { config: CLOUD })?.records.some((r) => r.record_id === reply.record_id), 'the public reply stays eligible');
    });
  }

  test(`read-only replay (${L.lang}): a capped dm retry never rewrites the stored shared delivery`, () => {
    const setup = (budgets: Record<string, number>) => {
      const { db } = freshStore();
      const svc = new MemoryService(db, { timezone: 'UTC', compile: { agenda: true }, budgets });
      const session_id = svc.sessionOpen({ agent: 'hermes', host_session_id: 'a', now: NOW }).session_id;
      const turn = (occasion: 'dm' | 'shared', extra: Partial<TurnUserInput> = {}) => svc.turnUser({ session_id, text: L.ask, now: NOW, occasion, ...extra });
      svc.turnUser({ session_id, text: L.text, now: NOW, occasion: 'dm' });
      const rec = db.prepare("SELECT record_id FROM records WHERE source = 'user' ORDER BY rowid DESC LIMIT 1").get() as { record_id: string };
      agendaRow(db, rec.record_id, L.open, 'open');
      return { db, turn, rec };
    };
    const cap = setup({}).turn('shared').context.length;
    const w = setup({ max_chars: cap });
    const msg = { host_message_id: 'capped' };
    const original = w.turn('shared', msg).context;
    assert.ok(original.includes(L.open), original);
    agendaRow(w.db, w.rec.record_id, L.priv, 'private');
    w.turn('dm', msg);
    assert.equal(w.turn('shared', msg).context, original, 'the stored delivery is unchanged');
  });
}

// AG-3 round 4: the independent review's repros as product tests. Every read path of the agenda and the schedule
// follows the same rule (roles see nothing; shared sees c1 only; sealed is never raised): replay, memory_view, the
// schedule tool, rows whose source is sealed later, cloud retries, notebook-forgotten sealed items, the legacy policy,
// and schedule entries on a `when` question. Invented content, zh and en.
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { applyAgendaPass, prepareAgendaPass, runAgendaPass } from '../../src/compile/agenda.ts';
import { applyExperienceBatch, prepareExperienceBatch } from '../../src/compile/experience.ts';
import { forgetToNotebook } from '../../src/control/notebook.ts';
import { detectTimeCue } from '../../src/retrieve/time-cues.ts';
import { MemoryService, type TurnUserInput } from '../../src/service/api.ts';
import type { ServiceConfig } from '../../src/service/config.ts';
import type { Db } from '../../src/store/db.ts';
import { createItem, updateItem, type ItemRow } from '../../src/store/items.ts';
import { appendRecord, openSession } from '../../src/store/records.ts';
import { freshStore } from '../helpers.ts';

const NOW = Date.UTC(2026, 10, 29, 12) / 1000; // 2026-11-29 Sun, UTC
const DAY = 86_400;
const HEAD = '# Schedule\n\n## Recurring\n\n| ID | Arrangement | Day | Time | From | Through | Receipt |\n| --- | --- | --- | --- | --- | --- | --- |\n';
const MID = '\n## Date overrides\n\n| ID | Original date | Date | Time | Status | Receipt |\n| --- | --- | --- | --- | --- | --- |\n\n## History\n\n| At | Record | Receipt | Operation | ID | Original date | Before | After |\n| --- | --- | --- | --- | --- | --- | --- | --- |\n\n## Dated events\n\n| ID | Arrangement | Date | Time | Receipt |\n| --- | --- | --- | --- | --- |\n';

const LANGS = [
  { lang: 'zh', ask: '下周有什么安排？', her: '她下周有什么安排？', priv: '去做心理咨询', open: '去图书馆散步', appt: '看紫藤牙医', when: '看紫藤牙医是什么时候？' },
  { lang: 'en', ask: 'What are my plans next week?', her: 'What are her plans next week?', priv: 'Orchid consultation', open: 'Open library walk', appt: 'Violet appointment', when: 'When is my Violet appointment?' },
] as const;
type Lang = (typeof LANGS)[number];

/** A private and an open timeline row on 2026-12-01 and a schedule-only appointment on 2026-12-03. */
function world(L: Lang, cfg: ServiceConfig = {}) {
  const { db, dir } = freshStore();
  const s = openSession(db, 'seed', NOW - 6 * DAY);
  const add = (gist: string, visibility: 'open' | 'private', category?: 'health') => createItem(db, {
    partition: 'user', kind: 'plan', gist, tier: 'agenda', status: 'confirmed', source_type: 'user_stated', importance: 2, visibility,
    ...(category && { category }), occurs_from_ts: NOW + 2 * DAY, occurs_to_ts: NOW + 2 * DAY, occurs_precision: 'day',
    evidence: [appendRecord(db, { session_id: s, role: 'user', source: 'user', content: gist, ts: NOW - 5 * DAY }).record_id],
  });
  add(L.priv, 'private', 'health');
  add(L.open, 'open');
  const schedulePath = join(dir, 'schedule.md');
  writeFileSync(schedulePath, HEAD + MID + `| violet | ${L.appt} | 2026-12-03 | 15:00 | |\n`);
  const service = new MemoryService(db, { timezone: 'UTC', compile: { agenda: true }, ...cfg }, {}, { schedulePath });
  const open = (host = 'a') => service.sessionOpen({ agent: 'hermes', host_session_id: host, now }).session_id;
  const now = NOW;
  const handle = open();
  const turn = (occasion: unknown, extra: Partial<TurnUserInput> = {}) =>
    service.turnUser({ session_id: handle, text: L.ask, now, ...(occasion !== undefined && { occasion: occasion as 'dm' }), ...extra }).context;
  const shown = (context: string) => [L.priv, L.appt].filter((t) => context.includes(t));
  const role = (r: 'external' | 'worker') => { (service as unknown as { cfg: ServiceConfig }).cfg.agents = { hermes: { role: r } }; };
  return { db, service, handle, open, turn, shown, role };
}

for (const L of LANGS) {
  test(`replay (${L.lang}): a retried host message never reuses the dm agenda under another occasion, session or role`, () => {
    const w = world(L);
    const m = { host_message_id: 'msg-7' };
    assert.deepEqual(w.shown(w.turn('dm', m)), [L.priv, L.appt]);
    for (const occasion of [undefined, null, 'DM', {}, 'shared']) assert.deepEqual(w.shown(w.turn(occasion, m)), [], String(occasion));
    assert.deepEqual(w.shown(w.turn('shared', { ...m, session_id: w.open('other') })), [], 'another session');
    // An unchanged retry scans again and gets the same lines.
    assert.deepEqual(w.shown(w.turn('dm', m)), [L.priv, L.appt]);
    w.role('external');
    assert.equal(w.turn('dm', m), '', 'a principal that differs from the stored one never replays');
  });

  test(`replay (${L.lang}): a turn stored before the principal column (NULL) never replays`, () => {
    const w = world(L);
    const m = { host_message_id: 'msg-8' };
    assert.ok(w.turn('dm', m).includes(L.priv));
    w.db.exec('UPDATE v2_turns SET principal = NULL');
    assert.equal(w.turn('dm', m), '');
    w.role('external');
    assert.equal(w.turn('dm', m), '');
  });

  test(`memory_view (${L.lang}): <agenda> never comes back, on the current or previous turn, to main or a worker`, () => {
    const w = world(L);
    w.turn('dm');
    const current = w.service.control({ session_id: w.handle, name: 'memory_view', args: {} }) as { memory?: string };
    assert.deepEqual(w.shown(current.memory ?? ''), []);
    w.turn('shared');
    const previous = w.service.view('hermes', undefined, { turn: 'previous' }) as { memory?: string };
    assert.deepEqual(w.shown(previous.memory ?? ''), []);
    w.role('worker');
    const asWorker = w.service.control({ session_id: w.handle, name: 'memory_view', args: { turn: 'previous' } }) as { memory?: string };
    assert.deepEqual(w.shown(asWorker.memory ?? ''), []);
  });

  test(`schedule tool (${L.lang}): reads only for main in dm; shared gets none; roles are denied`, () => {
    const w = world(L);
    const list = (occasion?: 'dm' | 'shared') => w.service.control({ session_id: w.handle, name: 'schedule', ...(occasion && { occasion }),
      args: { action: 'list', date: '2026-12-03', through: '2026-12-03' } }) as { status: string; entries?: { title: string }[] };
    w.turn('dm');
    assert.ok(list('dm').entries?.some((e) => e.title === L.appt), JSON.stringify(list('dm')));
    w.turn('shared');
    for (const occasion of ['shared', undefined] as const) assert.ok(!JSON.stringify(list(occasion)).includes(L.appt), String(occasion));
    w.role('external');
    w.turn('dm');
    assert.equal(list('dm').status, 'denied');
  });

  test(`legacy policy (${L.lang}): in dm the occasion decides, not the wording`, () => {
    const w = world(L, { privacy: { main_policy: 'legacy' } });
    for (const text of [L.ask, L.her]) {
      const context = w.turn('dm', { text });
      assert.ok(context.includes(L.priv) && context.includes(L.open), `${text}: ${context}`);
    }
  });

  test(`when cue (${L.lang}): a schedule-only appointment matches by topic in dm, never in shared`, () => {
    const w = world(L);
    assert.equal(detectTimeCue(L.when, NOW, 'UTC').kind, 'when');
    assert.ok(w.turn('dm', { text: L.when }).includes(L.appt));
    assert.ok(!w.turn('shared', { text: L.when }).includes(L.appt));
  });
}

// ---- compile side: sealing after the fact, retries, the notebook ----

const CLOUD = { model_location: 'cloud' as const, privacy_mode: 'balanced' as const, timezone: 'UTC' };
const P = 'api.example-a.test', Q = 'api.example-b.test';
const PHRASES = [
  // The memory row cites a lasting fact (the experience compile skips a dated one-off alone as temporary).
  { lang: 'zh', text: '我一直在看心理医生，12月1号要去做心理咨询。', mem: '我一直在看心理医生', phrase: '12月1号要去做心理咨询', other: '图书馆来了新书。', ask: '下周有什么安排？' },
  { lang: 'en', text: 'My orchid consultation is on December 1.', mem: 'My orchid consultation is on December 1', phrase: 'My orchid consultation is on December 1', other: 'The library has new books.', ask: 'What are my plans next week?' },
] as const;

/** One record compiled on the cloud route of P into a memory row (visibility `vis`). */
function compiled(T: (typeof PHRASES)[number], vis: 'open' | 'private' | 'sealed', location: 'cloud' | 'local' = 'cloud') {
  const { db } = freshStore();
  const s = openSession(db, 'seed', NOW - 6 * DAY);
  const rec = appendRecord(db, { session_id: s, role: 'user', source: 'user', content: T.text, ts: NOW - 5 * DAY });
  const batch = prepareExperienceBatch(db, { config: { ...CLOUD, model_location: location } })!;
  const created = applyExperienceBatch(db, batch, { changes: [{ id: 'm', op: 'add', kind: 'plan', status: 'confirmed', gist: T.mem,
    visibility: vis, ...(vis !== 'open' && { category: 'health' }), evidence: [{ record_id: rec.record_id, quote: T.mem }] }] }, { provider: P }).created;
  assert.equal(created.length, 1);
  const item = db.prepare('SELECT * FROM items WHERE item_id = ?').get(created[0]!) as unknown as ItemRow;
  return { db, s, rec, item };
}
const entry = (T: (typeof PHRASES)[number], record_id: string) => ({ id: 'a', op: 'add', kind: 'plan', gist: T.phrase,
  anchor_phrase: T.lang === 'zh' ? '12月1号' : 'December 1', direction: 'future', evidence: [{ record_id, quote: T.phrase }] });
const render = (db: Db, text: string, occasion: 'dm' | 'shared') => {
  const service = new MemoryService(db, { timezone: 'UTC', compile: { agenda: true } });
  const session = service.sessionOpen({ agent: 'hermes', host_session_id: `r-${occasion}`, now: NOW }).session_id;
  return service.turnUser({ session_id: session, text, now: NOW, occasion }).context;
};

for (const T of PHRASES) {
  test(`sealed later (${T.lang}): the agenda copy is withheld from every render and from another provider's supply`, () => {
    const w = compiled(T, 'open');
    assert.equal(applyAgendaPass(w.db, prepareAgendaPass(w.db, { config: CLOUD, provider: P })!, { agenda: [entry(T, w.rec.record_id)] }).created.length, 1);
    assert.ok(render(w.db, T.ask, 'shared').includes(T.phrase), 'open and c1 before sealing');
    updateItem(w.db, w.item.item_id, 1, { visibility: 'sealed' }, 'user');
    for (const occasion of ['shared', 'dm'] as const) assert.ok(!render(w.db, T.ask, occasion).includes(T.phrase), occasion);
    appendRecord(w.db, { session_id: w.s, role: 'user', source: 'user', content: T.other, ts: NOW - 4 * DAY });
    applyExperienceBatch(w.db, prepareExperienceBatch(w.db, { config: CLOUD })!, { changes: [] }, { provider: Q });
    const page = prepareAgendaPass(w.db, { config: CLOUD, provider: Q });
    assert.ok(page, 'the new record makes a page');
    assert.ok(!page!.records.some((r) => r.text.includes(T.phrase)) && !page!.agendaSupply.some((a) => a.gist === T.phrase));
  });

  test(`retry (${T.lang}): a record sealed while the first call is out is not resent; the page waits`, async () => {
    const w = compiled(T, 'private');
    let calls = 0;
    let resent = false;
    const r = await runAgendaPass(w.db, { location: 'cloud', strict: false, provider: P }, async (req) => {
      if (calls++ === 0) {
        assert.ok(req.user.includes(T.phrase));
        updateItem(w.db, w.item.item_id, 1, { visibility: 'sealed' }, 'user');
        throw new SyntaxError('invalid JSON');
      }
      resent = req.user.includes(T.phrase);
      return { reply: { agenda: [] } };
    }, { config: CLOUD, maxCalls: 1 });
    assert.equal(resent, false);
    assert.equal(calls, 1, 'the retry is not sent once the page changed');
    assert.notEqual(r.state, 'ok');
  });

  test(`notebook (${T.lang}): a sealed item forgotten to the notebook keeps its record withheld`, () => {
    const w = compiled(T, 'sealed', 'local');
    const has = () => prepareAgendaPass(w.db, { config: CLOUD, provider: P })?.records.some((r) => r.record_id === w.rec.record_id) ?? false;
    assert.equal(has(), false);
    assert.ok(forgetToNotebook(w.db, w.item.item_id));
    assert.equal(has(), false);
  });
}

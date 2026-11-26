// USE-1: the use pass with a stub model. Invented text only.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MemoryService } from '../../src/service/api.ts';
import { type Db } from '../../src/store/db.ts';
import { createItem, getItem, type ItemRow } from '../../src/store/items.ts';
import { appendRecord, openSession } from '../../src/store/records.ts';
import { getFlag, setFlag } from '../../src/store/db.ts';
import { WATERMARK } from '../../src/compile/watermark.ts';
import { runUsePass, USE_PROMPT_HASH, USE_WATERMARK, type UsePassResult } from '../../src/compile/use.ts';
import type { CueCaller } from '../../src/compile/cues.ts';
import { freshStore } from '../helpers.ts';

const NOW = 1_790_000_000;
const CLOUD = { location: 'cloud' as const };
const LOCAL = { location: 'local' as const };

function item(db: Db, gist: string, opts: { visibility?: ItemRow['visibility']; category?: 'health'; importance?: 1 | 2 | 3 | 4 } = {}): ItemRow {
  const s = openSession(db, 'seed', NOW - 100);
  const rec = appendRecord(db, { session_id: s, role: 'user', source: 'user', content: gist, ts: NOW - 100 });
  return createItem(db, { partition: 'user', kind: 'fact', gist, source_type: 'user_stated', status: 'confirmed', importance: opts.importance ?? 4,
    visibility: opts.visibility ?? 'open', evidence: [rec.record_id], ...(opts.category && { category: opts.category }) });
}

function setup() {
  const { db } = freshStore();
  const shellfish = item(db, 'Allergic to shellfish');
  const sertraline = item(db, 'Takes sertraline every morning', { visibility: 'private', category: 'health' });
  const svc = new MemoryService(db, {}, {});
  const open = svc.sessionOpen({ agent: 'claude-code', host_session_id: 'h1', now: NOW });
  const turn = (text: string, reply: string, at: number) => {
    svc.turnUser({ session_id: open.session_id, text, now: NOW + at });
    svc.turnAssistant({ session_id: open.session_id, text: reply, now: NOW + at + 5 });
  };
  const compiled = () => setFlag(db, WATERMARK, String((db.prepare('SELECT max(rowid) n FROM records').get() as { n: number }).n));
  return { db, shellfish, sertraline, turn, compiled };
}

type Body = { turns: { turn: number; user: string; reply: string; items: { n: number; gist: string }[] }[] };
/** A stub that returns, per turn, the numbers of items whose gist matches `pick`, plus `extra` raw numbers. */
function stub(pick: (gist: string) => boolean, extra: number[] = [], seen: Body[] = []): CueCaller {
  return async (req) => {
    const body = JSON.parse(req.user) as Body;
    seen.push(body);
    return { reply: { turns: body.turns.map((t) => ({ turn: t.turn, used: [...t.items.filter((i) => pick(i.gist)).map((i) => i.n), ...extra] })) } };
  };
}

const audits = (db: Db) => db.prepare("SELECT target, after FROM audit_log WHERE action = 'compile_use'").all() as { target: string; after: string }[];

test('an injected item the reply relied on is credited once, with a content-free audit row', async () => {
  const { db, shellfish, turn, compiled } = setup();
  turn('Any lunch ideas near the office?', 'Try the noodle bar; I left the seafood place off the list.', 10);
  compiled();
  const r = await runUsePass(db, CLOUD, stub((g) => g.includes('shellfish')));
  assert.equal(r.state, 'ok');
  assert.equal(r.calls, 1);
  assert.equal(getItem(db, shellfish.item_id)!.use_count, 1);
  const rows = audits(db);
  assert.equal(rows.length, 1);
  const after = JSON.parse(rows[0]!.after) as Record<string, unknown>;
  assert.equal(after.source, 'profile');
  assert.equal(after.prompt_hash, USE_PROMPT_HASH);
  assert.ok(!rows[0]!.after.includes('shellfish'), 'no item text in the audit');
  assert.equal(Number(getFlag(db, USE_WATERMARK)), Number(getFlag(db, WATERMARK)));
});

test('a number that was not sent for the turn is rejected and counted; nothing else is credited', async () => {
  const { db, shellfish, turn, compiled } = setup();
  const other = item(db, 'Prefers window seats on trains', { importance: 1 });
  turn('Any lunch ideas?', 'The noodle bar is close.', 10);
  compiled();
  const r = await runUsePass(db, CLOUD, stub(() => false, [99, 0]));
  assert.equal(r.state, 'ok');
  assert.equal(r.dropped.invalid, 2);
  assert.equal(r.credited, 0);
  assert.equal(getItem(db, shellfish.item_id)!.use_count, 0);
  assert.equal(getItem(db, other.item_id)!.use_count, 0);
});

test('a private care item is never sent on a cloud route; on a local route it is sent and can be credited', async () => {
  const cloud = setup();
  cloud.turn('How do I sleep better?', 'Keep the same bedtime; take your morning medicine as usual.', 10);
  cloud.compiled();
  const seen: Body[] = [];
  const r = await runUsePass(cloud.db, CLOUD, stub(() => true, [], seen));
  assert.ok(r.skipped.private >= 1);
  assert.ok(!JSON.stringify(seen).includes('sertraline'), 'private gist never sent to the cloud route');
  assert.equal(getItem(cloud.db, cloud.sertraline.item_id)!.use_count, 0);

  const local = setup();
  local.turn('How do I sleep better?', 'Keep the same bedtime; take your morning medicine as usual.', 10);
  local.compiled();
  const seenLocal: Body[] = [];
  const l = await runUsePass(local.db, LOCAL, stub((g) => g.includes('sertraline'), [], seenLocal));
  assert.ok(JSON.stringify(seenLocal).includes('sertraline'));
  assert.equal(getItem(local.db, local.sertraline.item_id)!.use_count, 1);
  assert.equal(JSON.parse(audits(local.db)[0]!.after).source, 'care');
  assert.equal(l.state, 'ok');
});

test('a parse failure credits nothing, keeps the compile watermark and retries; the range is skipped after two passes', async () => {
  const { db, shellfish, turn, compiled } = setup();
  turn('Any lunch ideas?', 'No seafood today.', 10);
  compiled();
  const compiledAt = getFlag(db, WATERMARK);
  const bad: CueCaller = async () => ({ reply: { nope: true } });
  const first: UsePassResult = await runUsePass(db, CLOUD, bad);
  assert.equal(first.state, 'failed');
  assert.equal(first.calls, 2);
  assert.equal(getItem(db, shellfish.item_id)!.use_count, 0);
  assert.equal(getFlag(db, WATERMARK), compiledAt);
  assert.equal(Number(getFlag(db, USE_WATERMARK) ?? 0), 0);
  const second = await runUsePass(db, CLOUD, bad);
  assert.equal(second.state, 'skipped');
  assert.equal(Number(getFlag(db, USE_WATERMARK)), Number(compiledAt));
  assert.equal(getItem(db, shellfish.item_id)!.use_count, 0);
  const idle = await runUsePass(db, CLOUD, stub(() => true));
  assert.equal(idle.state, 'idle');
  assert.equal(idle.calls, 0);
});

test('the same item in two turns is credited twice, never twice within one turn', async () => {
  const { db, shellfish, turn, compiled } = setup();
  turn('Lunch?', 'Skipping the oyster bar.', 10);
  turn('Dinner?', 'The steakhouse, not the sushi place.', 200);
  compiled();
  const r = await runUsePass(db, CLOUD, async (req) => {
    const body = JSON.parse(req.user) as Body;
    // Each turn names the shellfish item twice.
    return { reply: { turns: body.turns.map((t) => { const n = t.items.find((i) => i.gist.includes('shellfish'))!.n; return { turn: t.turn, used: [n, n] }; }) } };
  });
  assert.equal(r.judged, 2);
  assert.equal(r.credited, 2);
  assert.equal(getItem(db, shellfish.item_id)!.use_count, 2);
  assert.equal(audits(db).length, 2);
});

// ---------- USE-2 ----------
import { effectiveUse } from '../../src/service/config.ts';
import { audit } from '../../src/store/audit.ts';

function compiledItem(db: Db, gist: string, opts: { kind?: string; visibility?: ItemRow['visibility']; category?: 'health'; injected?: boolean; assistantEvidence?: boolean } = {}): ItemRow {
  const s = openSession(db, 'seed2', NOW - 90);
  const rec = appendRecord(db, { session_id: s, role: 'user', source: 'user', content: gist, ts: NOW - 90 });
  if (opts.injected) db.prepare("UPDATE records SET meta = json_set(coalesce(meta, '{}'), '$.experience_private_injected', 1) WHERE record_id = ?").run(rec.record_id);
  const evidence = [rec.record_id];
  if (opts.assistantEvidence) evidence.push(appendRecord(db, { session_id: s, role: 'assistant', source: 'assistant', content: `Noted: ${gist}`, ts: NOW - 89 }).record_id);
  const it = createItem(db, { partition: 'user', kind: (opts.kind ?? 'fact') as ItemRow['kind'], gist, source_type: 'user_stated', status: 'confirmed', importance: 4,
    visibility: opts.visibility ?? 'open', evidence, ...(opts.category && { category: opts.category }) });
  db.prepare('UPDATE item_evidence SET quote = ? WHERE item_id = ?').run(gist, it.item_id); // as the compile anchors a cited quote
  return it;
}

function setup2(extra: (db: Db) => void) {
  const { db } = freshStore();
  extra(db);
  const svc = new MemoryService(db, {}, {});
  const open = svc.sessionOpen({ agent: 'claude-code', host_session_id: 'h2', now: NOW });
  const turn = (text: string, reply: string, at: number) => {
    svc.turnUser({ session_id: open.session_id, text, now: NOW + at });
    svc.turnAssistant({ session_id: open.session_id, text: reply, now: NOW + at + 5 });
  };
  const compiled = () => setFlag(db, WATERMARK, String((db.prepare('SELECT max(rowid) n FROM records').get() as { n: number }).n));
  return { db, turn, compiled };
}

test('USE-2: a style item is credited once per session over three following turns; a topic item in each turn', async () => {
  let style!: ItemRow; let topic!: ItemRow;
  const { db, turn, compiled } = setup2((d) => { style = compiledItem(d, 'Prefers short replies', { kind: 'style' }); topic = compiledItem(d, 'Allergic to shellfish'); });
  turn('Lunch?', 'Noodles.', 10);
  turn('Dinner?', 'Steak.', 200);
  turn('Snack?', 'Fruit.', 400);
  compiled();
  const r = await runUsePass(db, CLOUD, stub(() => true));
  assert.equal(r.judged, 3);
  assert.equal(getItem(db, style.item_id)!.use_count, 1);
  assert.equal(getItem(db, topic.item_id)!.use_count, 3);
  assert.equal(r.capped.style, 2);
});

test('USE-2: the session cap does not depend on the audit log (pruned or scrubbed rows keep it closed)', async () => {
  let style!: ItemRow;
  const { db, turn, compiled } = setup2((d) => { style = compiledItem(d, 'Prefers short replies', { kind: 'style' }); });
  turn('Lunch?', 'Noodles.', 10);
  compiled();
  await runUsePass(db, CLOUD, stub(() => true));
  db.exec("DELETE FROM audit_log WHERE action = 'compile_use'");
  turn('Dinner?', 'Steak.', 200);
  compiled();
  const r = await runUsePass(db, CLOUD, stub(() => true));
  assert.equal(getItem(db, style.item_id)!.use_count, 1);
  assert.equal(r.capped.style, 1);
});

test('USE-2: a private item with evidence the cloud compile withholds (assistant record of a marked turn) is not sent', async () => {
  let priv!: ItemRow;
  const { db, turn, compiled } = setup2((d) => { priv = compiledItem(d, 'Takes sertraline every morning', { visibility: 'private', category: 'health', injected: true, assistantEvidence: true }); });
  turn('How do I sleep better?', 'Same bedtime; morning medicine as usual.', 10);
  compiled();
  const seen: Body[] = [];
  const r = await runUsePass(db, CLOUD, stub(() => true, [], seen));
  assert.ok(!JSON.stringify(seen).includes('sertraline'));
  assert.ok(r.skipped.private_evidence_protected >= 1);
  assert.equal(getItem(db, priv.item_id)!.use_count, 0);
});

test('USE-2: a compile-built private item whose evidence went to the cloud compile is sent and credited (proxy, then location)', async () => {
  let priv!: ItemRow;
  // The mark on a user record does not withhold that record from the compile (experienceRecordPrivacy), so it is sent.
  const { db, turn, compiled } = setup2((d) => { priv = compiledItem(d, 'Takes sertraline every morning', { visibility: 'private', category: 'health', injected: true }); });
  turn('How do I sleep better?', 'Same bedtime; morning medicine as usual.', 10);
  compiled();
  const seen: Body[] = [];
  const r = await runUsePass(db, CLOUD, stub((g) => g.includes('sertraline'), [], seen));
  assert.ok(JSON.stringify(seen).includes('sertraline'));
  assert.equal(r.sent.decided_proxy, 1);
  assert.equal(getItem(db, priv.item_id)!.use_count, 1);
  assert.equal(JSON.parse((db.prepare("SELECT after FROM audit_log WHERE action = 'compile_use'").get() as { after: string }).after).source, 'care');

  // A batch row with a location decides exactly: cloud sends, local holds back.
  const max = (db.prepare('SELECT max(rowid) n FROM records').get() as { n: number }).n;
  audit(db, 'compiler', 'experience_batch', 'compile', undefined, { from_rowid: 0, to_rowid: max, location: 'cloud', records: 1 });
  turn('Any tips for tonight?', 'Keep the routine.', 200);
  compiled();
  const r2 = await runUsePass(db, CLOUD, stub(() => false));
  assert.equal(r2.sent.decided_location, 1);
  db.exec("UPDATE audit_log SET after = json_set(after, '$.location', 'local') WHERE action = 'experience_batch'");
  turn('And tomorrow?', 'Same again.', 400);
  compiled();
  const r3 = await runUsePass(db, CLOUD, stub(() => false));
  assert.ok(r3.skipped.private_evidence_local_only >= 1);
  assert.equal(r3.sent.private, 0);
});

test('USE-2: strict privacy sends no private item on any route; items from the remember path are held as not compile-sourced', async () => {
  for (const route of [{ location: 'cloud' as const, strict: true }, { location: 'local' as const, strict: true }]) {
    const { db, turn, compiled } = setup2((d) => { compiledItem(d, 'Takes sertraline every morning', { visibility: 'private', category: 'health' }); });
    turn('How do I sleep better?', 'Same bedtime.', 10);
    compiled();
    const seen: Body[] = [];
    const r = await runUsePass(db, route, stub(() => true, [], seen));
    assert.ok(!JSON.stringify(seen).includes('sertraline'), route.location);
    assert.ok(r.skipped.private_strict >= 1, route.location);
  }
  const base = setup(); // items written without a compile quote
  base.turn('How do I sleep better?', 'Same bedtime.', 10);
  base.compiled();
  const r = await runUsePass(base.db, CLOUD, stub(() => true));
  assert.ok(r.skipped.private_not_compile_sourced >= 1);
});

test('USE-2: compile.use is on by default and explicit false turns it off', () => {
  assert.equal(effectiveUse({}), true);
  assert.equal(effectiveUse({ compile: {} }), true);
  assert.equal(effectiveUse({ compile: { use: true } }), true);
  assert.equal(effectiveUse({ compile: { use: false } }), false);
});

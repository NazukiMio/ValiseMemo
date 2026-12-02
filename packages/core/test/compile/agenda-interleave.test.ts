// AG-3 item 7a: the interleaved order (experience batch → agenda pass → next experience batch), scripted replies.
// With agenda rows present, the next experience request changes only through the documented privacy feed
// (store/items.ts privacyFeeds): a sealed row, or a row with a sensitive category that is not open (under balanced a
// sensitive category is always stored private). An open row, or a private row without a category, changes nothing. Invented content, real Chinese.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { applyAgendaPass, prepareAgendaPass } from '../../src/compile/agenda.ts';
import { applyExperienceBatch, prepareExperienceBatch } from '../../src/compile/experience.ts';
import { parseLocalDateToNoonTs } from '../../src/retrieve/time.ts';
import type { Db } from '../../src/store/db.ts';
import { appendRecord, type RecordRow } from '../../src/store/records.ts';
import { freshStore } from '../helpers.ts';

const TZ = 'UTC';
const config = { timezone: TZ, privacy_mode: 'balanced' as const, model_location: 'cloud' as const };
const ts = (ymd: string, h = 12) => parseLocalDateToNoonTs(ymd, TZ)! + (h - 12) * 3600;

interface Entry { gist: string; quote: string; anchor: string; category?: string; visibility?: string }

/**
 * One store: the user's turn is compiled (batch 1), the agenda pass runs with `entries` (or not at all), then the
 * assistant's reply to that turn and a new user turn arrive and the next experience request is prepared.
 */
function interleaved(entries: Entry[] | null): { request: string; records: { record_id: string; private_source?: true }[]; ids: Record<string, string> } {
  const { db, session } = freshStore();
  const say = (content: string, source: 'user' | 'assistant', at: number): RecordRow =>
    appendRecord(db, { session_id: session, role: source, source, content, ts: at });
  const u1 = say('下周三下午去医院复查甲状腺，这事别告诉别人。另外月底要续租房子，周六和小王去爬山。', 'user', ts('2026-11-23', 9));
  const b1 = prepareExperienceBatch(db, { config });
  assert.ok(b1);
  applyExperienceBatch(db, b1!, { changes: [] });
  if (entries) applyAgenda(db, u1, entries);
  const a1 = say('好的，记下了。', 'assistant', ts('2026-11-23', 9) + 30);
  const u2 = say('今天天气不错。', 'user', ts('2026-11-24', 9));
  const b2 = prepareExperienceBatch(db, { config });
  assert.ok(b2);
  const records = (JSON.parse(b2!.request.user) as { records: { record_id: string; private_source?: true }[] }).records;
  return { request: b2!.request.user, records, ids: { u1: u1.record_id, a1: a1.record_id, u2: u2.record_id } };
}

function applyAgenda(db: Db, u1: RecordRow, entries: Entry[]): void {
  const page = prepareAgendaPass(db, { config });
  assert.ok(page);
  applyAgendaPass(db, page!, {
    agenda: entries.map((e, i) => ({
      id: `a${i}`, op: 'add', kind: 'plan', gist: e.gist, anchor_phrase: e.anchor, direction: 'future',
      evidence: [{ record_id: u1.record_id, quote: e.quote }], ...(e.category && { category: e.category }), ...(e.visibility && { visibility: e.visibility }),
    })),
  });
  const n = (db.prepare("SELECT count(*) n FROM items WHERE tier = 'agenda'").get() as { n: number }).n;
  assert.equal(n, entries.length, 'every scripted entry is stored');
}

const normalize = (r: ReturnType<typeof interleaved>) => {
  // Record ids differ between stores; compare the request with ids replaced by their roles.
  let text = r.request;
  for (const [role, id] of Object.entries(r.ids)) text = text.split(id).join(`<${role}>`);
  return text.replace(/"session_id":"[^"]+"/g, '"session_id":"<s>"');
};

const LEASE: Entry = { gist: '月底续租房子', quote: '月底要续租房子', anchor: '月底' };
const HIKE: Entry = { gist: '周六和小王去爬山', quote: '周六和小王去爬山', anchor: '周六' };

test('7a: open agenda rows without a category leave the next experience request byte-equal', () => {
  const base = normalize(interleaved(null));
  assert.equal(normalize(interleaved([LEASE, HIKE])), base);
});

test('7a: a private row without a category (a secrecy request alone) does not feed privacy', () => {
  const base = normalize(interleaved(null));
  // The pass still stores it private (secrecyRequested); privacyFeeds needs a category for a non-sealed agenda row.
  assert.equal(normalize(interleaved([{ gist: '去医院复查', quote: '下周三下午去医院复查甲状腺', anchor: '下周三下午', visibility: 'private' }])), base);
});

test('7a: a private health row withholds the reply to that turn on a cloud route; nothing else changes', () => {
  const base = interleaved(null);
  const fed = interleaved([{ gist: '去医院复查甲状腺', quote: '下周三下午去医院复查甲状腺', anchor: '下周三下午', category: 'health', visibility: 'private' }, HIKE]);
  assert.ok(base.records.some((x) => x.record_id === base.ids.a1));
  assert.ok(!fed.records.some((x) => x.record_id === fed.ids.a1), 'the assistant reply inherits the private mark and stays off the cloud route');
  const rest = (r: typeof base) => JSON.stringify(JSON.parse(normalize(r)).records.filter((x: { record_id: string }) => x.record_id !== '<a1>'));
  assert.equal(rest(fed), rest(base));
});

test('7a: a sensitive category makes the row private under balanced (the lease misfire), so it feeds privacy', () => {
  const lease = interleaved([{ ...LEASE, category: 'money', visibility: 'open' }]);
  assert.ok(!lease.records.some((x) => x.record_id === lease.ids.a1), 'money is private under balanced, whatever the reply said');
});

test('7a: a sealed row withholds the reply to that turn; nothing else changes', () => {
  const base = interleaved(null);
  const sealed = interleaved([{ gist: '去医院复查甲状腺', quote: '下周三下午去医院复查甲状腺', anchor: '下周三下午', visibility: 'sealed' }]);
  assert.ok(base.records.some((x) => x.record_id === base.ids.a1));
  assert.ok(!sealed.records.some((x) => x.record_id === sealed.ids.a1), 'withheld');
  assert.deepEqual(sealed.records.map((x) => x.record_id === sealed.ids.u2), [true]);
});

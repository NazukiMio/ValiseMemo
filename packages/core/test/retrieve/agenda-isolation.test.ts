// AG-1 (docs/13): agenda rows are stored but never reach the model yet. One scripted store, copied byte for byte,
// gets agenda rows on the same topics and dates in one copy only; every model-facing surface renders the same bytes.
import assert from 'node:assert/strict';
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { frozenProfile } from '../../src/compile/profile.ts';
import { selectCare } from '../../src/retrieve/care.ts';
import { currentRecallRows } from '../../src/retrieve/eligible.ts';
import { MAIN } from '../../src/iam/builtin.ts';
import { MemoryService } from '../../src/service/api.ts';
import { openStore, type Db } from '../../src/store/db.ts';
import { createItem, type ItemRow, type Visibility } from '../../src/store/items.ts';
import { appendRecord, openSession } from '../../src/store/records.ts';
import { parseLocalDateToNoonTs } from '../../src/retrieve/time.ts';

const NOW = 1_790_000_000; // 2026-09-21 (UTC)
const TZ = 'UTC';
const day = (ymd: string) => parseLocalDateToNoonTs(ymd, TZ)!;

interface Seeded { records: Map<string, string>; items: ItemRow[] }

/** Memory items on picnic, camping, a dentist visit (private) and a work rule; each cites its own user record. */
function seedMemory(db: Db): Seeded {
  const s = openSession(db, 'seed', NOW - 3000);
  const records = new Map<string, string>();
  const items: ItemRow[] = [];
  const add = (key: string, text: string, gist: string, kind: ItemRow['kind'], visibility: Visibility, importance: 1 | 2 | 3 | 4, aliases: string[] = []) => {
    const rec = appendRecord(db, { session_id: s, role: 'user', source: 'user', content: text, ts: NOW - 3000 + items.length });
    records.set(key, rec.record_id);
    items.push(createItem(db, {
      partition: 'user', kind, gist, source_type: 'user_stated', status: 'confirmed', importance, visibility, aliases,
      evidence: [rec.record_id], valid_from_ts: NOW - 3000, ...(visibility === 'private' && { category: 'health' as const }),
    }));
  };
  // Eight earlier fillers take the profile's non-core slots, so the topic items below are reached by recall.
  const fillers = ['喜欢喝不加糖的燕麦拿铁', '住在城市东边的老小区', '每天早上七点起床跑步', '养了一只叫豆包的橘猫',
    '周末会去图书馆借小说', '不吃香菜', '用机械键盘写代码', '最喜欢的颜色是墨绿色'];
  fillers.forEach((f, i) => add(`filler${i}`, `${f}。`, f, 'preference', 'open', 2));
  add('picnic', '我很喜欢在湖边公园野餐，每次都带自己做的三明治。', '喜欢在湖边公园野餐，会自带三明治', 'preference', 'open', 1, ['野餐', '公园']);
  add('camp', '我们一家打算夏天去山里露营，孩子特别期待。', '一家人计划夏天去山里露营', 'plan', 'open', 1, ['露营']);
  add('tooth', '我最近牙疼，牙医说要做根管治疗，这事先别跟别人说。', '牙疼，需要做根管治疗', 'fact', 'private', 2, ['牙医', '根管']);
  add('rule', '以后回复我的时候请先给结论再讲细节。', '回复先给结论再讲细节', 'directive', 'open', 4);
  add('job', '我在一家做咖啡豆烘焙的小公司上班。', '在咖啡豆烘焙小公司上班', 'fact', 'open', 1, ['咖啡', '工作']);
  return { records, items };
}

/** Agenda rows on the same topics and dates, citing the same records (so record privacy is unchanged). */
function seedAgenda(db: Db, seeded: Seeded) {
  const agenda = (key: string, gist: string, kind: 'event' | 'plan', from: string, to: string, precision: 'day' | 'weekend' | 'season', visibility: Visibility) =>
    createItem(db, {
      // Importance 3 and a health category make an unfiltered profile or care path pick these rows up.
      partition: 'user', kind, gist, source_type: 'user_stated', status: 'confirmed', visibility, tier: 'agenda', importance: 3,
      ...(visibility === 'private' && { category: 'health' as const }),
      occurs_from_ts: day(from), occurs_to_ts: day(to), occurs_precision: precision,
      evidence: [seeded.records.get(key)!], valid_from_ts: NOW - 3000,
    });
  agenda('picnic', '和朋友在湖边公园野餐', 'event', '2026-09-12', '2026-09-13', 'weekend', 'open');
  agenda('picnic', '下周六再去湖边公园野餐', 'plan', '2026-09-26', '2026-09-26', 'day', 'open');
  agenda('camp', '一家人去山里露营', 'plan', '2027-06-01', '2027-08-31', 'season', 'open');
  agenda('tooth', '去牙医那里做根管治疗', 'plan', '2026-09-24', '2026-09-24', 'day', 'private');
  agenda('job', '公司咖啡豆烘焙新品发布会', 'event', '2026-09-18', '2026-09-18', 'day', 'open');
}

const TURNS = [
  '上周末我们去哪里野餐了？',
  '这周六有什么安排吗？下周六呢？',
  '夏天露营的事你还记得吗，什么时候去？',
  '我什么时候去看牙医来着？根管治疗是哪天？',
  '公司的咖啡豆新品发布会是哪天？',
  'What did I plan for next summer?',
];

function render(path: string): string[] {
  const db = openStore(path);
  try {
    const out: string[] = [];
    const svc = new MemoryService(db, { timezone: TZ }, { batchRecommended: () => {}, assistantTurn: () => {} });
    const s = svc.sessionOpen({ agent: 'claude-code', host_session_id: 'iso-1', now: NOW });
    out.push(`open:${s.context}`);
    TURNS.forEach((text, i) => {
      out.push(`user:${svc.turnUser({ session_id: s.session_id, text, now: NOW + 10 + i }).context}`);
      out.push(`tool:${svc.turnTool({ session_id: s.session_id, tool_name: 'Bash', tool_input: { command: `grep -r 野餐 露营 牙医 ${i}` }, now: NOW + 20 + i }).context}`);
    });
    svc.bind('claude-code', 4242, 'iso-1', NOW);
    for (const q of ['野餐', '露营', '牙医', '咖啡豆 发布会', 'picnic']) out.push(`search:${JSON.stringify(svc.search('claude-code', 4242, q, NOW + 40))}`);
    out.push(`profile:${frozenProfile(db).profile}`);
    out.push(`care:${selectCare(db, MAIN, NOW, undefined, TZ).lines.join('\n')}`);
    return out;
  } finally {
    db.close();
  }
}

test('agenda rows change no model-facing context: profile, care, recall, turn.tool and search are byte-identical', () => {
  const dir = mkdtempSync(join(tmpdir(), 'valise-agenda-iso-'));
  after(() => rmSync(dir, { recursive: true, force: true }));
  const base = join(dir, 'base.db');
  const withAgenda = join(dir, 'agenda.db');
  const db = openStore(base);
  const seeded = seedMemory(db);
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  db.close();
  copyFileSync(base, withAgenda);
  const adb = openStore(withAgenda);
  seedAgenda(adb, seeded);
  assert.equal((adb.prepare("SELECT count(*) n FROM items WHERE tier = 'agenda'").get() as { n: number }).n, 5);
  assert.equal(currentRecallRows(adb, NOW, []).filter((i) => i.tier === 'agenda').length, 0);
  adb.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  adb.close();

  const a = render(base);
  const b = render(withAgenda);
  if (process.env.AG_DUMP) console.log(a.join("\n----\n"));
  // The fixture must actually exercise memory on these topics, or equality would prove nothing.
  assert.ok(a.some((line) => line.startsWith('user:') && line.includes('野餐')), 'picnic memory recalled');
  assert.ok(a.some((line) => line.startsWith('search:') && line.includes('露营')), 'camping memory searchable');
  assert.ok(a[0]!.includes('回复先给结论'), 'standing rule in the profile');
  assert.deepEqual(b, a);
  for (const line of b) {
    for (const gist of ['和朋友在湖边公园野餐', '下周六再去湖边公园野餐', '去牙医那里做根管治疗', '新品发布会']) {
      assert.ok(!line.includes(gist), `agenda gist leaked: ${gist}`);
    }
  }
});

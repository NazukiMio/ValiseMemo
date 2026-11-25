import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { listInjections } from '../../src/control/inspect.ts';
import { estimateTokens } from '../../src/retrieve/tokens.ts';
import { fitBlock, MemoryService } from '../../src/service/api.ts';
import { PrivacyLevelUnavailable, privacyState, setPrivacyLevel } from '../../src/service/privacy.ts';
import { openStore, type Db } from '../../src/store/db.ts';
import { createItem, getItem, type ItemRow } from '../../src/store/items.ts';
import { appendRecord, openSession } from '../../src/store/records.ts';
import { MIGRATIONS } from '../../src/store/schema.ts';
import { freshStore } from '../helpers.ts';

const NOW = 1_790_000_000; // a fixed Unix time (2026-09)

function item(db: Db, gist: string, opts: Partial<Pick<ItemRow, 'kind' | 'visibility' | 'importance'>> & { aliases?: string[] } = {}): ItemRow {
  const s = openSession(db, 'seed', NOW - 100);
  const rec = appendRecord(db, { session_id: s, role: 'user', source: 'user', content: gist, ts: NOW - 100 });
  return createItem(db, {
    partition: 'user', kind: opts.kind ?? 'fact', gist, source_type: 'user_stated', status: 'confirmed',
    importance: (opts.importance ?? 2) as 1 | 2 | 3 | 4, visibility: opts.visibility ?? 'open', evidence: [rec.record_id],
    ...(opts.aliases && { aliases: opts.aliases }),
  });
}

function service(db: Db, cfg = {}) {
  const events = { batches: 0, assistant: 0 };
  const svc = new MemoryService(db, cfg, { batchRecommended: () => events.batches++, assistantTurn: () => events.assistant++ });
  return { svc, events };
}

test('migration v8 adds records.source_agent to an existing store, old rows stay NULL', () => {
  const dir = mkdtempSync(join(tmpdir(), 'valise-mig-'));
  try {
    const path = join(dir, 'old.db');
    const raw = new DatabaseSync(path);
    for (let v = 0; v < 7; v++) raw.exec(MIGRATIONS[v]!);
    raw.exec('PRAGMA user_version = 7');
    raw.exec(`INSERT INTO sessions (session_id, start_ts, start_tick) VALUES ('ses_old', 1, 0);
      INSERT INTO records (record_id, session_id, ts, tick, role, source, trust, content) VALUES ('rec_old', 'ses_old', 1, 1, 'user', 'user', 'high', '旧的记录');`);
    raw.close();
    const db = openStore(path);
    assert.equal((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, MIGRATIONS.length);
    const cols = (db.prepare('PRAGMA table_info(records)').all() as { name: string }[]).map((c) => c.name);
    assert.ok(cols.includes('source_agent'));
    assert.equal((db.prepare("SELECT source_agent FROM records WHERE record_id = 'rec_old'").get() as { source_agent: null }).source_agent, null);
    for (const t of ['v2_sessions', 'v2_turns', 'v2_bindings']) assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE name = ?").get(t), t);
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('session.open is idempotent per (agent, host session) and returns the guide and a profile within 800 tokens', () => {
  const { db } = freshStore();
  for (let i = 0; i < 60; i++) item(db, `长期偏好第${i}条：周末喜欢去不同的公园散步并记录看到的鸟类和植物名称`, { importance: 4 });
  const { svc } = service(db);
  const a = svc.sessionOpen({ agent: 'claude-code', host_session_id: 'cc-1', now: NOW });
  const again = svc.sessionOpen({ agent: 'claude-code', host_session_id: 'cc-1', now: NOW + 1 });
  assert.equal(a.session_id, again.session_id);
  assert.match(a.context, /<memory-guide>/);
  const profile = /<memory-profile>[\s\S]*<\/memory-profile>/.exec(a.context)?.[0] ?? '';
  assert.ok(profile.length > 0);
  assert.ok(estimateTokens(profile) <= 800 + 20, `profile tokens ${estimateTokens(profile)}`);
  assert.equal((db.prepare("SELECT count(*) n FROM v2_sessions").get() as { n: number }).n, 1);
});

test('empty injection is the default: nothing passes → no <memory> block; the time line is a per-agent option', () => {
  const { db } = freshStore();
  const { svc } = service(db, { agents: { 'other-agent': { empty_time_line: true } } });
  const s = svc.sessionOpen({ agent: 'claude-code', host_session_id: 'cc-empty', now: NOW });
  const r = svc.turnUser({ session_id: s.session_id, text: 'Refactor the parser module please', now: NOW + 5 });
  assert.equal(r.context, '');
  const o = svc.sessionOpen({ agent: 'other-agent', host_session_id: 'x', now: NOW });
  const r2 = svc.turnUser({ session_id: o.session_id, text: 'Refactor the parser module please', now: NOW + 6 });
  assert.match(r2.context, /^<memory now="[^"]+">\n<\/memory>$/);
});

test('turn.user recalls, stores source_agent on user and assistant records, and logs gate and score parts', () => {
  const { db } = freshStore();
  const { svc, events } = service(db);
  const s = svc.sessionOpen({ agent: 'claude-code', host_session_id: 'cc-veg', now: NOW });
  // Created after the session froze its profile, so recall (not the profile) has to bring it.
  const veg = item(db, '我吃素，不吃任何肉类', { kind: 'preference', aliases: ['素食', '吃素'] });
  const r = svc.turnUser({ session_id: s.session_id, text: '我吃素，今晚晚饭吃什么好？', now: NOW + 10 });
  assert.match(r.context, /<memory now=/);
  assert.match(r.context, /不吃任何肉类/);
  assert.ok(r.injection_id);
  svc.turnAssistant({ session_id: s.session_id, text: '可以做番茄炒蛋和豆腐汤。', now: NOW + 12 });
  assert.equal(events.assistant, 1);
  const agents = db.prepare("SELECT role, source_agent FROM records WHERE source_agent IS NOT NULL ORDER BY rowid").all() as { role: string; source_agent: string }[];
  assert.deepEqual(agents.map((a) => [a.role, a.source_agent]), [['user', 'claude-code'], ['assistant', 'claude-code']]);
  const inj = listInjections(db, { limit: 1 })[0]!;
  const traced = inj.items.find((x) => x.item_id === veg.item_id) as unknown as { gate: string; trigger: string; parts: Record<string, number>; channels: string[] };
  assert.equal(traced.trigger, 'user_message');
  assert.equal(traced.gate, 'open:relevance');
  assert.ok((traced.parts.relevance ?? 0) > 0);
  assert.ok(traced.channels.length > 0);
});

test('turn.tool adds constraints and preferences only, once per session, and writes no record', () => {
  const { db } = freshStore();
  const { svc } = service(db);
  const s = svc.sessionOpen({ agent: 'claude-code', host_session_id: 'cc-tool', now: NOW });
  item(db, '不要用 rm -rf 删除 build 目录，用 npm run clean', { kind: 'boundary', importance: 2 });
  item(db, 'build 目录在上个月被误删过一次', { kind: 'fact' });
  assert.deepEqual(svc.turnTool({ session_id: s.session_id, tool_name: 'Bash', tool_input: { command: 'rm -rf build' }, now: NOW + 1 }), { context: '', injection_id: null },
    'no user turn yet');
  svc.turnUser({ session_id: s.session_id, text: 'Tidy the workspace', now: NOW + 2 });
  const records = (db.prepare('SELECT count(*) n FROM records').get() as { n: number }).n;
  const t1 = svc.turnTool({ session_id: s.session_id, tool_name: 'Bash', tool_input: { command: 'rm -rf build' }, now: NOW + 3 });
  assert.match(t1.context, /npm run clean/);
  assert.doesNotMatch(t1.context, /误删过一次/);
  assert.equal((db.prepare('SELECT count(*) n FROM records').get() as { n: number }).n, records);
  const t2 = svc.turnTool({ session_id: s.session_id, tool_name: 'Bash', tool_input: { command: 'rm -rf build' }, now: NOW + 4 });
  assert.equal(t2.context, '');
  const inj = listInjections(db, { limit: 1 })[0]!;
  assert.equal((inj.items[0] as unknown as { trigger: string }).trigger, 'tool');
  // Unknown session: hook-safe empty result.
  assert.deepEqual(svc.turnTool({ session_id: 'vs_nope', tool_name: 'Bash', tool_input: {}, now: NOW }), { context: '', injection_id: null });
});

test('standard privacy: a private item stays out on an unrelated turn and shows when the user raises the topic', () => {
  const { db } = freshStore();
  item(db, '我在吃舍曲林，医生让我每天早上吃一片', { visibility: 'private', aliases: ['舍曲林', '吃药'] });
  const { svc } = service(db);
  const s = svc.sessionOpen({ agent: 'claude-code', host_session_id: 'cc-priv', now: NOW });
  const other = svc.turnUser({ session_id: s.session_id, text: '帮我写一份下周的项目周报提纲', now: NOW + 1 });
  assert.doesNotMatch(other.context, /舍曲林，医生/);
  const mine = svc.turnUser({ session_id: s.session_id, text: '我吃的舍曲林应该什么时候吃？', now: NOW + 2 });
  assert.match(mine.context, /<memory-private>/);
  assert.match(mine.context, /每天早上吃一片/);
  const inj = listInjections(db, { limit: 1 })[0]!;
  // IAM-1 B: the default `care` policy reads private memory on topicality alone; `legacy` keeps the owner proof.
  assert.equal((inj.items[0] as unknown as { gate: string }).gate, 'private:topic');
  const legacy = service(db, { privacy: { main_policy: 'legacy' } }).svc;
  const ls = legacy.sessionOpen({ agent: 'claude-code', host_session_id: 'cc-priv-legacy', now: NOW + 3 });
  assert.match(legacy.turnUser({ session_id: ls.session_id, text: '我吃的舍曲林应该什么时候吃？', now: NOW + 4 }).context, /每天早上吃一片/);
  assert.equal((listInjections(db, { limit: 1 })[0]!.items[0] as unknown as { gate: string }).gate, 'private:owner-topic');
});

test('budgets: a turn with many matches stays within 1500 tokens and 9,500 characters', () => {
  const { db } = freshStore();
  for (let i = 0; i < 80; i++) item(db, `咖啡偏好第${i}号：喜欢手冲咖啡，偏爱浅烘焙的埃塞俄比亚豆子，水温九十二度，研磨度中细，每天上午一杯`, { kind: 'preference', importance: 4, aliases: ['咖啡'] });
  const { svc } = service(db);
  const s = svc.sessionOpen({ agent: 'claude-code', host_session_id: 'cc-budget', now: NOW });
  const r = svc.turnUser({ session_id: s.session_id, text: '我想喝咖啡，帮我推荐一下手冲咖啡的豆子', now: NOW + 1 });
  assert.ok(r.context.length > 0);
  assert.ok(r.context.length <= 9500, `chars ${r.context.length}`);
  assert.ok(estimateTokens(r.context) <= 1500, `tokens ${estimateTokens(r.context)}`);
});

test('fitBlock drops trailing item lines and empty sections, and returns "" when nothing fits', () => {
  const block = ['<memory now="x">', '<recalled>', '- #a1 [fact] one', '- #a2 [fact] two', '</recalled>', '</memory>'].join('\n');
  assert.equal(fitBlock(block, 1000, 10_000), block);
  const cut = fitBlock(block, 1000, block.length - 5);
  assert.doesNotMatch(cut, /two/);
  assert.match(cut, /one/);
  assert.equal(fitBlock(block, 1, 10_000), '');
});

test('two windows: opening a second host session does not close the first; each turn goes to its own session', () => {
  const { db } = freshStore();
  const { svc } = service(db);
  const a = svc.sessionOpen({ agent: 'claude-code', host_session_id: 'win-A', now: NOW });
  const b = svc.sessionOpen({ agent: 'claude-code', host_session_id: 'win-B', now: NOW + 1 });
  assert.notEqual(a.session_id, b.session_id);
  svc.turnUser({ session_id: a.session_id, text: 'window A message', now: NOW + 2 });
  svc.turnUser({ session_id: b.session_id, text: 'window B message', now: NOW + 3 });
  svc.turnUser({ session_id: a.session_id, text: 'window A again', now: NOW + 4 });
  const open = db.prepare(`SELECT v.host_session_id, count(r.record_id) n FROM v2_sessions v JOIN sessions s USING (session_id)
    LEFT JOIN records r ON r.session_id = v.session_id WHERE s.end_ts IS NULL GROUP BY v.session_id ORDER BY v.host_session_id`).all() as { host_session_id: string; n: number }[];
  assert.deepEqual(open.map((o) => [o.host_session_id, o.n]), [['win-A', 2], ['win-B', 1]]);
});

test('rollover stays inside: after a long idle the same session_id lands in a new logical session', () => {
  const { db } = freshStore();
  const { svc, events } = service(db);
  const s = svc.sessionOpen({ agent: 'claude-code', host_session_id: 'cc-roll', now: NOW });
  svc.turnUser({ session_id: s.session_id, text: 'first', now: NOW + 1 });
  svc.turnUser({ session_id: s.session_id, text: 'much later', now: NOW + 5 * 3600 });
  const rows = db.prepare("SELECT s.end_reason FROM v2_sessions v JOIN sessions s USING (session_id) WHERE v.host_session_id = 'cc-roll' ORDER BY v.rowid").all() as { end_reason: string | null }[];
  assert.equal(rows.length, 2);
  assert.ok(rows[0]!.end_reason);
  assert.equal(rows[1]!.end_reason, null);
  assert.equal(events.batches, 1);
});

test('session.close ends the logical session, recommends a compile, and a later open starts a new one', () => {
  const { db } = freshStore();
  const { svc, events } = service(db);
  const s = svc.sessionOpen({ agent: 'claude-code', host_session_id: 'cc-close', now: NOW });
  svc.turnUser({ session_id: s.session_id, text: 'hello', now: NOW + 1 });
  assert.deepEqual(svc.sessionClose({ session_id: s.session_id, reason: 'prompt_input_exit', now: NOW + 2 }), {});
  assert.equal(events.batches, 1);
  assert.throws(() => svc.turnUser({ session_id: s.session_id, text: 'after close', now: NOW + 3 }), /UnknownSession|no open session/);
  const again = svc.sessionOpen({ agent: 'claude-code', host_session_id: 'cc-close', now: NOW + 4 });
  assert.equal(again.session_id, s.session_id, 'the external id is stable for the same host session');
  assert.doesNotThrow(() => svc.turnUser({ session_id: again.session_id, text: 'resumed', now: NOW + 5 }));
});

test('privacy: default standard is audited and unconfirmed; open and strict are refused; set standard confirms', () => {
  const { db } = freshStore();
  service(db);
  assert.deepEqual(privacyState(db), { level: 'standard', confirmed: false, defaulted: false });
  assert.ok(db.prepare("SELECT 1 FROM audit_log WHERE action = 'privacy_default'").get());
  assert.throws(() => setPrivacyLevel(db, 'open'), PrivacyLevelUnavailable);
  assert.throws(() => setPrivacyLevel(db, 'strict'), PrivacyLevelUnavailable);
  assert.throws(() => setPrivacyLevel(db, 'loose'), /unknown privacy level/);
  assert.deepEqual(setPrivacyLevel(db, 'standard'), { level: 'standard', confirmed: true, defaulted: false });
  const row = db.prepare("SELECT before, after FROM audit_log WHERE action = 'privacy_set'").get() as { before: string; after: string };
  assert.deepEqual(JSON.parse(row.after), { level: 'standard', confirmed: true });
  assert.deepEqual(JSON.parse(row.before), { level: 'standard', confirmed: false });
});

test('MCP binding: pid mapping first, most-recent fallback marked in the result and the audit row', () => {
  const { db } = freshStore();
  item(db, '我的猫叫年糕，是一只橘猫', { aliases: ['猫', '年糕'] });
  const { svc } = service(db);
  const a = svc.sessionOpen({ agent: 'claude-code', host_session_id: 'pid-A', now: NOW });
  const b = svc.sessionOpen({ agent: 'claude-code', host_session_id: 'pid-B', now: NOW + 1 });
  svc.bind('claude-code', 4242, 'pid-A', NOW);
  svc.bind('claude-code', 4343, 'pid-B', NOW);
  svc.turnUser({ session_id: a.session_id, text: 'a', now: NOW + 2 });
  svc.turnUser({ session_id: b.session_id, text: 'b', now: NOW + 3 });
  assert.equal(svc.resolve('claude-code', 4242)!.session.host_session_id, 'pid-A');
  assert.equal(svc.resolve('claude-code', 4343)!.session.host_session_id, 'pid-B');
  const fb = svc.resolve('claude-code', 9999)!;
  assert.equal(fb.binding, 'fallback');
  assert.equal(fb.session.host_session_id, 'pid-B');
  const res = svc.search('claude-code', 9999, '年糕');
  assert.equal(res.binding, 'fallback');
  const row = db.prepare("SELECT after FROM audit_log WHERE action = 'mcp_search' ORDER BY rowid DESC").get() as { after: string };
  assert.equal(JSON.parse(row.after).binding, 'fallback');
});

test('memory_search counts assistant use and never returns private items', () => {
  const { db } = freshStore();
  const cat = item(db, '我的猫叫年糕，是一只橘猫', { aliases: ['猫', '年糕'] });
  item(db, '年糕的绝育手术安排在下个月', { visibility: 'private', aliases: ['年糕'] });
  const { svc } = service(db);
  const s = svc.sessionOpen({ agent: 'claude-code', host_session_id: 'search', now: NOW });
  svc.bind('claude-code', 77, 'search');
  svc.turnUser({ session_id: s.session_id, text: 'hi', now: NOW + 1 });
  const before = getItem(db, cat.item_id)!.use_count;
  const res = svc.search('claude-code', 77, '年糕');
  assert.equal(res.binding, 'pid');
  assert.equal(res.results.length, 1);
  assert.match(res.results[0]!.text, /橘猫/);
  assert.match(res.results[0]!.handle, /^#/);
  assert.equal(getItem(db, cat.item_id)!.use_count, before + 1);
});

test('memory_remember needs the user\'s own remember request in the current turn', () => {
  const { db } = freshStore();
  const { svc } = service(db);
  const s = svc.sessionOpen({ agent: 'claude-code', host_session_id: 'rem', now: NOW });
  svc.bind('claude-code', 88, 'rem');
  svc.turnUser({ session_id: s.session_id, text: 'what is the weather like', now: NOW + 1 });
  assert.equal(svc.remember('claude-code', 88, 'the user likes rain').status, 'clarify');
  const r = svc.turnUser({ session_id: s.session_id, text: '请记住：我周四晚上固定去游泳', now: NOW + 2 });
  // The ordinary-turn shortcut already saved it; the tool call is idempotent.
  assert.match(r.context, /Explicit remember was saved/);
  const m = svc.remember('claude-code', 88, '我周四晚上固定去游泳');
  assert.equal(m.status, 'remembered');
  assert.equal((db.prepare("SELECT count(*) n FROM items WHERE gist = '我周四晚上固定去游泳'").get() as { n: number }).n, 1);
});

test('memory_forget previews, then deletes only after a newer confirming user turn', () => {
  const { db } = freshStore();
  const cat = item(db, '我的猫叫年糕，是一只橘猫', { aliases: ['猫', '年糕'] });
  const { svc } = service(db);
  const s = svc.sessionOpen({ agent: 'claude-code', host_session_id: 'fgt', now: NOW });
  svc.bind('claude-code', 99, 'fgt');
  svc.turnUser({ session_id: s.session_id, text: '把关于年糕的记忆删掉', now: NOW + 1 });
  const p = svc.forget('claude-code', 99, cat.item_id) as { status: string; confirmation_id: string; preview: { deletes: { text: string }[] } };
  assert.equal(p.status, 'confirm_required');
  assert.match(p.preview.deletes[0]!.text, /橘猫/);
  assert.ok(getItem(db, cat.item_id), 'preview deletes nothing');
  assert.equal(svc.forget('claude-code', 99, cat.item_id, p.confirmation_id).status, 'clarify', 'no newer user turn yet');
  svc.turnUser({ session_id: s.session_id, text: '确认删除', now: NOW + 2 });
  assert.equal(svc.forget('claude-code', 99, cat.item_id, 'forget_bogus').status, 'clarify');
  assert.equal(svc.forget('claude-code', 99, cat.item_id, p.confirmation_id).status, 'forgotten');
  assert.equal(getItem(db, cat.item_id), undefined);
  const next = svc.turnUser({ session_id: s.session_id, text: '我的猫叫什么来着？年糕？', now: NOW + 3 });
  assert.doesNotMatch(next.context, /橘猫/);
});

// Regression (P1 report): "我同事在…" used to pass the owner-topic gate because OWNER matched the 我 in 我同事.
test('standard privacy (legacy): a question about a colleague must not inject the user\'s private item', () => {
  const { db } = freshStore();
  item(db, '我在吃舍曲林，医生让我每天早上吃一片', { visibility: 'private', aliases: ['舍曲林', '吃药'] });
  const { svc } = service(db, { privacy: { main_policy: 'legacy' } });
  const s = svc.sessionOpen({ agent: 'claude-code', host_session_id: 'cc-colleague', now: NOW });
  const r = svc.turnUser({ session_id: s.session_id, text: '我同事在吃舍曲林，这个药一般有什么作用？', now: NOW + 1 });
  assert.doesNotMatch(r.context, /每天早上吃一片/);
});

test('KNOWN ISSUE (IAM-1, report only): under topic and care, "my colleague / my friend ..." passes the frame as the user\'s own topic', () => {
  // The owner proof used to catch this. The topic frame (hybrid-policy.ts hybridTopicFrame) reads "我同事…" and
  // "My friend…" as personal, so the private item is injected. Not changed in IAM-1; this test pins today's behaviour.
  const { db } = freshStore();
  item(db, '我在吃舍曲林，医生让我每天早上吃一片', { visibility: 'private', aliases: ['舍曲林', '吃药'] });
  item(db, 'I take sertraline every morning', { visibility: 'private', aliases: ['sertraline'] });
  for (const policy of ['care', 'topic'] as const) {
    const { svc } = service(db, { privacy: { main_policy: policy } });
    const s = svc.sessionOpen({ agent: 'claude-code', host_session_id: `cc-colleague-${policy}`, now: NOW });
    assert.match(svc.turnUser({ session_id: s.session_id, text: '我同事在吃舍曲林，这个药一般有什么作用？', now: NOW + 1 }).context, /每天早上吃一片/, policy);
    assert.match(svc.turnUser({ session_id: s.session_id, text: 'My friend takes sertraline, what does it do?', now: NOW + 2 }).context, /sertraline every morning/, policy);
    // Third-person phrasing is still blocked by the frame.
    assert.doesNotMatch(svc.turnUser({ session_id: s.session_id, text: 'She takes sertraline, what does it do?', now: NOW + 3 }).context, /sertraline every morning/, policy);
  }
});

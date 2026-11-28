import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import { runCli } from '../../src/control/cli.ts';
import { startDaemon } from '../../src/service/daemon.ts';
import { runMcpServer } from '../../src/service/mcp.ts';
import { audit } from '../../src/store/audit.ts';
import { openStore, type Db } from '../../src/store/db.ts';
import { createItem } from '../../src/store/items.ts';
import { appendRecord, openSession } from '../../src/store/records.ts';

const VALISE = fileURLToPath(new URL('../../bin/valise.mjs', import.meta.url));
const NOW = Math.floor(Date.now() / 1000);

function temp(t: { after(fn: () => void | Promise<void>): void }) {
  const dir = mkdtempSync(join(tmpdir(), 'valise-cli-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { dir, store: join(dir, 'memory.db') };
}

async function cli(args: string[], answers: string[] = [], env: Record<string, string | undefined> = {}) {
  const r = { code: -1, out: '', err: '' };
  r.code = await runCli(args, {
    out: (x) => void (r.out += x), err: (x) => void (r.err += x), confirm: async () => false,
    ask: async (p) => { r.out += p; return answers.shift() ?? ''; },
    env: { ...env },
  });
  return r;
}

function seedItem(db: Db, gist: string, kind: 'fact' | 'preference' = 'fact') {
  const s = openSession(db, 'seed', NOW - 100);
  const rec = appendRecord(db, { session_id: s, role: 'user', source: 'user', content: gist, ts: NOW - 100 });
  return createItem(db, { partition: 'user', kind, gist, source_type: 'user_stated', status: 'confirmed', importance: 2, evidence: [rec.record_id], aliases: [gist.slice(2, 4)] });
}

test('valise status reports daemon, store, compile config (key by name only), the preset and degraded mode', async (t) => {
  const { store } = temp(t);
  openStore(store).close();
  const r = await cli(['--db', store, 'status'], [], { MY_TEST_KEY: 'sk-secret-value' });
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /daemon:\s+not running/);
  assert.match(r.out, /compile:\s+off/);
  assert.match(r.out, /preset:\s+warm \(default\)/);
  assert.doesNotMatch(r.out, /unconfirmed|privacy level|laya/);
  assert.match(r.out, /mode:\s+degraded/);
  assert.match(r.out, /compile off \(not configured\)/);
  assert.doesNotMatch(r.out, /sk-secret-value/);
});

test('valise status shows budgets that differ from the preset, and nothing when none do', async (t) => {
  const { store } = temp(t);
  openStore(store).close();
  assert.doesNotMatch((await cli(['--db', store, 'status'])).out, /budgets:/);
  writeFileSync(join(dirname(store), 'valise.json'), JSON.stringify({ budgets: { turn_tokens: 4000 } }));
  const r = await cli(['--db', store, 'status']);
  assert.match(r.out, /budgets:\s+turn_tokens 4000 \(preset 1500\)/);
  assert.match(r.out, /preset:\s+warm \(default\)\s+overrides turn_tokens/);
  assert.doesNotMatch(r.out, /profile_tokens/);
});

test('valise privacy show is derived from the resolved settings; preset switches (audited); levels are gone', async (t) => {
  const { dir, store } = temp(t);
  openStore(store).close();
  const show = await cli(['--db', store, 'privacy', 'show']);
  assert.equal(show.code, 0, show.err);
  assert.match(show.out, /preset:\s+warm \(default\)/);
  assert.match(show.out, /care area:\s+150 tokens\s+\(preset warm\)/);
  assert.match(show.out, /stay in view \(care area\)/);
  assert.doesNotMatch(show.out, /only when you bring the topic up yourself|standard|not available yet/);

  const set = await cli(['--db', store, 'preset', 'careful']);
  assert.equal(set.code, 0, set.err);
  assert.equal(JSON.parse(readFileSync(join(dir, 'valise.json'), 'utf8')).preset, 'careful');
  const db = openStore(store);
  assert.ok(db.prepare("SELECT 1 FROM audit_log WHERE action = 'preset_set'").get());
  db.close();
  const after = await cli(['--db', store, 'privacy', 'show']);
  assert.match(after.out, /reach the assistant: only when your message touches them/);
  assert.match(after.out, /care area:\s+off/);
  assert.match(after.out, /forget:\s+simple/);

  writeFileSync(join(dir, 'valise.json'), JSON.stringify({ preset: 'careful', privacy: { main_policy: 'care' } }));
  assert.match((await cli(['--db', store, 'privacy', 'show'])).out, /touches them \(care area set to 0 tokens\)\s+\(valise\.json\)/, 'careful has no care budget');
  writeFileSync(join(dir, 'valise.json'), JSON.stringify({ preset: 'careful', privacy: { main_policy: 'care' }, budgets: { care_tokens: 150 } }));
  const both = (await cli(['--db', store, 'privacy', 'show'])).out;
  assert.match(both, /stay in view \(care area\)\s+\(valise\.json\)/);
  assert.match(both, /care area:\s+150 tokens\s+\(valise\.json\)/);
  writeFileSync(join(dir, 'valise.json'), JSON.stringify({ agents: { hermes: { main_policy: 'topic' } } }));
  assert.match((await cli(['--db', store, 'privacy', 'show'])).out, /host hermes: only when your message touches them/);
  // The compile line follows the compile route, not the assistant's model_location.
  writeFileSync(join(dir, 'valise.json'), JSON.stringify({ agents: { 'claude-code': { model_location: 'local' } }, compile: { base_url: 'https://api.example.test/v1', model: 'm', api_key_env: 'K' } }));
  const cloud = await cli(['--db', store, 'privacy', 'show'], [], { K: 'x' });
  assert.match(cloud.out, /treated as a cloud provider .*, so private memories get no "applies when" cues/);
  writeFileSync(join(dir, 'valise.json'), JSON.stringify({ preset: 'careful' }));

  const old = await cli(['--db', store, 'privacy', 'set', 'standard']);
  assert.equal(old.code, 1);
  assert.match(old.err, /replaced by presets/);
  assert.equal((await cli(['--db', store, 'preset', 'cosy'])).code, 1);
  const typo = await cli(['--db', join(dir, 'typo.db'), 'preset', 'careful']);
  assert.equal(typo.code, 1);
  assert.match(typo.err, /store not found/);
  const explain = await cli(['--db', store, 'privacy', 'explain']);
  assert.match(explain.out, /health\s+e\.g\. "我有抑郁症/);
});

test('valise setup: the default path is two questions (preset, compile endpoint); an endpoint asks for model and key variable name', async (t) => {
  const { dir, store } = temp(t);
  const asked: string[] = [];
  const quick = await runCli(['--db', store, 'setup'], {
    out: () => {}, err: () => {}, confirm: async () => false, env: {},
    ask: async (p) => { asked.push(p); return ''; },
  });
  assert.equal(quick.valueOf(), 0);
  assert.equal(asked.length, 2, asked.join(' | '));
  assert.equal(JSON.parse(readFileSync(join(dir, 'valise.json'), 'utf8')).preset, 'warm');

  const r = await cli(['--db', store, 'setup'], ['cosy', 'light', 'https://compile.example.test/v1', 'test-model', 'sk-looks-like-a-key!', 'MY_COMPILE_KEY']);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /Choose one of warm, careful, light/);
  assert.match(r.out, /does not look like a variable name/);
  const cfg = JSON.parse(readFileSync(join(dir, 'valise.json'), 'utf8'));
  assert.equal(cfg.preset, 'light');
  assert.deepEqual(cfg.compile, { base_url: 'https://compile.example.test/v1', model: 'test-model', api_key_env: 'MY_COMPILE_KEY' });
  assert.equal(statSync(join(dir, 'valise.json')).mode & 0o777, 0o600);
  assert.doesNotMatch(readFileSync(join(dir, 'valise.json'), 'utf8'), /sk-looks/);
  const st = await cli(['--db', store, 'status']);
  assert.match(st.out, /compile:\s+configured\s+host compile\.example\.test\s+model test-model\s+key variable MY_COMPILE_KEY \(not set/);
  assert.match(st.out, /preset:\s+light\s/);
});

test('valise --help lists at most eight everyday commands; help advanced lists the rest', async () => {
  const r = await cli(['--help']);
  const everyday = r.out.split('Everyday:')[1]!.split('More commands')[0]!.split('\n').filter((l) => /^  \S/.test(l));
  assert.ok(everyday.length <= 8, everyday.join('\n'));
  const adv = await cli(['help', 'advanced']);
  assert.equal(adv.code, 0);
  for (const c of ['migrate import', 'intake accept', 'iam simulate', 'tier', 'export']) assert.ok(adv.out.includes(c), c);
});

test('valise inspect injections shows, per injection, the items with trigger, gate, channels and score parts', async (t) => {
  const { store } = temp(t);
  const d = (await startDaemon({ store, idleExitSeconds: 60 }))!;
  t.after(() => d.close());
  const svc = d.service;
  const s = svc.sessionOpen({ agent: 'claude-code', host_session_id: 'inspect' });
  const it = seedItem(svc.db, '我对猫毛过敏，家里不能养猫', 'fact');
  svc.turnUser({ session_id: s.session_id, text: '我对猫毛过敏，周末朋友家有猫我该怎么办？' });
  const r = await cli(['--db', store, 'inspect', 'injections']);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, new RegExp(`${it.item_id}  trigger user_message  gate open:relevance  score [0-9.]+  via [a-z+]+  parts importance=[0-9.]+ evidence=[0-9.]+ use=[0-9.]+ recency=[0-9.]+ relevance=[0-9.]+`));
  assert.doesNotMatch(r.out, /家里不能养猫/, 'the list shows no content');
});

function mcpPair(store: string, hostPid: number) {
  const input = new PassThrough();
  const output = new PassThrough();
  const done = runMcpServer({ store, input, output, hostPid, connect: { spawn: false } });
  const lines = createInterface({ input: output })[Symbol.asyncIterator]();
  let id = 0;
  const rpc = async (method: string, params?: unknown) => {
    input.write(JSON.stringify({ jsonrpc: '2.0', id: ++id, method, ...(params !== undefined && { params }) }) + '\n');
    return JSON.parse((await lines.next()).value as string);
  };
  const tool = async (name: string, args: unknown) => JSON.parse((await rpc('tools/call', { name, arguments: args })).result.content[0].text);
  return { rpc, tool, close: () => { input.end(); return done; } };
}

test('MCP: two parallel sessions each bind to their own session by host pid; unbound pid falls back and says so', async (t) => {
  const { store } = temp(t);
  const d = (await startDaemon({ store, idleExitSeconds: 60 }))!;
  t.after(() => d.close());
  const svc = d.service;
  const a = svc.sessionOpen({ agent: 'claude-code', host_session_id: 'host-A' });
  const b = svc.sessionOpen({ agent: 'claude-code', host_session_id: 'host-B' });
  svc.bind('claude-code', 50001, 'host-A');
  svc.bind('claude-code', 50002, 'host-B');
  seedItem(svc.db, '我的自行车是一辆蓝色的公路车');
  svc.turnUser({ session_id: a.session_id, text: '请记住：我每天骑车上班' });
  svc.turnUser({ session_id: b.session_id, text: 'hello from B' });
  const ma = mcpPair(store, 50001);
  const mb = mcpPair(store, 50002);
  const mx = mcpPair(store, 59999);
  const init = await ma.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } });
  assert.equal(init.result.serverInfo.name, 'valisememo');
  const list = await ma.rpc('tools/list');
  assert.deepEqual(list.result.tools.map((x: { name: string }) => x.name), [
    'memory_search', 'memory_remember', 'memory_correct', 'memory_forget', 'memory_view', 'archive_lookup',
  ]);
  // A's current turn asked to remember; B's did not: the binding decides whose words count.
  const [ra, rb] = await Promise.all([ma.tool('memory_remember', { text: '我每天骑车上班' }), mb.tool('memory_remember', { text: '我每天骑车上班' })]);
  assert.deepEqual([ra.binding, ra.status], ['pid', 'remembered']);
  assert.deepEqual([rb.binding, rb.status], ['pid', 'clarify']);
  const sx = await mx.tool('memory_search', { query: '自行车' });
  assert.equal(sx.binding, 'fallback');
  assert.match(JSON.stringify(sx.results), /公路车/);
  const audits = svc.db.prepare("SELECT target, after FROM audit_log WHERE action LIKE 'mcp_%' ORDER BY rowid").all() as { target: string; after: string }[];
  assert.deepEqual(audits.map((x) => JSON.parse(x.after).binding), ['pid', 'pid', 'fallback']);
  const bad = await ma.rpc('tools/call', { name: 'memory_delete_all', arguments: {} });
  assert.equal(bad.error.code, -32602);
  await Promise.all([ma.close(), mb.close(), mx.close()]);
});

test('MCP: daemon down → the tool answers unavailable instead of hanging', async (t) => {
  const { store } = temp(t);
  const m = mcpPair(store, 1234);
  const r = await m.rpc('tools/call', { name: 'memory_search', arguments: { query: 'x' } });
  assert.equal(r.result.isError, true);
  assert.equal(JSON.parse(r.result.content[0].text).status, 'unavailable');
  await m.close();
});

test('valise mcp runs as a stdio subprocess (initialize, tools/list)', async (t) => {
  const { store } = temp(t);
  const child = spawn(process.execPath, ['--experimental-sqlite', '--no-warnings', VALISE, 'mcp', '--store', store], { stdio: ['pipe', 'pipe', 'ignore'] });
  t.after(() => child.kill());
  const lines = createInterface({ input: child.stdout! })[Symbol.asyncIterator]();
  child.stdin!.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }) + '\n');
  child.stdin!.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  child.stdin!.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }) + '\n');
  const first = JSON.parse((await lines.next()).value as string);
  const second = JSON.parse((await lines.next()).value as string);
  assert.equal(first.result.protocolVersion, '2025-06-18');
  assert.equal(second.result.tools.length, 6);
  child.stdin!.end();
});

test('R1-1 & R1-2: MCP exposes memory_correct, memory_view and archive_lookup; valise status surfaces dropped batch counts', async (t) => {
  const { store } = temp(t);
  const d = (await startDaemon({ store, idleExitSeconds: 60 }))!;
  t.after(() => d.close());
  const svc = d.service;
  const s = svc.sessionOpen({ agent: 'claude-code', host_session_id: 'host-r1' });
  svc.bind('claude-code', 51234, 'host-r1');
  // Seed after sessionOpen so the item is recalled into injections.rendered (profile items are excluded from turn recall).
  seedItem(svc.db, '周报默认使用蓝灰色主题', 'fact');

  svc.turnUser({ session_id: s.session_id, text: '关于周报主题，平时该注意什么？' });
  const mcp = mcpPair(store, 51234);

  const viewed = await mcp.tool('memory_view', { turn: 'current' });
  assert.equal(viewed.binding, 'pid');
  assert.equal(viewed.status, 'found');
  assert.match(viewed.memory, /蓝灰色主题/);

  svc.turnUser({ session_id: s.session_id, text: '不对，周报默认使用墨绿色主题，以后都按墨绿色。' });
  const corrected = await mcp.tool('memory_correct', {
    target: '周报主题',
    mode: 'long_term',
    evidence: '不对，周报默认使用墨绿色主题，以后都按墨绿色。',
    replacement: '墨绿色主题',
  });
  assert.equal(corrected.binding, 'pid');
  assert.equal(corrected.status, 'corrected');

  const archived = await mcp.tool('archive_lookup', { query: '墨绿色主题' });
  assert.equal(archived.binding, 'pid');
  assert.equal(archived.status, 'ok');
  assert.ok(Array.isArray(archived.results) && archived.results.some((r: { excerpt?: string }) => /墨绿色/.test(r.excerpt ?? '')));
  await mcp.close();

  audit(svc.db, 'compiler', 'experience_batch', 'compile', undefined, {
    from_rowid: 0, to_rowid: 1, location: 'cloud', records: 1, created: 0, superseded: 0, rewritten: 0,
    fallbacks: { supersede_to_add: 0, evidence_dedup: 0, change_dropped: 2, profile_id_dropped: 1 },
  });
  const st = await cli(['--db', store, 'status']);
  assert.equal(st.code, 0, st.err);
  assert.match(st.out, /batches:\s+last 1: 2 change_dropped\s+1 profile_id_dropped/);
});

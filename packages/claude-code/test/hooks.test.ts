// Recorded (synthetic) Claude Code hook JSON fed to the real hook script.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import { callService } from '@valisememo/core/client';
import { serviceBuildId, socketPathFor } from '@valisememo/core/paths';
import { openStore } from '@valisememo/core/store';
// Test seeding only: store internals are not a package export, so they are read next to core's `./store` entry.
const storeModule = (file: string) => import(new URL(file, import.meta.resolve('@valisememo/core/store')).href);
const { createItem } = await storeModule('./items.ts') as typeof import('../../core/src/store/items.ts');
const { appendRecord, openSession } = await storeModule('./records.ts') as typeof import('../../core/src/store/records.ts');

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const HOOK = join(ROOT, 'hooks', 'hook.mjs');
const fixture = (name: string) => JSON.parse(readFileSync(join(ROOT, 'test', 'fixtures', `${name}.json`), 'utf8'));

function temp(t: { after(fn: () => unknown): void }) {
  const dir = mkdtempSync(join(tmpdir(), 'valise-cc-'));
  const data = join(dir, 'plugin-data');
  mkdirSync(data);
  const store = join(data, 'memory.db');
  t.after(async () => {
    await callService(store, 'shutdown', {}, { spawn: false, checkBuild: false, timeoutMs: 300 }).catch(() => {});
    await new Promise((r) => setTimeout(r, 100));
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, data, store };
}

function runHook(input: unknown, env: Record<string, string | undefined>): Promise<{ code: number | null; out: string; err: string; ms: number }> {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const child = spawn(process.execPath, ['--no-warnings', HOOK], { env: { PATH: process.env.PATH, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    child.on('close', (code) => resolve({ code, out, err, ms: Date.now() - t0 }));
    child.stdin.end(typeof input === 'string' ? input : JSON.stringify(input));
  });
}

function seed(store: string, gist: string, kind: 'fact' | 'boundary' | 'preference' = 'fact') {
  const db = openStore(store);
  const s = openSession(db, 'seed');
  const r = appendRecord(db, { session_id: s, role: 'user', source: 'user', content: gist });
  createItem(db, { partition: 'user', kind, gist, source_type: 'user_stated', status: 'confirmed', importance: 2, evidence: [r.record_id] });
  db.close();
}

test('plugin manifest, hooks.json and .mcp.json have the documented shape', () => {
  const plugin = JSON.parse(readFileSync(join(ROOT, '.claude-plugin', 'plugin.json'), 'utf8'));
  assert.match(plugin.name, /^[a-z0-9-]+$/);
  const hooks = JSON.parse(readFileSync(join(ROOT, 'hooks', 'hooks.json'), 'utf8')).hooks;
  assert.deepEqual(Object.keys(hooks).sort(), ['PostToolUseFailure', 'PreCompact', 'PreToolUse', 'SessionEnd', 'SessionStart', 'Stop', 'UserPromptSubmit']);
  for (const [, entries] of Object.entries(hooks) as [string, { hooks: { command: string; args: string[] }[] }[]][]) {
    assert.equal(entries[0]!.hooks[0]!.command, 'node');
    assert.deepEqual(entries[0]!.hooks[0]!.args, ['--no-warnings', '${CLAUDE_PLUGIN_ROOT}/hooks/hook.mjs']);
  }
  const mcp = JSON.parse(readFileSync(join(ROOT, '.mcp.json'), 'utf8'));
  assert.deepEqual(mcp.mcpServers.valisememo.args, ['--no-warnings', '${CLAUDE_PLUGIN_ROOT}/hooks/mcp.mjs']);
});

test('a session through every event: auto-start, context only where allowed, never a permission decision', async (t) => {
  const { data, store } = temp(t);
  seed(store, '我膝盖不好，爬山时要带护膝');
  const env = { CLAUDE_PLUGIN_DATA: data };

  const start = await runHook(fixture('session-start'), env);
  assert.equal(start.code, 0, start.err);
  const so = JSON.parse(start.out);
  assert.equal(so.hookSpecificOutput.hookEventName, 'SessionStart');
  assert.match(so.hookSpecificOutput.additionalContext, /<memory-profile>[\s\S]*护膝/);
  assert.ok(existsSync(socketPathFor(store)), 'the first hook started valised');

  // Created after the profile froze: recall must bring it on the related prompt.
  seed(store, '我周末一般和朋友去香山爬山', 'fact');
  const prompt = await runHook(fixture('user-prompt'), env);
  assert.equal(prompt.code, 0, prompt.err);
  const po = JSON.parse(prompt.out);
  assert.equal(po.hookSpecificOutput.hookEventName, 'UserPromptSubmit');
  assert.match(po.hookSpecificOutput.additionalContext, /^<memory now="[^"]+">[\s\S]*香山[\s\S]*<\/memory>$/);
  assert.ok(po.hookSpecificOutput.additionalContext.length < 10_000);

  seed(store, '不要用 rm -rf 删除 build 目录，用 npm run clean', 'boundary');
  const tool = await runHook(fixture('pre-tool'), env);
  assert.equal(tool.code, 0, tool.err);
  const to = JSON.parse(tool.out);
  assert.equal(to.hookSpecificOutput.hookEventName, 'PreToolUse');
  assert.match(to.hookSpecificOutput.additionalContext, /npm run clean/);
  assert.equal(to.hookSpecificOutput.permissionDecision, undefined);
  assert.equal(to.hookSpecificOutput.updatedInput, undefined);
  const again = await runHook(fixture('pre-tool'), env);
  assert.equal(again.out, '', 'the same constraint is not repeated in this session');

  for (const name of ['stop', 'pre-compact', 'session-end']) {
    const r = await runHook(fixture(name), env);
    assert.equal(r.code, 0, r.err);
    assert.equal(r.out, '', `${name} prints nothing`);
  }
  const db = openStore(store);
  const assistant = db.prepare("SELECT content, source_agent FROM records WHERE role = 'assistant'").get() as { content: string; source_agent: string };
  assert.deepEqual([assistant.content, assistant.source_agent], ['可以去香山，记得带护膝。', 'claude-code']);
  assert.ok(db.prepare("SELECT 1 FROM sessions WHERE host_session_id = ? AND end_ts IS NOT NULL").get(fixture('session-end').session_id));
  db.close();

  const timing = readFileSync(join(data, 'hook-timing.ndjson'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(timing.length, 7);
  assert.ok(timing.every((x) => x.ok === true && typeof x.ms === 'number'));
  assert.doesNotMatch(JSON.stringify(timing), /香山|护膝|rm -rf/, 'timing holds no content');
});

test('hook-safe failure paths all exit 0 with no output', async (t) => {
  const { dir, data, store } = temp(t);
  // No store configured.
  const none = await runHook(fixture('user-prompt'), {});
  assert.deepEqual([none.code, none.out], [0, '']);
  // Garbage on stdin.
  const garbage = await runHook('{not json', { CLAUDE_PLUGIN_DATA: data });
  assert.deepEqual([garbage.code, garbage.out], [0, '']);
  // Core cannot be found.
  const nocore = await runHook(fixture('user-prompt'), { CLAUDE_PLUGIN_DATA: data, VALISE_CORE_DIR: join(dir, 'missing-core') });
  assert.deepEqual([nocore.code, nocore.out], [0, '']);

  // A daemon that answers hello but fails every call.
  const path = socketPathFor(store);
  const server = createServer((sock) => {
    createInterface({ input: sock }).on('line', (line) => {
      const m = JSON.parse(line);
      sock.write(JSON.stringify(m.method === 'hello' ? { id: m.id, result: { build: serviceBuildId() } } : { id: m.id, error: { name: 'SqliteError', message: 'disk I/O error' } }) + '\n');
    });
  });
  await new Promise<void>((r) => server.listen(path, () => r()));
  const failing = await runHook(fixture('user-prompt'), { CLAUDE_PLUGIN_DATA: data });
  assert.deepEqual([failing.code, failing.out], [0, '']);
  await new Promise<void>((r) => server.close(() => r()));

  // A daemon that accepts and never answers: the hook gives up within its deadline.
  const hang = createServer((sock) => sock.resume()); // reads, never answers
  await new Promise<void>((r) => hang.listen(path, () => r()));
  const slow = await runHook(fixture('user-prompt'), { CLAUDE_PLUGIN_DATA: data, VALISE_HOOK_CONNECT_MS: '300' });
  assert.deepEqual([slow.code, slow.out], [0, '']);
  assert.ok(slow.ms < 3000, `gave up after ${slow.ms} ms`);
  await new Promise<void>((r) => hang.close(() => r()));

  const timing = readFileSync(join(data, 'hook-timing.ndjson'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.ok(timing.some((x) => x.ok === false && x.error));
});

test('a prompt before any SessionStart (daemon was down then) opens the session and still answers', async (t) => {
  const { data, store } = temp(t);
  const r = await runHook({ ...fixture('user-prompt'), session_id: 'no-start-seen' }, { CLAUDE_PLUGIN_DATA: data });
  assert.equal(r.code, 0, r.err);
  const db = openStore(store);
  assert.ok(db.prepare("SELECT 1 FROM v2_sessions WHERE host_session_id = 'no-start-seen'").get());
  assert.ok(db.prepare("SELECT 1 FROM records WHERE source = 'user' AND source_agent = 'claude-code'").get());
  db.close();
});

test('R1-1: SessionStart physically omits private care items and PostToolUseFailure captures failed tool summaries', async (t) => {
  const { data, store } = temp(t);
  const db0 = openStore(store);
  const s0 = openSession(db0, 'seed-care');
  const r0 = appendRecord(db0, { session_id: s0, role: 'user', source: 'user', content: '我对芒果严重过敏' });
  createItem(db0, {
    partition: 'user',
    kind: 'boundary',
    gist: '用户对芒果严重过敏，必须避开芒果成分',
    source_type: 'user_stated',
    status: 'confirmed',
    importance: 4,
    visibility: 'private',
    category: 'health',
    evidence: [r0.record_id],
  });
  db0.close();

  const env = { CLAUDE_PLUGIN_DATA: data };
  const start = await runHook({ ...fixture('session-start'), session_id: 'cc-care-iso' }, env);
  assert.equal(start.code, 0, start.err);
  const so = JSON.parse(start.out);
  assert.doesNotMatch(so.hookSpecificOutput.additionalContext, /芒果|<care>/, 'SessionStart must never freeze irreversible private care');

  const ext = await runHook({
    hook_event_name: 'UserPromptSubmit',
    session_id: 'cc-care-iso',
    prompt: '帮我同事写一封发给客户确认甜品菜单的邮件',
  }, env);
  assert.equal(ext.code, 0, ext.err);
  if (ext.out) assert.doesNotMatch(ext.out, /芒果/);

  const fail = await runHook({
    hook_event_name: 'PostToolUseFailure',
    session_id: 'cc-care-iso',
    tool_name: 'Bash',
    tool_input: { command: 'npm run build' },
    error: 'error: ECONNREFUSED 127.0.0.1:8080',
  }, env);
  assert.deepEqual([fail.code, fail.out], [0, '']);

  const db = openStore(store);
  const toolRow = db.prepare("SELECT role, source, content, meta FROM records WHERE role = 'tool' ORDER BY rowid DESC LIMIT 1").get() as
    { role: string; source: string; content: string; meta: string } | undefined;
  assert.ok(toolRow);
  assert.equal(toolRow.source, 'tool:Bash');
  assert.match(toolRow.content, /ECONNREFUSED/);
  assert.equal(JSON.parse(toolRow.meta).is_error, true);
  db.close();
});

test('anti-pollution guard skips CI, headless, orchestrator, subagent, and task-notification turns cleanly', async (t) => {
  const { data, store } = temp(t);
  openStore(store).close();
  const baseEnv = { CLAUDE_PLUGIN_DATA: data };

  const blockedCases = [
    { name: 'ci', input: fixture('user-prompt'), env: { ...baseEnv, CI: 'true' } },
    { name: 'headless', input: fixture('user-prompt'), env: { ...baseEnv, CLAUDE_CODE_ENTRYPOINT: 'sdk-cli' } },
    { name: 'orchestrator', input: fixture('user-prompt'), env: { ...baseEnv, CONDUCTOR_WORKSPACE_ID: 'ws-1' } },
    { name: 'subagent', input: { ...fixture('user-prompt'), is_subagent: true }, env: baseEnv },
    {
      name: 'task_notification',
      input: { hook_event_name: 'UserPromptSubmit', session_id: 'notif-sess', prompt: '<task-notification><status>completed</status></task-notification>' },
      env: baseEnv,
    },
  ];

  for (const c of blockedCases) {
    const r = await runHook(c.input, c.env);
    assert.deepEqual([r.code, r.out], [0, ''], `${c.name} must exit 0 with no context`);
  }

  const db = openStore(store);
  assert.equal((db.prepare('SELECT count(*) AS n FROM records').get() as { n: number }).n, 0);
  db.close();

  const timing = readFileSync(join(data, 'hook-timing.ndjson'), 'utf8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l) as { skipped?: string });
  assert.deepEqual(timing.map((x) => x.skipped), ['ci', 'headless', 'orchestrator', 'subagent', 'task_notification']);
});

test('Claude Code UserPromptSubmit deduplicates repeated per-turn recalls and resets after PreCompact', async (t) => {
  const { data, store } = temp(t);
  const env = { CLAUDE_PLUGIN_DATA: data };

  const start = await runHook({ ...fixture('session-start'), session_id: 'cc-dedupe' }, env);
  assert.equal(start.code, 0, start.err);

  // Seed after SessionStart so it is recalled per-turn rather than frozen in profile.
  seed(store, '我每周六早上固定去玉渊潭公园晨跑五公里', 'fact');

  const turn1 = await runHook({
    hook_event_name: 'UserPromptSubmit',
    session_id: 'cc-dedupe',
    prompt: '这周六晨跑想去玉渊潭公园，有什么要注意的？',
  }, env);
  assert.equal(turn1.code, 0, turn1.err);
  assert.match(JSON.parse(turn1.out).hookSpecificOutput.additionalContext, /玉渊潭公园/);

  const turn2 = await runHook({
    hook_event_name: 'UserPromptSubmit',
    session_id: 'cc-dedupe',
    prompt: '对了，这周六去玉渊潭公园晨跑要穿厚点吗？',
  }, env);
  assert.equal(turn2.code, 0, turn2.err);
  assert.equal(turn2.out, '', 'already-recalled fact should not be repeated in the same session');

  const compact = await runHook({ hook_event_name: 'PreCompact', session_id: 'cc-dedupe' }, env);
  assert.deepEqual([compact.code, compact.out], [0, '']);

  const turn3 = await runHook({
    hook_event_name: 'UserPromptSubmit',
    session_id: 'cc-dedupe',
    prompt: '玉渊潭公园晨跑一般几点出发比较好？',
  }, env);
  assert.equal(turn3.code, 0, turn3.err);
  assert.match(JSON.parse(turn3.out).hookSpecificOutput.additionalContext, /玉渊潭公园/, 'recall should resume after PreCompact');
});

test('Claude Code UserPromptSubmit declares the dm occasion: a private timeline row shows, marked', async (t) => {
  // AG-3 round 3: the agenda block shows private rows only on a host-declared dm turn.
  const { data, store } = temp(t);
  writeFileSync(join(data, 'valise.json'), JSON.stringify({ compile: { agenda: true } }));
  const env = { CLAUDE_PLUGIN_DATA: data };
  const start = await runHook({ ...fixture('session-start'), session_id: 'cc-dm' }, env);
  assert.equal(start.code, 0, start.err);
  const db = openStore(store);
  const s = openSession(db, 'seed-dm');
  const r = appendRecord(db, { session_id: s, role: 'user', source: 'user', content: '我要去做心理咨询。' });
  const now = Math.floor(Date.now() / 1000);
  createItem(db, { partition: 'user', kind: 'plan', tier: 'agenda', gist: '去做心理咨询', source_type: 'user_stated', status: 'confirmed', importance: 2,
    visibility: 'private', category: 'health', occurs_from_ts: now + 86_400, occurs_to_ts: now + 86_400, occurs_precision: 'day', evidence: [r.record_id] });
  db.close();
  const turn = await runHook({ hook_event_name: 'UserPromptSubmit', session_id: 'cc-dm', prompt: '明天有什么安排？' }, env);
  assert.equal(turn.code, 0, turn.err);
  const ctx = JSON.parse(turn.out).hookSpecificOutput.additionalContext;
  assert.match(ctx, /, private\] 去做心理咨询/, ctx);
});

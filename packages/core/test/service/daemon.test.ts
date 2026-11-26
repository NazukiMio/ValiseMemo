import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { callService, connectService, type ServiceClient } from '../../src/service/client.ts';
import { startDaemon } from '../../src/service/daemon.ts';
import { DAEMON_ENTRY, lockPathFor, serviceBuildId, socketPathFor } from '../../src/service/paths.ts';
import { openStore } from '../../src/store/db.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function tempStore(t: { after(fn: () => void): void }, config?: object) {
  const dir = mkdtempSync(join(tmpdir(), 'valised-'));
  const store = join(dir, 'memory.db');
  if (config) writeFileSync(join(dir, 'valise.json'), JSON.stringify(config));
  t.after(async () => {
    // Stop a daemon a test left running, then remove the directory.
    await callService(store, 'shutdown', {}, { spawn: false, checkBuild: false, timeoutMs: 300 }).catch(() => {});
    await sleep(100);
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, store };
}

async function waitFor(cond: () => boolean, ms = 4000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await sleep(25);
  }
}

test('any client call auto-starts the daemon; it exits after the idle timeout and cleans up', async (t) => {
  const { store } = tempStore(t, { idle_exit_seconds: 1 });
  const s = await callService<{ session_id: string; context: string }>(store, 'session.open', { agent: 'claude-code', host_session_id: 'auto' }, { timeoutMs: 5000 });
  assert.match(s.session_id, /^vs_/);
  const st = await callService<{ pid: number; store: string }>(store, 'status', {}, { spawn: false });
  assert.ok(st.pid > 0 && st.pid !== process.pid);
  assert.ok(existsSync(lockPathFor(store)));
  await waitFor(() => !existsSync(lockPathFor(store)) && !existsSync(socketPathFor(store)), 6000);
  await assert.rejects(callService(store, 'status', {}, { spawn: false, timeoutMs: 300 }), /not running|did not come up/);
});

test('two clients calling at once are safe: every turn is stored once, ticks are unique', async (t) => {
  const { store } = tempStore(t);
  const d = (await startDaemon({ store, idleExitSeconds: 60 }))!;
  t.after(() => d.close());
  const [a, b] = await Promise.all([connectService(store, { spawn: false }), connectService(store, { spawn: false })]);
  const sa = await a.call<{ session_id: string }>('session.open', { agent: 'claude-code', host_session_id: 'A' });
  const sb = await b.call<{ session_id: string }>('session.open', { agent: 'claude-code', host_session_id: 'B' });
  const run = (c: ServiceClient, sid: string, tag: string) => Promise.all(Array.from({ length: 40 }, (_, i) =>
    c.call('turn.user', { session_id: sid, text: `${tag} message ${i}` }).then(() => c.call('turn.assistant', { session_id: sid, text: `${tag} reply ${i}` }))));
  await Promise.all([run(a, sa.session_id, 'A'), run(b, sb.session_id, 'B'), run(a, sb.session_id, 'shared')]);
  a.close();
  b.close();
  const db = d.service.db;
  const users = db.prepare("SELECT content, tick FROM records WHERE source = 'user'").all() as { content: string; tick: number }[];
  assert.equal(users.length, 120);
  assert.equal(new Set(users.map((u) => u.content)).size, 120);
  assert.equal(new Set(users.map((u) => u.tick)).size, 120);
  assert.equal((db.prepare("SELECT count(*) n FROM records WHERE role = 'assistant'").get() as { n: number }).n, 120);
});

test('kill -9 during a load loses no acknowledged turn; a stale lock is recovered by the next start', async (t) => {
  const { store } = tempStore(t);
  const child = spawn(process.execPath, ['--experimental-sqlite', '--no-warnings', DAEMON_ENTRY, '--store', store], { stdio: 'ignore' });
  await waitFor(() => existsSync(socketPathFor(store)));
  const c = await connectService(store, { spawn: false });
  const s = await c.call<{ session_id: string }>('session.open', { agent: 'claude-code', host_session_id: 'crash' });
  const acked: string[] = [];
  let i = 0;
  const pump = (async () => {
    for (;;) {
      const text = `durable message ${i++}`;
      try {
        await c.call('turn.user', { session_id: s.session_id, text });
        acked.push(text);
      } catch {
        return;
      }
    }
  })();
  await waitFor(() => acked.length >= 25);
  child.kill('SIGKILL');
  await pump;
  c.close();
  assert.ok(existsSync(lockPathFor(store)), 'the killed daemon left its lock');
  const db = openStore(store);
  const stored = new Set((db.prepare("SELECT content FROM records WHERE source = 'user'").all() as { content: string }[]).map((r) => r.content));
  db.close();
  for (const text of acked) assert.ok(stored.has(text), `lost ${text}`);
  // Next client: stale lock and socket are cleared and a new daemon serves the same session.
  const again = await callService<{ session_id: string }>(store, 'session.open', { agent: 'claude-code', host_session_id: 'crash' }, { timeoutMs: 5000 });
  assert.equal(again.session_id, s.session_id);
});

test('a daemon running other service code is asked to exit and replaced', async (t) => {
  const { store } = tempStore(t);
  const path = socketPathFor(store);
  let shutdownAsked = false;
  const old = createServer((sock) => {
    createInterface({ input: sock }).on('line', (line) => {
      const m = JSON.parse(line);
      if (m.method === 'hello') sock.write(JSON.stringify({ id: m.id, result: { build: 'old-build', protocol: 1 } }) + '\n');
      if (m.method === 'shutdown') {
        shutdownAsked = true;
        sock.write(JSON.stringify({ id: m.id, result: {} }) + '\n');
        old.close();
        sock.destroy();
      }
    });
  });
  await new Promise<void>((r) => old.listen(path, () => r()));
  const c = await connectService(store, { timeoutMs: 5000 });
  const hello = await c.call<{ build: string }>('hello');
  c.close();
  assert.ok(shutdownAsked);
  assert.equal(hello.build, serviceBuildId());
});

test('session.close starts the batch compile in the daemon without waiting; the hook-side call returns at once', async (t) => {
  const { store } = tempStore(t, { compile: { base_url: 'https://compile.example.test/v1', model: 'test-model', api_key_env: 'TEST_COMPILE_KEY', delay_seconds: 0 } });
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const fetchImpl = (async (_u: unknown, init?: RequestInit) => {
    await gate;
    const data = JSON.parse(JSON.parse(String(init!.body)).messages[1].content) as { records: { record_id: string; source: string; text: string }[] };
    const u = data.records.find((r) => r.source === 'user')!;
    const reply = { changes: [{ op: 'add', id: 'c1', kind: 'fact', gist: '用户养了一只叫团子的仓鼠', status: 'confirmed', evidence: [{ record_id: u.record_id, quote: u.text.slice(0, 12) }] }] };
    return new Response(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(reply) } }] }));
  }) as typeof fetch;
  const d = (await startDaemon({ store, env: { TEST_COMPILE_KEY: 'sk-test' }, fetchImpl, idleExitSeconds: 60 }))!;
  const c = await connectService(store, { spawn: false });
  t.after(() => { release(); c.close(); return d.close(); });
  const s = await c.call<{ session_id: string }>('session.open', { agent: 'claude-code', host_session_id: 'compile' });
  await c.call('turn.user', { session_id: s.session_id, text: '我养了一只叫团子的仓鼠，它很爱吃葵花籽。' });
  await c.call('turn.assistant', { session_id: s.session_id, text: '团子听起来很可爱。' });
  const t0 = Date.now();
  await c.call('session.close', { session_id: s.session_id, reason: 'prompt_input_exit' });
  assert.ok(Date.now() - t0 < 200, 'close does not wait for compile');
  assert.equal((d.service.db.prepare('SELECT count(*) n FROM items').get() as { n: number }).n, 0);
  release();
  await waitFor(() => (d.service.db.prepare('SELECT count(*) n FROM items').get() as { n: number }).n === 1).catch((e) => { console.log('STATE', d.service.db.prepare("SELECT value FROM flags WHERE name = 'service_compile_state'").get()); throw e; });
  c.close();
});

const VALISE_BIN = new URL('../../bin/valise.mjs', import.meta.url).pathname;
const CLOCK_ENTRY = new URL('../support/valised-clock.mjs', import.meta.url).pathname;

test('the production daemon ignores the old test clock variable', async (t) => {
  const { store } = tempStore(t);
  const child = spawn(process.execPath, ['--experimental-sqlite', '--no-warnings', DAEMON_ENTRY, '--store', store], {
    stdio: 'ignore', env: { ...process.env, VALISE_TEST_CLOCK_OFFSET_SECONDS: '86400' },
  });
  t.after(() => child.kill());
  await waitFor(() => existsSync(socketPathFor(store)));
  const st = await callService<{ clock_offset_seconds: number }>(store, 'status', {}, { spawn: false });
  assert.equal(st.clock_offset_seconds, 0);
});

test('the test clock offset shifts the daemon clock, shows in status and marks every audit row', async (t) => {
  const { store } = tempStore(t);
  const child = spawn(process.execPath, ['--experimental-sqlite', '--no-warnings', CLOCK_ENTRY, '--store', store, '--clock-offset', '86400'], {
    stdio: 'ignore',
  });
  t.after(() => child.kill());
  await waitFor(() => existsSync(socketPathFor(store)));
  const st = await callService<{ clock_offset_seconds: number }>(store, 'status', {}, { spawn: false });
  assert.equal(st.clock_offset_seconds, 86400);
  await callService(store, 'session.open', { agent: 'claude-code', host_session_id: 'clock' }, { spawn: false });
  const db = openStore(store);
  const start = (db.prepare('SELECT start_ts FROM sessions').get() as { start_ts: number }).start_ts;
  const audit = db.prepare("SELECT after FROM audit_log WHERE action = 'privacy_default'").get() as { after: string };
  db.close();
  assert.ok(start - Math.floor(Date.now() / 1000) > 86000, 'session time is a day ahead');
  assert.equal(JSON.parse(audit.after).test_clock_offset_seconds, 86400);
  assert.ok(readFileSync(lockPathFor(store), 'utf8').includes(String(child.pid)));
  const cli = spawnSync(process.execPath, ['--experimental-sqlite', '--no-warnings', VALISE_BIN, '--db', store, 'status'], { encoding: 'utf8' });
  assert.match(cli.stdout, /WARNING: +test clock offset active \(86400 s, started from a test entry\)/);
});

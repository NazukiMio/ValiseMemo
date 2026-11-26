// C2: two clients cold-starting one store get one daemon; a live lock owner that is still starting is waited for,
// never taken over; socket directories another user could plant are refused.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { callService } from '../../src/service/client.ts';
import { startDaemon } from '../../src/service/daemon.ts';
import { ensureSocketDir, fallbackSocketDir, lockPathFor, socketDirProblem, socketPathFor } from '../../src/service/paths.ts';
import { openStore } from '../../src/store/db.ts';
import { MIGRATIONS } from '../../src/store/schema.ts';

/** Shuts down whatever daemon answers for the store until none has for 1.5 s (a late-starting spawn may follow). */
async function drain(store: string): Promise<void> {
  let quiet = Date.now();
  while (Date.now() - quiet < 1500) {
    const r = await callService(store, 'shutdown', {}, { spawn: false, timeoutMs: 300 }).then(() => true, () => false);
    if (r) quiet = Date.now();
    await new Promise((res) => setTimeout(res, 100));
  }
}

function tempDir(t: { after(fn: () => void): void }): string {
  const dir = mkdtempSync(join(tmpdir(), 'valise-cold-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('two clients cold-starting one store: both answered by one daemon, no migration error, latest schema', async (t) => {
  const dir = tempDir(t);
  for (let i = 0; i < 4; i++) {
    const store = join(dir, `c${i}`, 'm.db');
    mkdirSync(join(dir, `c${i}`));
    const open = () => callService<{ session_id: string }>(store, 'session.open', { agent: 'claude-code', host_session_id: `h${Math.random()}` }, { timeoutMs: 6000 });
    const [a, b] = await Promise.all([open(), open()]);
    assert.ok(a.session_id && b.session_id);
    const st = await callService<{ pid: number }>(store, 'status', {}, { spawn: false });
    const lock = JSON.parse(readFileSync(lockPathFor(store), 'utf8')) as { pid: number };
    assert.equal(lock.pid, st.pid);
    await drain(store);
    const log = readFileSync(join(dir, `c${i}`, 'valised.log'), 'utf8');
    assert.doesNotMatch(log, /Error/, log);
    const db = openStore(store);
    assert.equal((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, MIGRATIONS.length);
    db.close();
  }
});

test('a live lock owner that never opens its socket is waited for, then taken over; a running daemon never is', async (t) => {
  const dir = tempDir(t);
  const store = join(dir, 'm.db');
  const sleeper = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' });
  t.after(() => sleeper.kill());
  writeFileSync(lockPathFor(store), JSON.stringify({ pid: sleeper.pid, socket: socketPathFor(store) }));
  const t0 = Date.now();
  const d = await startDaemon({ store, lockWaitMs: 400 });
  assert.ok(d, 'a live pid that never opens its socket is hung: taken over after the wait');
  t.after(() => d.close());
  assert.ok(Date.now() - t0 >= 380, 'it waited for the owner first');
  assert.equal(await startDaemon({ store, lockWaitMs: 400 }), null, 'a running daemon is never taken over');
});

function daemonsFor(store: string): number {
  try {
    return execFileSync('pgrep', ['-f', `valised.mjs --store ${store}`], { encoding: 'utf8' }).trim().split('\n').filter(Boolean).length;
  } catch {
    return 0;
  }
}

test('behind a stale lock naming a live non-daemon process, two concurrent cold starts end with one reachable daemon', async (t) => {
  const dir = tempDir(t);
  const sleeper = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
  t.after(() => sleeper.kill());
  for (let i = 0; i < 3; i++) {
    const store = join(dir, `s${i}`, 'm.db');
    mkdirSync(join(dir, `s${i}`));
    writeFileSync(lockPathFor(store), JSON.stringify({ pid: sleeper.pid, socket: socketPathFor(store) }));
    const open = () => callService<{ session_id: string }>(store, 'session.open', { agent: 'claude-code', host_session_id: `h${Math.random()}` }, { timeoutMs: 6000 });
    const t0 = Date.now();
    const [a, b] = await Promise.all([open(), open()]);
    assert.ok(a.session_id && b.session_id);
    assert.ok(Date.now() - t0 < 4000, `took ${Date.now() - t0} ms`);
    await new Promise((r) => setTimeout(r, 2500)); // past every loser's lock wait
    const st = await callService<{ pid: number }>(store, 'status', {}, { spawn: false });
    assert.equal(JSON.parse(readFileSync(lockPathFor(store), 'utf8')).pid, st.pid, 'the lock names the reachable daemon');
    assert.equal(daemonsFor(store), 1);
    await drain(store);
  }
});

test('a daemon whose lock was taken over leaves the new owner\'s lock and socket alone when it closes', async (t) => {
  const dir = tempDir(t);
  const store = join(dir, 'm.db');
  const d = (await startDaemon({ store }))!;
  const other = JSON.stringify({ pid: 999999, socket: d.socketPath });
  writeFileSync(lockPathFor(store), other);
  await d.close();
  assert.equal(readFileSync(lockPathFor(store), 'utf8'), other);
  assert.ok(existsSync(d.socketPath), 'socket file not removed by a daemon that no longer owns the lock');
});

test('socket directories: a symlink or a file is refused; a shared fallback directory open to others is refused', (t) => {
  const dir = tempDir(t);
  mkdirSync(join(dir, 'real'));
  symlinkSync(join(dir, 'real'), join(dir, 'link'));
  writeFileSync(join(dir, 'file'), '');
  assert.match(socketDirProblem(join(dir, 'link'))!, /symbolic link/);
  assert.match(socketDirProblem(join(dir, 'file'))!, /not a directory/);
  assert.equal(socketDirProblem(join(dir, 'real')), null);
  assert.equal(socketDirProblem(join(dir, 'missing')), null);

  const prev = process.env.TMPDIR;
  process.env.TMPDIR = dir;
  t.after(() => { process.env.TMPDIR = prev; });
  const shared = fallbackSocketDir();
  mkdirSync(shared);
  chmodSync(shared, 0o777);
  assert.throws(() => ensureSocketDir(shared), /open to other users/);
  chmodSync(shared, 0o700);
  ensureSocketDir(shared);
});

test('a store path too long for a socket next to it uses ~/.valisememo/run before the shared temp directory', (t) => {
  const prev = process.env.HOME;
  process.env.HOME = '/h';
  t.after(() => { process.env.HOME = prev; });
  const store = join('/data', 'x'.repeat(110), 'memory.db');
  assert.match(socketPathFor(store), /^\/h\/\.valisememo\/run\/[0-9a-f]{12}\.sock$/);
  process.env.HOME = `/${'h'.repeat(100)}`;
  assert.ok(socketPathFor(store).startsWith(fallbackSocketDir()), 'a home path too long falls back to the per-user temp dir');
});

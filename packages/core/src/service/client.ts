// Client of valised: connect, or start the daemon and connect. Used by hooks, the MCP server and the CLI.
// A hook must never block the user's turn, so every step has a deadline and failures surface as errors the
// caller turns into "no context".

import { spawn } from 'node:child_process';
import { openSync, closeSync, mkdirSync, existsSync, lstatSync } from 'node:fs';
import { connect, type Socket } from 'node:net';
import { dirname } from 'node:path';
import { createInterface } from 'node:readline';
import { DAEMON_ENTRY, daemonLogPathFor, serviceBuildId, socketPathFor } from './paths.ts';

export class ServiceError extends Error {
  constructor(name: string, message: string) {
    super(message);
    this.name = name;
  }
}

function tryConnect(path: string, timeoutMs: number): Promise<Socket | null> {
  return new Promise((resolve) => {
    const s = connect(path);
    const t = setTimeout(() => { s.destroy(); resolve(null); }, timeoutMs);
    s.once('connect', () => { clearTimeout(t); resolve(s); });
    s.once('error', () => { clearTimeout(t); resolve(null); });
  });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A socket file that another user owns is never ours to talk to (it could be a planted listener). */
function foreignSocket(path: string): boolean {
  if (process.platform === 'win32' || typeof process.getuid !== 'function') return false;
  try {
    return lstatSync(path).uid !== process.getuid();
  } catch {
    return false;
  }
}

export class ServiceClient {
  readonly #sock: Socket;
  #next = 0;
  readonly #pending = new Map<number, { resolve(v: unknown): void; reject(e: Error): void; timer: NodeJS.Timeout }>();

  constructor(sock: Socket) {
    this.#sock = sock;
    const rl = createInterface({ input: sock, crlfDelay: Infinity });
    rl.on('line', (line) => {
      let msg: { id: number; result?: unknown; error?: { name: string; message: string } };
      try {
        msg = JSON.parse(line);
      } catch {
        return;
      }
      const p = this.#pending.get(msg.id);
      if (!p) return;
      this.#pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.error) p.reject(new ServiceError(msg.error.name, msg.error.message));
      else p.resolve(msg.result);
    });
    const fail = () => {
      for (const [, p] of this.#pending) {
        clearTimeout(p.timer);
        p.reject(new ServiceError('Disconnected', 'daemon connection closed'));
      }
      this.#pending.clear();
    };
    sock.on('close', fail);
    sock.on('error', fail);
  }

  call<T = unknown>(method: string, params: Record<string, unknown> = {}, timeoutMs = 5000): Promise<T> {
    const id = ++this.#next;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new ServiceError('Timeout', `${method} timed out`));
      }, timeoutMs);
      this.#pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
      this.#sock.write(JSON.stringify({ id, method, params }) + '\n');
    });
  }

  close(): void {
    this.#sock.end();
    this.#sock.destroy();
  }
}

export interface ConnectOptions {
  /** Start the daemon when nothing listens (default true). */
  spawn?: boolean;
  /** Total time allowed for connect + spawn + handshake. */
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  /** Skip the build check (status probes). */
  checkBuild?: boolean;
}

/** Starts `valised --store <store>` detached; its stdio goes to a log file next to the store, never to the host. */
export function spawnDaemon(store: string, env: NodeJS.ProcessEnv = process.env): void {
  const log = daemonLogPathFor(store);
  if (!existsSync(dirname(log))) mkdirSync(dirname(log), { recursive: true, mode: 0o700 });
  const fd = openSync(log, 'a', 0o600);
  const child = spawn(process.execPath, ['--experimental-sqlite', '--no-warnings', DAEMON_ENTRY, '--store', store], {
    detached: true, stdio: ['ignore', fd, fd], env,
  });
  child.unref();
  closeSync(fd);
}

/** Connects to the store's daemon, starting it if needed; restarts a daemon running other service code. */
export async function connectService(store: string, opts: ConnectOptions = {}): Promise<ServiceClient> {
  const deadline = Date.now() + (opts.timeoutMs ?? 2000);
  const path = socketPathFor(store);
  let spawned = false;
  let restarted = false;
  for (;;) {
    const left = deadline - Date.now();
    if (left <= 0) throw new ServiceError('Unavailable', 'daemon did not come up in time');
    if (foreignSocket(path)) throw new ServiceError('Unavailable', 'the service socket belongs to another user');
    const sock = await tryConnect(path, Math.min(left, 300));
    if (sock) {
      const client = new ServiceClient(sock);
      if (opts.checkBuild === false) return client;
      const hello = await client.call<{ build: string }>('hello', {}, Math.max(50, deadline - Date.now()));
      if (hello.build === serviceBuildId() || restarted) return client;
      // Another version of the service code is running (plugin upgrade): ask it to exit, then start ours.
      await client.call('shutdown', {}, 500).catch(() => {});
      client.close();
      restarted = true;
      spawned = false;
      await sleep(100);
      continue;
    }
    if (opts.spawn === false) throw new ServiceError('Unavailable', 'daemon is not running');
    if (!spawned) {
      spawnDaemon(store, opts.env);
      spawned = true;
    }
    await sleep(40);
  }
}

/** One call with a fresh connection (CLI, hooks). */
export async function callService<T = unknown>(store: string, method: string, params: Record<string, unknown> = {}, opts: ConnectOptions = {}): Promise<T> {
  const client = await connectService(store, opts);
  try {
    return await client.call<T>(method, params, opts.timeoutMs ?? 5000);
  } finally {
    client.close();
  }
}

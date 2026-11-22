// valised (docs/09 §9.2): the single writer for one store file. NDJSON RPC over a Unix socket next to the store.
// Every call runs in one SQLite transaction (WAL) and is answered only after it commits, so an acknowledged turn
// survives a crash or kill. Started on demand by any client; exits after an idle timeout.

import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeSync, chmodSync } from 'node:fs';
import { connect, createServer, type Server, type Socket } from 'node:net';
import { createInterface } from 'node:readline';
import { dirname } from 'node:path';
import { openStore, type Db } from '../store/db.ts';
import { setAuditAnnotation } from '../store/audit.ts';
import { MemoryService } from './api.ts';
import { BatchDriver, compileRoute } from './batch-compile.ts';
import { loadServiceConfig, SERVICE_DEFAULTS, type ServiceConfig } from './config.ts';
import { lockPathFor, serviceBuildId, socketPathFor } from './paths.ts';

export const PROTOCOL = 1;
export const CLOCK_OFFSET_ENV = 'VALISE_TEST_CLOCK_OFFSET_SECONDS';

export interface DaemonOptions {
  store: string;
  env?: Record<string, string | undefined>;
  fetchImpl?: typeof fetch;
  /** Overrides the config's idle_exit_seconds (tests). */
  idleExitSeconds?: number;
  idleCompileSeconds?: number;
  /** Called when the daemon has closed (tests); the CLI entry exits the process instead. */
  onExit?: () => void;
}

export interface RunningDaemon {
  socketPath: string;
  service: MemoryService;
  driver: BatchDriver;
  close(): Promise<void>;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function probe(socketPath: string): Promise<boolean> {
  return new Promise((resolve) => {
    const s = connect(socketPath);
    s.once('connect', () => { s.destroy(); resolve(true); });
    s.once('error', () => resolve(false));
  });
}

/** Takes the per-store lock. Returns false if another live daemon owns the store. */
async function acquireLock(store: string, socketPath: string): Promise<boolean> {
  const lock = lockPathFor(store);
  for (let i = 0; i < 2; i++) {
    try {
      const fd = openSync(lock, 'wx', 0o600);
      writeSync(fd, JSON.stringify({ pid: process.pid, socket: socketPath }));
      closeSync(fd);
      return true;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      let pid = 0;
      try {
        pid = Number(JSON.parse(readFileSync(lock, 'utf8')).pid);
      } catch {
        // A half-written lock: treat as stale.
      }
      if (pid && pid !== process.pid && alive(pid) && (await probe(socketPath))) return false;
      rmSync(lock, { force: true });
      if (process.platform !== 'win32') rmSync(socketPath, { force: true });
    }
  }
  return false;
}

/** The test clock hook: shifts Date.now for the whole daemon and marks every audit row. */
export function applyClockOffset(env: Record<string, string | undefined>): number {
  const offset = Number(env[CLOCK_OFFSET_ENV] ?? 0);
  if (!Number.isFinite(offset) || offset === 0) return 0;
  const real = Date.now.bind(Date);
  Date.now = () => real() + offset * 1000;
  setAuditAnnotation({ test_clock_offset_seconds: offset });
  return offset;
}

export async function startDaemon(opts: DaemonOptions): Promise<RunningDaemon | null> {
  const env = opts.env ?? process.env;
  const socketPath = socketPathFor(opts.store);
  if (process.platform !== 'win32') {
    const dir = dirname(socketPath);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  if (!(await acquireLock(opts.store, socketPath))) return null;

  const clockOffset = applyClockOffset(env);
  let cfg: ServiceConfig = loadServiceConfig(opts.store);
  const db: Db = openStore(opts.store);
  const idleCompileMs = (opts.idleCompileSeconds ?? cfg.idle_compile_seconds ?? SERVICE_DEFAULTS.idle_compile_seconds) * 1000;
  const idleExitMs = (opts.idleExitSeconds ?? cfg.idle_exit_seconds ?? SERVICE_DEFAULTS.idle_exit_seconds) * 1000;

  let idleCompileTimer: NodeJS.Timeout | null = null;
  const driverFor = (c: ServiceConfig, agent = 'claude-code') => new BatchDriver(db, {
    route: compileRoute(c.compile, env),
    retrieveConfig: service.retrieveConfig(agent),
    minTurns: c.compile_min_turns ?? SERVICE_DEFAULTS.compile_min_turns,
    ...(opts.fetchImpl && { fetchImpl: opts.fetchImpl }),
  });
  const service = new MemoryService(db, cfg, {
    batchRecommended: () => driver.schedule({ force: true, immediate: true }),
    assistantTurn: () => {
      if (idleCompileTimer) clearTimeout(idleCompileTimer);
      idleCompileTimer = setTimeout(() => driver.schedule({ immediate: true }), idleCompileMs);
      idleCompileTimer.unref();
    },
  });
  let driver = driverFor(cfg);
  const started = Date.now();
  let lastCall = Date.now();
  let calls = 0;

  const status = () => ({
    pid: process.pid, protocol: PROTOCOL, build: serviceBuildId(), store: opts.store, socket: socketPath,
    uptime_seconds: Math.round((Date.now() - started) / 1000), calls, clock_offset_seconds: clockOffset,
    compile_enabled: driver.enabled, compile_busy: driver.busy, ...service.summary(),
  });

  const handlers: Record<string, (p: Record<string, unknown>) => unknown> = {
    hello: () => ({ protocol: PROTOCOL, build: serviceBuildId(), pid: process.pid }),
    status,
    'session.open': (p) => service.sessionOpen(p as never),
    'turn.user': (p) => {
      driver.defer();
      if (idleCompileTimer) clearTimeout(idleCompileTimer);
      return service.turnUser(p as never);
    },
    'turn.tool': (p) => service.turnTool(p as never),
    'turn.assistant': (p) => service.turnAssistant(p as never),
    'session.close': (p) => service.sessionClose(p as never),
    /** PreCompact: a light flush, i.e. a forced batch compile in the background. */
    'compile.kick': () => { driver.schedule({ force: true, immediate: true }); return {}; },
    bind: (p) => { service.bind(String(p.agent), Number(p.pid), String(p.host_session_id)); return {}; },
    'mcp.search': (p) => service.search(String(p.agent), Number(p.pid) || undefined, String(p.query ?? '')),
    'mcp.remember': (p) => service.remember(String(p.agent), Number(p.pid) || undefined, String(p.text ?? '')),
    'mcp.forget': (p) => service.forget(String(p.agent), Number(p.pid) || undefined, String(p.item_id ?? ''), p.confirmation_id ? String(p.confirmation_id) : undefined),
    'config.reload': () => {
      cfg = loadServiceConfig(opts.store);
      service.cfg = cfg;
      driver.shutdown();
      driver = driverFor(cfg);
      return { compile_enabled: driver.enabled };
    },
    shutdown: () => { setImmediate(() => void close()); return {}; },
  };

  const sockets = new Set<Socket>();
  const server: Server = createServer((sock) => {
    sockets.add(sock);
    sock.on('close', () => sockets.delete(sock));
    sock.on('error', () => sock.destroy());
    const rl = createInterface({ input: sock, crlfDelay: Infinity });
    rl.on('line', (line) => {
      let id: unknown = null;
      lastCall = Date.now();
      calls++;
      try {
        const msg = JSON.parse(line) as { id?: unknown; method?: string; params?: Record<string, unknown> };
        id = msg.id ?? null;
        const h = msg.method ? handlers[msg.method] : undefined;
        if (!h) throw Object.assign(new Error('unknown method'), { name: 'UnknownMethod' });
        const result = h(msg.params ?? {});
        if (!sock.destroyed) sock.write(JSON.stringify({ id, result: result ?? {} }) + '\n');
      } catch (e) {
        const err = e instanceof Error ? { name: e.name, message: e.message.slice(0, 200) } : { name: 'Error', message: '' };
        if (!sock.destroyed) sock.write(JSON.stringify({ id, error: err }) + '\n');
      }
    });
  });

  let closing: Promise<void> | null = null;
  const close = (): Promise<void> => {
    closing ??= (async () => {
      clearInterval(idleTimer);
      if (idleCompileTimer) clearTimeout(idleCompileTimer);
      driver.shutdown();
      await new Promise<void>((r) => server.close(() => r()));
      for (const s of sockets) s.destroy();
      if (db.isOpen) db.close();
      rmSync(lockPathFor(opts.store), { force: true });
      if (process.platform !== 'win32') rmSync(socketPath, { force: true });
      opts.onExit?.();
    })();
    return closing;
  };

  // Idle exit: no call for idleExitMs and no compile running or waiting.
  const idleTimer = setInterval(() => {
    if (Date.now() - lastCall >= idleExitMs && !driver.busy) void close();
  }, Math.max(50, Math.min(5000, idleExitMs / 4)));
  idleTimer.unref();

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, () => resolve());
  });
  if (process.platform !== 'win32') chmodSync(socketPath, 0o600);
  // A store with sessions closed but not compiled (the last daemon died first): catch up once.
  driver.schedule({});
  return { socketPath, service, get driver() { return driver; }, close };
}

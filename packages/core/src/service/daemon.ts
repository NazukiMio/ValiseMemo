// valised (docs/09 §9.2): the single writer for one store file. NDJSON RPC over a Unix socket next to the store.
// Every call runs in one SQLite transaction (WAL) and is answered only after it commits, so an acknowledged turn
// survives a crash or kill. Started on demand by any client; exits after an idle timeout.

import { chmodSync, linkSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { connect, createServer, type Server, type Socket } from 'node:net';
import { createInterface } from 'node:readline';
import { dirname, join, resolve } from 'node:path';
import { openStore, type Db } from '../store/db.ts';
import { setAuditAnnotation } from '../store/audit.ts';
import { MemoryService } from './api.ts';
import { BatchDriver, compileRoute, localRegistration, resolvePassRoutes } from './batch-compile.ts';
import { effectiveCues, effectiveAgenda, effectivePrivateCues, effectiveUse, loadServiceConfig, SERVICE_DEFAULTS, type ServiceConfig } from './config.ts';
import { ensureSocketDir, lockPathFor, serviceBuildId, socketPathFor } from './paths.ts';
import { EmbedSidecar } from './embed-sidecar.ts';
import { RerankSidecar } from './rerank-sidecar.ts';
import { resolveEmbedding } from '../retrieve/embedding.ts';
import { resolveRerank, RerankChannel } from '../retrieve/rerank.ts';
import { VectorChannel, type BackfillResult } from '../retrieve/vector.ts';

/** Calls that may run while a turn.user waits on its embedding: they write nothing that could be reordered. */
const QUEUE_BYPASS = new Set(['hello', 'status', 'mcp.search', 'mcp.view', 'mcp.lookup']);

export const PROTOCOL = 1;
/** Under the hooks' 2.5 s connect timeout, so a cold start behind a stale lock still answers the first turn. */
export const LOCK_WAIT_MS = 2000;

export interface DaemonOptions {
  store: string;
  env?: Record<string, string | undefined>;
  fetchImpl?: typeof fetch;
  /** Overrides the config's idle_exit_seconds (tests). */
  idleExitSeconds?: number;
  idleCompileSeconds?: number;
  /** Called when the daemon has closed (tests); the CLI entry exits the process instead. */
  onExit?: () => void;
  /** How long to wait for a live lock owner's socket before treating it as hung (default LOCK_WAIT_MS). */
  lockWaitMs?: number;
  /** Test clock: shifts Date.now and marks every audit row. Only test entries pass it; `bin/valised.mjs` never does. */
  clockOffsetSeconds?: number;
}

export interface RunningDaemon {
  socketPath: string;
  service: MemoryService;
  driver: BatchDriver;
  close(): Promise<void>;
}

/** A live process of this user. A pid we may not signal (EPERM) belongs to another user, so it is not our daemon. */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function readLock(lock: string): { text: string; pid: number } | null {
  try {
    const text = readFileSync(lock, 'utf8');
    let pid = 0;
    try {
      pid = Number(JSON.parse(text).pid) || 0;
    } catch {
      // Unreadable: only a lock from before the atomic write.
    }
    return { text, pid };
  } catch {
    return null;
  }
}

/** True when the lock file still names this process. Cleanup touches the lock and socket only then. */
function ownsLock(lock: string): boolean {
  return readLock(lock)?.pid === process.pid;
}

function probe(socketPath: string): Promise<boolean> {
  return new Promise((resolve) => {
    const s = connect(socketPath);
    s.once('connect', () => { s.destroy(); resolve(true); });
    s.once('error', () => resolve(false));
  });
}

/** Writes the lock atomically: a hard link of a complete temp file, so no reader ever sees a half-written lock. */
function createLock(lock: string, body: string): boolean {
  const tmp = `${lock}.${process.pid}.tmp`;
  writeFileSync(tmp, body, { mode: 0o600 });
  try {
    linkSync(tmp, lock);
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw e;
  } finally {
    rmSync(tmp, { force: true });
  }
}

/**
 * Takes the per-store lock. Returns false if another live daemon owns the store. A lock whose pid is alive but whose
 * socket is not up yet belongs to a daemon that is still starting: wait for it (up to `waitMs`). A stale lock (dead
 * pid, or a live one that never answers) is moved aside with a rename; a fresh lock moved by mistake is put back.
 * The takeover is not strictly exclusive: while a mistaken move is undone, a third starter can create a lock too
 * (review of C2, measured 2 of 10 runs with six starters). The second owner then fails to listen (EADDRINUSE) and
 * exits, so one daemon serves; it may run without a lock file and leave its socket file behind, which the next cold
 * start clears. The socket file is removed only by a lock owner.
 */
async function acquireLock(store: string, socketPath: string, waitMs: number): Promise<boolean> {
  const lock = lockPathFor(store);
  const body = JSON.stringify({ pid: process.pid, socket: socketPath });
  for (let i = 0; i < 8; i++) {
    if (createLock(lock, body)) {
      if (await probe(socketPath)) {
        rmSync(lock, { force: true }); // a daemon answers without a lock: leave it the store
        return false;
      }
      if (process.platform !== 'win32') rmSync(socketPath, { force: true });
      return true;
    }
    if (await probe(socketPath)) return false;
    const seen = readLock(lock);
    if (!seen) continue;
    if (seen.pid && seen.pid !== process.pid && alive(seen.pid)) {
      const deadline = Date.now() + waitMs;
      while (Date.now() < deadline && alive(seen.pid)) {
        if (await probe(socketPath)) return false;
        await new Promise((r) => setTimeout(r, 50));
      }
      if (await probe(socketPath)) return false;
    }
    const aside = `${lock}.${process.pid}.stale`;
    try {
      renameSync(lock, aside);
    } catch {
      continue; // another starter moved or replaced it first
    }
    const moved = readFileSync(aside, 'utf8');
    if (moved !== seen.text) {
      try {
        linkSync(aside, lock); // it was a fresh lock: put it back
      } catch {
        // a newer lock exists already
      }
    }
    rmSync(aside, { force: true });
  }
  return false;
}

/** The test clock hook: shifts Date.now for the whole daemon and marks every audit row. */
export function applyClockOffset(seconds: number | undefined): number {
  const offset = Number(seconds ?? 0);
  if (!Number.isFinite(offset) || offset === 0) return 0;
  const real = Date.now.bind(Date);
  Date.now = () => real() + offset * 1000;
  setAuditAnnotation({ test_clock_offset_seconds: offset });
  return offset;
}

export async function startDaemon(opts: DaemonOptions): Promise<RunningDaemon | null> {
  const env = opts.env ?? process.env;
  const socketPath = socketPathFor(opts.store);
  if (process.platform !== 'win32') ensureSocketDir(dirname(socketPath));
  if (!(await acquireLock(opts.store, socketPath, opts.lockWaitMs ?? LOCK_WAIT_MS))) return null;

  const clockOffset = applyClockOffset(opts.clockOffsetSeconds);
  let cfg: ServiceConfig = loadServiceConfig(opts.store);
  const db: Db = openStore(opts.store);
  const idleCompileMs = (opts.idleCompileSeconds ?? cfg.idle_compile_seconds ?? SERVICE_DEFAULTS.idle_compile_seconds) * 1000;
  const idleExitMs = (opts.idleExitSeconds ?? cfg.idle_exit_seconds ?? SERVICE_DEFAULTS.idle_exit_seconds) * 1000;

  let idleCompileTimer: NodeJS.Timeout | null = null;
  const driverFor = (c: ServiceConfig, agent = 'claude-code') => {
    const routes = resolvePassRoutes(c.compile, env, localRegistration(db));
    return new BatchDriver(db, {
      route: routes.compile,
      cueRoute: routes.cue,
      agendaRoute: routes.agenda,
      useRoute: routes.use,
      retrieveConfig: service.retrieveConfig(agent),
      minTurns: c.compile_min_turns ?? SERVICE_DEFAULTS.compile_min_turns,
      // BETA-1: cues are on by default (open items only on a cloud route); `compile.cues: false` turns them off.
      cues: effectiveCues(c),
      ...(effectivePrivateCues(c) && { privateCues: true }),
      ...(effectiveAgenda(c) && { agenda: true }),
      // USE-2: the use pass is on by default; `compile.use: false` turns it off.
      use: effectiveUse(c),
      ...(opts.fetchImpl && { fetchImpl: opts.fetchImpl }),
    });
  };
  const service = new MemoryService(db, cfg, {
    batchRecommended: () => driver.schedule({ force: true, immediate: true }),
    assistantTurn: () => {
      if (idleCompileTimer) clearTimeout(idleCompileTimer);
      idleCompileTimer = setTimeout(() => driver.schedule({ immediate: true }), idleCompileMs);
      idleCompileTimer.unref();
    },
  }, { schedulePath: join(dirname(resolve(opts.store)), 'schedule.md') }); // HERMES-V2: next to the store
  let driver = driverFor(cfg);

  // ---- local vector channel (opt-in: `embedding` in valise.json) ----
  let sidecar: EmbedSidecar | null = null;
  let backfilling = false;
  let backfillAgain = false;
  let lastBackfill: (BackfillResult & { at: number; ms: number }) | null = null;
  let closingVectors = false;
  /** Drains missing item vectors in bounded runs (64 docs, batches of 16), off the turn path. */
  const backfill = (): void => {
    const ch = service.vectors;
    if (!ch || ch.state !== 'ready' || closingVectors) return;
    if (backfilling) { backfillAgain = true; return; }
    backfilling = true;
    void (async () => {
      try {
        for (;;) {
          const t0 = Date.now();
          const r = await ch.backfill();
          lastBackfill = { ...r, at: Math.floor(Date.now() / 1000), ms: Date.now() - t0 };
          if (r.error || r.remaining === 0 || r.embedded + r.cue_embedded === 0 || closingVectors || service.vectors !== ch) break;
          await new Promise((res) => setTimeout(res, 20));
        }
      } catch {
        // Fail open: the next turn with missing vectors kicks it again.
      } finally {
        backfilling = false;
        if (backfillAgain) { backfillAgain = false; backfill(); }
      }
    })();
  };
  const setupVectors = (c: ServiceConfig): void => {
    if (sidecar) { const old = sidecar; sidecar = null; void old.stop(); }
    if (!c.embedding) { service.configureVectors(null); return; }
    const resolved = resolveEmbedding(c.embedding);
    const channel = new VectorChannel(db, resolved);
    service.configureVectors(channel);
    channel.activate();
    if (resolved.sidecar) {
      sidecar = new EmbedSidecar(resolved, (endpoint, state) => {
        if (service.vectors !== channel) return;
        channel.setEndpoint(endpoint, state);
        if (state === 'ready') backfill();
      });
      sidecar.start();
    } else {
      backfill();
    }
  };
  setupVectors(cfg);

  // ---- local Cross-Encoder reranker (opt-in: `rerank` in valise.json, M2) ----
  let rerankSidecar: RerankSidecar | null = null;
  const setupRerank = (c: ServiceConfig): void => {
    if (rerankSidecar) { const old = rerankSidecar; rerankSidecar = null; void old.stop(); }
    if (!c.rerank) { service.configureReranker(null); return; }
    const resolved = resolveRerank(c.rerank);
    const channel = new RerankChannel(db, resolved);
    service.configureReranker(channel);
    if (resolved.sidecar) {
      rerankSidecar = new RerankSidecar(resolved, (endpoint, state) => {
        if (service.reranker !== channel) return;
        channel.setEndpoint(endpoint, state);
      });
      rerankSidecar.start();
    }
  };
  setupRerank(cfg);

  const started = Date.now();
  let lastCall = Date.now();
  let calls = 0;

  const status = () => ({
    pid: process.pid, protocol: PROTOCOL, build: serviceBuildId(), store: opts.store, socket: socketPath,
    uptime_seconds: Math.round((Date.now() - started) / 1000), calls, clock_offset_seconds: clockOffset,
    compile_enabled: driver.enabled, compile_busy: driver.busy, ...service.summary(),
    ...(service.vectors && { vector_backfill: { running: backfilling, last: lastBackfill } }),
  });

  const handlers: Record<string, (p: Record<string, unknown>) => unknown> = {
    hello: () => ({ protocol: PROTOCOL, build: serviceBuildId(), pid: process.pid }),
    status,
    'session.open': (p) => service.sessionOpen(p as never),
    'turn.user': async (p) => {
      driver.defer();
      if (idleCompileTimer) clearTimeout(idleCompileTimer);
      sidecar?.ensure();
      rerankSidecar?.ensure();
      const result = await service.turnUserAsync(p as never);
      if (service.vectors?.last && service.vectors.lastMissing > 0) backfill();
      return result;
    },
    'turn.tool': (p) => service.turnTool(p as never),
    'turn.assistant': (p) => service.turnAssistant(p as never),
    'session.close': (p) => service.sessionClose(p as never),
    // HERMES-V2: in-turn memory tools, transcript masks and the entry-list binding (host-neutral).
    'turn.control': (p) => service.control(p as never),
    'history.masks': (p) => service.historyMasks(String(p.session_id ?? '')),
    // RETIRE-1: a host's own injection viewer (Pi `/memory`); host-neutral.
    'session.injections': (p) => service.sessionInjections(String(p.session_id ?? '')),
    'entries.set': (p) => service.setEntries(String(p.agent ?? ''), p.entries as string[]),
    /** PreCompact: mark session compacted (for recall dedup) and trigger a forced batch compile. */
    'compile.kick': (p) => {
      if (typeof p.session_id === 'string' && p.session_id) service.markCompacted(p.session_id);
      driver.schedule({ force: true, immediate: true });
      return {};
    },
    bind: (p) => { service.bind(String(p.agent), Number(p.pid), String(p.host_session_id)); return {}; },
    'mcp.search': (p) => service.search(String(p.agent), Number(p.pid) || undefined, String(p.query ?? '')),
    'mcp.remember': (p) => service.remember(String(p.agent), Number(p.pid) || undefined, String(p.text ?? '')),
    'mcp.correct': (p) => service.correct(String(p.agent), Number(p.pid) || undefined, p),
    'mcp.forget': (p) => service.forget(String(p.agent), Number(p.pid) || undefined, String(p.item_id ?? ''), p.confirmation_id ? String(p.confirmation_id) : undefined),
    'mcp.view': (p) => service.view(String(p.agent), Number(p.pid) || undefined, p),
    'mcp.lookup': (p) => service.lookup(String(p.agent), Number(p.pid) || undefined, p),
    'config.reload': () => {
      const prevEmbedding = JSON.stringify(cfg.embedding ?? null);
      const prevRerank = JSON.stringify(cfg.rerank ?? null);
      cfg = loadServiceConfig(opts.store);
      service.cfg = cfg;
      driver.shutdown();
      driver = driverFor(cfg);
      if (JSON.stringify(cfg.embedding ?? null) !== prevEmbedding) setupVectors(cfg);
      if (JSON.stringify(cfg.rerank ?? null) !== prevRerank) setupRerank(cfg);
      return { compile_enabled: driver.enabled };
    },
    shutdown: () => { setImmediate(() => void close()); return {}; },
  };

  let queue: Promise<unknown> = Promise.resolve();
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
      const reply = (out: { result: unknown } | { error: unknown }) => {
        if (!sock.destroyed) sock.write(JSON.stringify({ id, ...out }) + '\n');
      };
      const fail = (e: unknown) => reply({ error: e instanceof Error ? { name: e.name, message: e.message.slice(0, 200) } : { name: 'Error', message: '' } });
      let msg: { id?: unknown; method?: string; params?: Record<string, unknown> };
      try {
        msg = JSON.parse(line) as typeof msg;
        id = msg.id ?? null;
      } catch (e) {
        fail(e);
        return;
      }
      const h = msg.method ? handlers[msg.method] : undefined;
      if (!h) {
        fail(Object.assign(new Error('unknown method'), { name: 'UnknownMethod' }));
        return;
      }
      // Writes run one at a time in arrival order, so a turn.user waiting on its embedding cannot be overtaken by
      // a later turn.assistant / turn.tool / session.close / remember / forget. Same reply shape as before.
      const run = () => h(msg.params ?? {});
      const done = QUEUE_BYPASS.has(msg.method!) ? Promise.resolve().then(run) : (queue = queue.then(run, run));
      if (!QUEUE_BYPASS.has(msg.method!)) queue = queue.catch(() => {});
      done.then((result) => reply({ result: result ?? {} }), fail);
    });
  });

  let closing: Promise<void> | null = null;
  let listening = false;
  const close = (): Promise<void> => {
    closing ??= (async () => {
      clearInterval(idleTimer);
      if (idleCompileTimer) clearTimeout(idleCompileTimer);
      closingVectors = true;
      driver.shutdown();
      await sidecar?.stop();
      await rerankSidecar?.stop();
      // Only our own lock and socket. A daemon that lost its lock (taken over while it hung) must not close its server:
      // closing a Unix socket server unlinks its path, which by now is the new owner's socket. It stops listening when
      // the process exits instead.
      const owner = ownsLock(lockPathFor(opts.store));
      if (owner || !listening) await new Promise<void>((r) => server.close(() => r()));
      else server.unref();
      for (const s of sockets) s.destroy();
      if (db.isOpen) db.close();
      if (owner) {
        if (listening && process.platform !== 'win32') rmSync(socketPath, { force: true });
        rmSync(lockPathFor(opts.store), { force: true });
      }
      opts.onExit?.();
    })();
    return closing;
  };

  // Idle exit: no call for idleExitMs and no compile running or waiting.
  const idleTimer = setInterval(() => {
    if (Date.now() - lastCall >= idleExitMs && !driver.busy) void close();
  }, Math.max(50, Math.min(5000, idleExitMs / 4)));
  idleTimer.unref();

  // umask 077 while the socket is created, so it is never reachable by others, not even before the chmod.
  const umask = process.platform !== 'win32' ? process.umask(0o077) : null;
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(socketPath, () => resolve());
    });
    listening = true;
  } catch (e) {
    await close();
    throw e;
  } finally {
    if (umask !== null) process.umask(umask);
  }
  if (process.platform !== 'win32') chmodSync(socketPath, 0o600);
  // A store with sessions closed but not compiled (the last daemon died first): catch up once.
  driver.schedule({});
  return { socketPath, service, get driver() { return driver; }, close };
}

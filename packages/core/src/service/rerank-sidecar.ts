// Starts and stops the optional local Cross-Encoder rerank sidecar (packages/core/sidecar/valise_rerank.py) for valised.
// Mirrors service/embed-sidecar.ts: loopback only, offline cache only, stderr drained and dropped.

import { spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import type { ResolvedRerank } from '../retrieve/rerank.ts';
import type { ChannelState } from '../retrieve/vector.ts';

export const RERANK_SIDECAR_SCRIPT = fileURLToPath(new URL('../../sidecar/valise_rerank.py', import.meta.url));
const RESTART_AFTER_MS = 60_000;
const START_LIMIT_MS = 120_000;

export class RerankSidecar {
  readonly cfg: ResolvedRerank;
  state: ChannelState = 'off';
  endpoint: string | null = null;
  #child: ChildProcess | null = null;
  #startedAt = 0;
  #onChange: (endpoint: string | null, state: ChannelState) => void;
  #stopping = false;

  constructor(cfg: ResolvedRerank, onChange: (endpoint: string | null, state: ChannelState) => void) {
    if (!cfg.sidecar) throw new Error('rerank.sidecar is not configured');
    this.cfg = cfg;
    this.#onChange = onChange;
  }

  #set(state: ChannelState, endpoint: string | null): void {
    this.state = state;
    this.endpoint = endpoint;
    this.#onChange(endpoint, state);
  }

  start(): void {
    if (this.#child || this.#stopping) return;
    const sc = this.cfg.sidecar!;
    const args = [
      sc.script ?? RERANK_SIDECAR_SCRIPT,
      '--model', this.cfg.model,
      '--port', '0',
      '--device', sc.device ?? 'cpu',
      '--dtype', sc.dtype ?? 'fp32',
      ...(this.cfg.trust_remote_code ? ['--trust-remote-code'] : []),
    ];
    this.#startedAt = Date.now();
    let child: ChildProcess;
    try {
      child = spawn(sc.python, args, {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...process.env, HF_HUB_OFFLINE: '1', TRANSFORMERS_OFFLINE: '1', HF_HUB_DISABLE_TELEMETRY: '1' },
      });
    } catch {
      this.#set('down', null);
      return;
    }
    this.#child = child;
    this.#set('starting', null);
    const limit = setTimeout(() => { if (this.state === 'starting') child.kill('SIGKILL'); }, START_LIMIT_MS);
    limit.unref();
    child.stderr?.resume();
    child.stdin?.on('error', () => {});
    const rl = createInterface({ input: child.stdout! });
    rl.on('line', (line) => {
      const m = /^READY (\d{1,5})$/.exec(line.trim());
      if (m && this.#child === child) {
        clearTimeout(limit);
        this.#set('ready', `http://127.0.0.1:${m[1]}/v1/rerank`);
      }
    });
    child.on('error', () => {});
    child.on('exit', () => {
      clearTimeout(limit);
      if (this.#child !== child) return;
      this.#child = null;
      this.#set(this.#stopping ? 'off' : 'down', null);
    });
    child.unref();
    (child.stdout as unknown as { unref?: () => void })?.unref?.();
    (child.stderr as unknown as { unref?: () => void })?.unref?.();
    (child.stdin as unknown as { unref?: () => void })?.unref?.();
  }

  /** Restarts a sidecar that died, at most once per minute. */
  ensure(): void {
    if (this.state === 'down' && !this.#child && Date.now() - this.#startedAt >= RESTART_AFTER_MS) this.start();
  }

  stop(): Promise<void> {
    this.#stopping = true;
    const child = this.#child;
    if (!child) return Promise.resolve();
    return new Promise((resolve) => {
      const kill = setTimeout(() => child.kill('SIGKILL'), 2000);
      child.once('exit', () => { clearTimeout(kill); resolve(); });
      child.stdin?.end();
      child.kill('SIGTERM');
    });
  }
}

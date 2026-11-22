// Idle compile timer (M-perf-1). Armed when the host's turn ends (agent_end), cleared when the next one starts
// (before_agent_start) and at shutdown, so a compile it starts never begins while the host's own model call is in
// flight. One-at-a-time is core's rule (idleCompile returns null while a compile runs). No Pi imports: tests drive
// it with a fake clock.

export interface Timers {
  set(fn: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

const realTimers: Timers = {
  set: (fn, ms) => {
    const t = setTimeout(fn, ms);
    // Never keep the host process alive just for this.
    (t as { unref?: () => void }).unref?.();
    return t;
  },
  clear: (h) => clearTimeout(h as NodeJS.Timeout),
};

export class IdleTimer {
  readonly delayMs: number;
  readonly #fire: () => void;
  readonly #timers: Timers;
  #handle: unknown = null;
  #stopped = false;

  /** delayMs <= 0 disables the timer. `fire` runs once per idle period. */
  constructor(delayMs: number, fire: () => void, timers: Timers = realTimers) {
    this.delayMs = delayMs;
    this.#fire = fire;
    this.#timers = timers;
  }

  /** The host's turn ended: (re)start the idle countdown. */
  arm(): void {
    this.cancel();
    if (this.#stopped || this.delayMs <= 0) return;
    this.#handle = this.#timers.set(() => {
      this.#handle = null;
      if (!this.#stopped) this.#fire();
    }, this.delayMs);
  }

  /** The host's turn is starting: no idle compile may start until the next arm(). */
  cancel(): void {
    if (this.#handle !== null) this.#timers.clear(this.#handle);
    this.#handle = null;
  }

  /** Shutdown: cancel and never fire again. */
  stop(): void {
    this.#stopped = true;
    this.cancel();
  }

  get armed(): boolean {
    return this.#handle !== null;
  }
}

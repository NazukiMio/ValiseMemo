// Compile through Pi's own model (M-pi-1): a ModelClient over ctx.modelRegistry.complete. Pi resolves the
// provider and its auth; this file never reads a key, token or auth file. Structural types only, so core's
// typecheck and tests can use it without Pi installed.

import { ModelHttpError, ModelReplyError, callUsage, type HostErrorReason, type ModelClient, type ModelRequest } from '../../packages/core/src/index.ts';

/** Per compile model call. A reasoning model can take minutes (first Grok run, M-pi-2). */
export const DEFAULT_COMPILE_TIMEOUT_MS = 180_000;
/** Total wait for the compile at host shutdown; longer than one call, so one slow call still fits. */
export const DEFAULT_SHUTDOWN_COMPILE_MS = 240_000;

/** The subset of Pi's AssistantMessage we read. */
export interface PiAssistantMessage {
  content: Array<{ type: string; text?: string }>;
  stopReason: string;
  /** Never read: provider text can quote the request. */
  errorMessage?: string;
  usage?: { input?: number; output?: number; reasoning?: number };
}

/** The subset of Pi's ExtensionContext we use. */
export interface PiModelContext {
  model: unknown;
  modelRegistry: {
    find(provider: string, modelId: string): unknown;
    complete(model: never, context: { systemPrompt?: string; messages: unknown[] }, options?: { signal?: AbortSignal }): Promise<PiAssistantMessage>;
  };
}

export interface PiModelOptions {
  /** "provider/modelId" for the cheap tier (extract, merge, rewrite); default: the active model. */
  cheapModel?: string;
  /** Per call; default DEFAULT_COMPILE_TIMEOUT_MS. */
  timeoutMs?: number;
}

/**
 * A model failure that is not the reply's content (no model, provider error, quota, abort, timeout). Transport
 * class for compile: it pauses, never skips a turn. `reason` is from core's fixed vocabulary.
 */
export class HostModelError extends ModelHttpError {
  override name = 'HostModelError';
  readonly reason: HostErrorReason;
  constructor(reason: HostErrorReason) {
    super(0);
    this.reason = reason;
    this.message = `host model unavailable: ${reason}`;
  }
}

export class PiModelClient implements ModelClient {
  readonly getCtx: () => PiModelContext | undefined;
  readonly opts: PiModelOptions;
  readonly #shutdown = new AbortController();

  /** getCtx returns the latest ctx Pi handed the extension, or undefined once the session is gone. */
  constructor(getCtx: () => PiModelContext | undefined, opts: PiModelOptions = {}) {
    this.getCtx = getCtx;
    this.opts = opts;
  }

  /** Aborts calls in flight; later calls fail as transport errors (compile retries next session). */
  close(): void {
    this.#shutdown.abort();
  }

  get timeoutMs(): number {
    return this.opts.timeoutMs ?? DEFAULT_COMPILE_TIMEOUT_MS;
  }

  async complete(req: ModelRequest): Promise<unknown> {
    if (this.#shutdown.signal.aborted) throw new HostModelError('aborted_by_shutdown');
    const ctx = this.getCtx();
    if (!ctx) throw new HostModelError('no_context');
    const model = this.pick(ctx, req.tier);
    if (!model) throw new HostModelError('no_model');
    const timeout = AbortSignal.timeout(this.timeoutMs);
    const signal = AbortSignal.any([this.#shutdown.signal, timeout]);
    const failed = (): HostModelError =>
      new HostModelError(this.#shutdown.signal.aborted ? 'aborted_by_shutdown' : timeout.aborted ? 'timeout' : 'thrown');
    let msg: PiAssistantMessage;
    try {
      msg = await ctx.modelRegistry.complete(
        model as never,
        { systemPrompt: req.system, messages: [{ role: 'user', content: [{ type: 'text', text: req.user }], timestamp: Date.now() }] },
        { signal },
      );
    } catch {
      throw failed();
    }
    const u = msg.usage;
    if (u) callUsage.set(req, { ...(num(u.input) && { input: u.input }), ...(num(u.output) && { output: u.output }), ...(num(u.reasoning) && { reasoning: u.reasoning }) });
    // Provider error text can quote the request; keep only the stop reason as a code.
    if (msg.stopReason === 'aborted') throw signal.aborted ? failed() : new HostModelError('stop_reason_aborted');
    if (msg.stopReason === 'error') throw signal.aborted ? failed() : new HostModelError('stop_reason_error');
    // Out of output tokens (a reasoning model can spend them all thinking): the JSON is cut off.
    if (msg.stopReason === 'length') throw new HostModelError('stop_reason_length');
    const text = msg.content.filter((c) => c.type === 'text' && typeof c.text === 'string').map((c) => c.text).join('');
    if (!text.trim()) throw new ModelReplyError('no text in reply');
    return parseJsonReply(text);
  }

  private pick(ctx: PiModelContext, tier: ModelRequest['tier']): unknown {
    if (tier === 'cheap' && this.opts.cheapModel) {
      const i = this.opts.cheapModel.indexOf('/');
      if (i > 0) {
        const m = ctx.modelRegistry.find(this.opts.cheapModel.slice(0, i), this.opts.cheapModel.slice(i + 1));
        if (m) return m;
      }
      throw new HostModelError('cheap_model_missing');
    }
    return ctx.model ?? undefined;
  }
}

/** JSON object from a chat reply; tolerates a ```json fence around it. */
export function parseJsonReply(text: string): unknown {
  const t = text.trim();
  const fenced = /^```(?:json)?\s*\n([\s\S]*?)\n?```$/.exec(t);
  try {
    return JSON.parse(fenced ? fenced[1]! : t);
  } catch {
    throw new ModelReplyError('reply is not JSON');
  }
}

const num = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n);

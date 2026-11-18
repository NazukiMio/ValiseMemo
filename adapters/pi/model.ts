// Compile through Pi's own model (M-pi-1): a ModelClient over ctx.modelRegistry.complete. Pi resolves the
// provider and its auth; this file never reads a key, token or auth file. Structural types only, so core's
// typecheck and tests can use it without Pi installed.

import { ModelHttpError, ModelReplyError, type ModelClient, type ModelRequest } from '../../packages/core/src/index.ts';

/** The subset of Pi's AssistantMessage we read. */
export interface PiAssistantMessage {
  content: Array<{ type: string; text?: string }>;
  stopReason: string;
  errorMessage?: string;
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
  /** Per call; default 60 s. */
  timeoutMs?: number;
}

/** A model failure that is not the reply's content: no model, provider error, quota, abort, timeout. */
export class HostModelError extends ModelHttpError {
  override name = 'HostModelError';
  constructor(reason: string) {
    super(0);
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

  async complete(req: ModelRequest): Promise<unknown> {
    if (this.#shutdown.signal.aborted) throw new HostModelError('extension shut down');
    const ctx = this.getCtx();
    if (!ctx) throw new HostModelError('no session context');
    const model = this.pick(ctx, req.tier);
    if (!model) throw new HostModelError('no active model');
    const signal = AbortSignal.any([this.#shutdown.signal, AbortSignal.timeout(this.opts.timeoutMs ?? 60_000)]);
    let msg: PiAssistantMessage;
    try {
      msg = await ctx.modelRegistry.complete(
        model as never,
        { systemPrompt: req.system, messages: [{ role: 'user', content: [{ type: 'text', text: req.user }], timestamp: Date.now() }] },
        { signal },
      );
    } catch (err) {
      throw new HostModelError(signal.aborted ? 'aborted or timed out' : errorName(err));
    }
    // Error text from a provider can quote the request; keep only the stop reason.
    if (msg.stopReason === 'error' || msg.stopReason === 'aborted') throw new HostModelError(`stopReason ${msg.stopReason}`);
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
      throw new HostModelError(`cheap model ${this.opts.cheapModel} not found`);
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

function errorName(err: unknown): string {
  return err instanceof Error ? err.name : 'unknown error';
}

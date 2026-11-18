// Model access for compile (08 §8.3): one interface, a recorded-reply replayer for tests, a recording
// wrapper, and one real provider (OpenAI-compatible HTTP: DeepSeek, Gemini's OpenAI endpoint, OpenRouter…).
// Keys come from the environment only; nothing here or in fixtures holds a key.

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export type CompileTask = 'extract' | 'merge' | 'profile' | 'rewrite';

export interface ModelRequest {
  task: CompileTask;
  /** cheap: extraction, merge, rewrite; main: profile rewrite (05 §5.4 step 5). */
  tier: 'cheap' | 'main';
  system: string;
  user: string;
}

export interface ModelClient {
  /** Returns the parsed JSON reply. Callers validate it against their schema. */
  complete(req: ModelRequest): Promise<unknown>;
}

/** Stable key of a request: task + prompt text. Model names and keys are not part of it. */
export function requestHash(req: ModelRequest): string {
  return createHash('sha256').update(JSON.stringify([req.task, req.system, req.user])).digest('hex').slice(0, 20);
}

export class MissingReply extends Error {
  override name = 'MissingReply';
  readonly task: CompileTask;
  readonly hash: string;
  constructor(task: CompileTask, hash: string) {
    super(`no recorded reply for ${task}/${hash}`);
    this.task = task;
    this.hash = hash;
  }
}

/**
 * Replays `<dir>/<task>/<hash>.json` ({ "reply": … }). On a miss it throws MissingReply; with `dumpDir`
 * set it first writes the request there, so a reply can be authored or recorded for it.
 */
export class ReplayClient implements ModelClient {
  readonly dir: string;
  readonly dumpDir: string | undefined;
  constructor(dir: string, dumpDir?: string) {
    this.dir = dir;
    this.dumpDir = dumpDir;
  }

  async complete(req: ModelRequest): Promise<unknown> {
    const hash = requestHash(req);
    const file = join(this.dir, req.task, `${hash}.json`);
    if (existsSync(file)) return (JSON.parse(readFileSync(file, 'utf8')) as { reply: unknown }).reply;
    if (this.dumpDir) {
      mkdirSync(join(this.dumpDir, req.task), { recursive: true });
      writeFileSync(join(this.dumpDir, req.task, `${hash}.request.json`), JSON.stringify(req, null, 2));
    }
    throw new MissingReply(req.task, hash);
  }
}

/** Calls the inner client and saves each reply under its hash (for re-recording after prompt changes). */
export class RecordingClient implements ModelClient {
  readonly inner: ModelClient;
  readonly dir: string;
  constructor(inner: ModelClient, dir: string) {
    this.inner = inner;
    this.dir = dir;
  }

  async complete(req: ModelRequest): Promise<unknown> {
    const reply = await this.inner.complete(req);
    mkdirSync(join(this.dir, req.task), { recursive: true });
    writeFileSync(join(this.dir, req.task, `${requestHash(req)}.json`), JSON.stringify({ task: req.task, reply }, null, 2) + '\n');
    return reply;
  }
}

export interface OpenAICompatibleConfig {
  baseUrl: string;
  apiKey: string;
  cheapModel: string;
  mainModel: string;
  fetchImpl?: typeof fetch;
}

/** Chat Completions with JSON output. temperature 0 for repeatable compile runs. */
export class OpenAICompatibleClient implements ModelClient {
  readonly cfg: OpenAICompatibleConfig;
  constructor(cfg: OpenAICompatibleConfig) {
    this.cfg = cfg;
  }

  async complete(req: ModelRequest): Promise<unknown> {
    const res = await (this.cfg.fetchImpl ?? fetch)(`${this.cfg.baseUrl.replace(/\/$/, '')}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${this.cfg.apiKey}` },
      body: JSON.stringify({
        model: req.tier === 'main' ? this.cfg.mainModel : this.cfg.cheapModel,
        temperature: 0,
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: req.system },
          { role: 'user', content: req.user },
        ],
      }),
    });
    if (!res.ok) throw new ModelHttpError(res.status);
    const body = (await res.json()) as { choices?: { message?: { content?: string } }[] };
    const text = body.choices?.[0]?.message?.content;
    if (typeof text !== 'string') throw new ModelReplyError('no message content');
    try {
      return JSON.parse(text);
    } catch {
      throw new ModelReplyError('reply is not JSON');
    }
  }
}

export class ModelHttpError extends Error {
  override name = 'ModelHttpError';
  readonly status: number;
  constructor(status: number) {
    super(`model provider returned HTTP ${status}`);
    this.status = status;
  }
}

export class ModelReplyError extends Error {
  override name = 'ModelReplyError';
}

/**
 * Real client from VALISE_MODEL_BASE_URL / VALISE_MODEL_API_KEY / VALISE_MODEL_CHEAP / VALISE_MODEL_MAIN.
 * Returns undefined when not configured, so callers can run without compile.
 */
export function clientFromEnv(env: NodeJS.ProcessEnv = process.env): ModelClient | undefined {
  const { VALISE_MODEL_BASE_URL: baseUrl, VALISE_MODEL_API_KEY: apiKey, VALISE_MODEL_CHEAP: cheap, VALISE_MODEL_MAIN: main } = env;
  if (!baseUrl || !apiKey || !cheap) return undefined;
  const real = new OpenAICompatibleClient({ baseUrl, apiKey, cheapModel: cheap, mainModel: main || cheap });
  return env.VALISE_RECORD_DIR ? new RecordingClient(real, env.VALISE_RECORD_DIR) : real;
}

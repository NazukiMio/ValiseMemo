// Model access for compile (08 §8.3): one interface, a recorded-reply replayer for tests, a recording
// wrapper, and one real provider (OpenAI-compatible HTTP: DeepSeek, Gemini's OpenAI endpoint, OpenRouter…).
// Keys come from the environment only; nothing here or in fixtures holds a key.

import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, closeSync, existsSync, fchmodSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const COMPILE_TASKS = ['extract', 'merge', 'profile', 'rewrite'] as const;
export type CompileTask = (typeof COMPILE_TASKS)[number];

export interface ModelRequest {
  task: CompileTask;
  /** cheap: extraction, merge, rewrite; main: profile rewrite (05 §5.4 step 5). */
  tier: 'cheap' | 'main';
  system: string;
  user: string;
}

/**
 * Why a host-model call failed, from a fixed vocabulary (M-pi-2). Audit rows store only these codes, never
 * provider, request or reply text, which can hold user content. Anything else is stored as `other`.
 */
export const HOST_ERROR_REASONS = [
  'no_context',
  'no_model',
  'cheap_model_missing',
  'timeout',
  'aborted_by_shutdown',
  'stop_reason_error',
  'stop_reason_aborted',
  'stop_reason_length',
  'thrown',
] as const;
export type HostErrorReason = (typeof HOST_ERROR_REASONS)[number];

export function knownReason(r: unknown): HostErrorReason | 'other' {
  return HOST_ERROR_REASONS.includes(r as HostErrorReason) ? (r as HostErrorReason) : 'other';
}

/**
 * Reasoning level a client requested for one call (M-perf-1). `default` = no level sent (the model's own);
 * `off` = the provider-neutral option sent without a level. Values are Pi's names; the provider may clamp them.
 */
export const REASONING_LEVELS = ['default', 'off', 'minimal', 'low', 'medium', 'high'] as const;
export type ReasoningLevel = (typeof REASONING_LEVELS)[number];
export function isReasoningLevel(v: unknown): v is ReasoningLevel {
  return REASONING_LEVELS.includes(v as ReasoningLevel);
}

/** Token counts and the requested reasoning level a client may report for one request, read by the compile call log. */
export interface CallUsage {
  input?: number;
  output?: number;
  reasoning?: number;
  reasoning_level?: ReasoningLevel;
}
export const callUsage = new WeakMap<ModelRequest, CallUsage>();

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
      assertSynthetic('dumping a missed request');
      writePrivate(join(this.dumpDir, req.task), `${hash}.request.json`, JSON.stringify(req, null, 2));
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
    assertSynthetic('recording model replies'); // before the (paid) call
    const reply = await this.inner.complete(req);
    try {
      writeRecordedReply(join(this.dir, req.task), `${requestHash(req)}.json`, JSON.stringify({ task: req.task, reply }, null, 2) + '\n');
    } catch {
      throw new RecordingWriteError('Could not write the compile reply recording.');
    }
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

export class RecordingWriteError extends Error {
  override name = 'RecordingWriteError';
}

export class RecordingRefused extends Error {
  override name = 'RecordingRefused';
}

/**
 * Recorded replies and dumped requests hold user content on disk where forgetting never reaches
 * (M-final F8). They are allowed only for stores of invented test data, declared with
 * VALISE_RECORD_SYNTHETIC=1 for the process.
 */
function assertSynthetic(what: string): void {
  if (process.env.VALISE_RECORD_SYNTHETIC !== '1') {
    throw new RecordingRefused(
      `${what} is refused: these files are outside forgetting. Set VALISE_RECORD_SYNTHETIC=1 only when the store holds invented test data.`,
    );
  }
}

/** Owner-only: directories 0700, files 0600 (also when overwriting an existing file). */
function writePrivate(dir: string, file: string, content: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, file);
  writeFileSync(path, content, { mode: 0o600 });
  chmodSync(path, 0o600);
}

/** Replace the hash atomically, without following an existing file's symlink or hard link. */
function writeRecordedReply(dir: string, file: string, content: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!lstatSync(dir).isDirectory()) throw new Error('Invalid recording task directory.');
  const temp = join(dir, `.${randomUUID()}.tmp`);
  const fd = openSync(temp, 'wx', 0o600);
  try {
    try {
      fchmodSync(fd, 0o600);
      writeFileSync(fd, content);
    } finally {
      closeSync(fd);
    }
    renameSync(temp, join(dir, file));
  } finally {
    rmSync(temp, { force: true });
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

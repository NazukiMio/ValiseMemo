// Content-hash cache of compile replies for PUBLIC benchmark data only. Same key as ReplayClient (requestHash).
// Deliberately separate from core's RecordingClient, whose synthetic-only guard (VALISE_RECORD_SYNTHETIC) stays untouched.
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { requestHash } from '../../../packages/core/src/compile/model.ts';

export class CachingClient {
  /**
   * @param inner ModelClient
   * @param dir cache directory (outside the repo)
   * @param namespace compile model chain id; replies from different models never mix
   * @param publicData must be true: the caller asserts the content is public benchmark data
   */
  constructor(inner, { dir, namespace, publicData }) {
    if (publicData !== true) throw new Error('CachingClient is for public benchmark data only (publicData: true required).');
    if (!dir || !namespace) throw new Error('CachingClient needs dir and namespace.');
    this.inner = inner;
    this.root = join(dir, namespace.replace(/[^A-Za-z0-9._-]+/g, '_'));
    this.stats = {};
    this.inflight = new Map(); // single flight: concurrent questions asking the same thing make one call
  }

  #tally(task, key) {
    (this.stats[task] ??= { hit: 0, miss: 0 })[key]++;
  }

  async complete(req) {
    const file = join(this.root, req.task, `${requestHash(req)}.json`);
    if (existsSync(file)) {
      try {
        const reply = JSON.parse(readFileSync(file, 'utf8')).reply;
        this.#tally(req.task, 'hit');
        return reply;
      } catch {
        // corrupt entry: fall through to a real call
      }
    }
    if (this.inflight.has(file)) {
      this.#tally(req.task, 'hit');
      return structuredClone(await this.inflight.get(file));
    }
    this.#tally(req.task, 'miss');
    const pending = this.#fill(file, req);
    this.inflight.set(file, pending);
    try {
      return structuredClone(await pending);
    } finally {
      this.inflight.delete(file);
    }
  }

  async #fill(file, req) {
    const reply = await this.inner.complete(req);
    mkdirSync(join(this.root, req.task), { recursive: true, mode: 0o700 });
    const tmp = join(this.root, req.task, `.${randomUUID()}.tmp`);
    writeFileSync(tmp, JSON.stringify({ task: req.task, reply }), { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, file);
    return reply;
  }
}

// Run-directory evidence: manifest, incremental jsonl logs, progress/heartbeat lines, and record building (full or partial).
import { appendFileSync, existsSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { summarizeCalls } from './calllog.mjs';

export const FILES = { manifest: 'run.json', questions: 'questions.jsonl', oracle: 'oracle.jsonl', calls: 'calls.jsonl', record: 'record.json' };

export function readJsonl(path) {
  if (!existsSync(path)) return [];
  const out = [];
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line));
    } catch {
      // a line torn by a kill: ignore it
    }
  }
  return out;
}

export const appendJsonl = (path, obj) => appendFileSync(path, JSON.stringify(obj) + '\n');

export function readManifest(dir) {
  return JSON.parse(readFileSync(join(dir, FILES.manifest), 'utf8'));
}
export function writeManifest(dir, m) {
  const p = join(dir, FILES.manifest);
  writeFileSync(`${p}.tmp`, JSON.stringify(m, null, 2) + '\n');
  renameSync(`${p}.tmp`, p);
}

const fmt = (ms) => {
  const s = Math.round(ms / 1000);
  return s >= 3600 ? `${Math.floor(s / 3600)}h${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}m` : `${Math.floor(s / 60)}m${String(s % 60).padStart(2, '0')}s`;
};

/** Tracks running questions for the heartbeat. Feed it call records and ingest progress. */
export class Monitor {
  constructor({ total, print = (l) => console.error(l), now = () => Date.now() }) {
    this.total = total;
    this.print = print;
    this.now = now;
    this.running = new Map();
    this.finished = 0;
    this.calls = {};
    this.n429 = 0;
    this.t0 = now();
  }
  begin(id) {
    this.running.set(id, { t0: this.now(), sessions: 0, of: null, calls: {}, n429: 0 });
  }
  session(id, done, of) {
    const r = this.running.get(id);
    if (r) Object.assign(r, { sessions: done, of });
  }
  record(event, rec) {
    if (event !== 'call') return;
    this.calls[rec.provider] = (this.calls[rec.provider] ?? 0) + 1;
    const r = this.running.get(rec.question_id);
    if (r) r.calls[rec.provider] = (r.calls[rec.provider] ?? 0) + 1;
    if (rec.outcome === 'error:http:429') {
      this.n429++;
      if (r) r.n429++;
    }
  }
  done(row) {
    this.running.delete(row.question_id);
    this.finished++;
    this.print(`[done ${this.finished}/${this.total}] ${row.question_id} ${row.group} ${row.correct ? 'correct' : `wrong${row.attribution ? ` (${row.attribution.class})` : ''}`} elapsed ${fmt(this.now() - this.t0)} calls ${fmtCalls(this.calls)} 429:${this.n429}`);
  }
  heartbeat() {
    for (const [id, r] of this.running) {
      this.print(`[running] ${id} sessions ${r.sessions}/${r.of ?? '?'} elapsed ${fmt(this.now() - r.t0)} calls ${fmtCalls(r.calls)} 429:${r.n429}`);
    }
  }
}
const fmtCalls = (c) => Object.entries(c).map(([p, n]) => `${p}:${n}`).join(',') || '-';

/**
 * Build record.json content from a run directory. Works while the run is unfinished: scores cover the finished
 * questions only and `complete` is false. `extra` carries what only a live process knows (gateway, call estimate...).
 */
export function buildRecord(dir, summarize, extra = {}) {
  const m = readManifest(dir);
  const rows = readJsonl(join(dir, FILES.questions));
  const oracle = new Map(readJsonl(join(dir, FILES.oracle)).map((o) => [o.question_id, o]));
  const byId = new Map(rows.map((r) => [r.question_id, r]));
  const ordered = m.sampledIds.map((id) => byId.get(id)).filter(Boolean).map((r) => (oracle.has(r.question_id) ? { ...r, oracle: oracle.get(r.question_id) } : r));
  const oracleDone = !m.config.oracle_pass || ordered.every((r) => r.oracle);
  const complete = ordered.length === m.sampledIds.length && oracleDone;
  const calls = readJsonl(join(dir, FILES.calls));
  const attempts = m.attempts.map((a) => ({ n: a.n, startedAt: a.startedAt, concurrency: a.concurrency, questions: ordered.filter((r) => r.attempt === a.n).map((r) => r.question_id) }));
  const cache = {};
  for (const a of m.attempts) for (const [t, c] of Object.entries(a.compileCache ?? {})) {
    cache[t] ??= { hit: 0, miss: 0 };
    cache[t].hit += c.hit;
    cache[t].miss += c.miss;
  }
  const last = [...m.attempts].reverse().find((a) => a.callEstimate);
  return {
    schemaVersion: 2, runId: m.runId, suite: 'longmemeval', variant: m.variant, seed: m.seed, date: m.date, stub: m.stub, perGroup: m.perGroup,
    complete, finished: { questions: ordered.length, of: m.sampledIds.length },
    config: m.config, dataset: m.dataset,
    scores: summarize(ordered),
    ...(m.config.oracle_pass && { oracleScores: summarize(ordered.filter((r) => r.oracle).map((r) => ({ ...r, correct: r.oracle.correct, attribution: r.oracle.attribution }))) }),
    sampledIds: m.sampledIds,
    attempts,
    models: { ...summarizeCalls(calls), judgeProvider: m.config.judge_provider },
    compileCache: { byTask: cache },
    callEstimate: last?.callEstimate ?? null,
    ...extra,
  };
}

// MIGRATE-1: an old agent's history into ValiseMemo (lab handoff/tasks/MIGRATE-1.md).
// - `migrate/v1` is an export directory: manifest.json, conversations.jsonl, memory/ (+ memory/manifest.json),
//   failures.jsonl (optional). `packMigration` writes it from the agent's raw dump; `parseExport` reads it.
// - Raw conversations become records in closed sessions (end_reason `migrated`) and are compiled by the normal
//   batch path in the daemon. Memory-file paragraphs and the agent's failures become low-trust `intake` entries the
//   user reviews (migrate/intake.ts). Nothing here writes an item.
// - Every text goes through the product `redact` and the migration rules (capture/redact-migrate.ts), in pack and
//   again on import: the agent's own redaction is never trusted.
// - Idempotent by a hash of each source line (`migrate_imports`); a forgotten line is never imported again.

import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, isAbsolute, join, normalize, relative, sep } from 'node:path';
import { addHits, MIGRATE_RULES_NAME, redactMigrate } from '../capture/redact-migrate.ts';
import { applyExperienceBatch, prepareExperienceBatch } from '../compile/experience.ts';
import { compiledThrough } from '../compile/watermark.ts';
import type { RetrieveConfig } from '../retrieve/config.ts';
import { audit } from '../store/audit.ts';
import { getFlag, newId, nowTs, openStore, tx, type Db } from '../store/db.ts';
import { appendRecord, closeSession, openSession } from '../store/records.ts';

export const MIGRATE_FORMAT = 'migrate/v1';
export const FAILURE_TYPES = ['forgot', 'misremembered', 'wrong_date', 'stale', 'contradiction', 'over_generalized',
  'over_referenced', 'repeated_correction', 'wrong_place', 'other'] as const;
/** Host session ids of migrated sessions start with this; the intake carriers use `<prefix><agent>:intake`. */
export const MIGRATE_SESSION_PREFIX = 'migrate:';
export const MEMORY_SOURCE = 'external:migrate-memory';
export const FAILURE_SOURCE = 'external:migrate-failure';

/** A malformed export. The message names the file and line, never their content. */
export class MigrateFormatError extends Error {
  override name = 'MigrateFormatError';
}

export interface ExportMessage {
  session_id: string;
  ts: string;
  role: 'user' | 'assistant' | 'tool';
  content: string;
  tool_name?: string | null;
  sensitive?: boolean;
}
export interface ExportFailure {
  date: string;
  failure_type: (typeof FAILURE_TYPES)[number];
  memory_ref?: string;
  what_happened: string;
  evidence?: string;
  user_reaction?: string;
  root_cause_guess?: string;
  uncertain?: boolean;
}
export interface MemoryFileEntry { path: string; mtime: string; bytes: number }
export interface CronSession { session_id: string; started_at?: string; task?: string; ok?: boolean }
export interface ExportManifest {
  format: typeof MIGRATE_FORMAT;
  source_agent: string;
  exported_at: string;
  counts: { sessions: number; messages: number; cron_sessions: number; memory_files: number; failures: number };
  redaction: { rules: string; hits: Record<string, number> };
  cron_sessions?: CronSession[];
}

export interface ParsedExport {
  manifest: ExportManifest;
  /** In line order; `line` is 1-based. */
  messages: (ExportMessage & { line: number; epoch: number })[];
  memory: { path: string; mtime: string; text: string }[];
  failures: (ExportFailure & { line: number })[];
}

// ---- validation ----

const ZONED = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/;

function fail(file: string, line: number | null, why: string): never {
  throw new MigrateFormatError(`${file}${line === null ? '' : `:${line}`}: ${why}`);
}

function zonedEpoch(v: unknown, file: string, line: number | null, field: string): number {
  if (typeof v !== 'string' || !ZONED.test(v)) fail(file, line, `${field} must be an ISO 8601 date-time with a zone (Z or +HH:MM)`);
  const ms = Date.parse(v);
  if (!Number.isFinite(ms)) fail(file, line, `${field} is not a valid date-time`);
  return Math.floor(ms / 1000);
}

function str(v: unknown, file: string, line: number | null, field: string, optional = false): string | undefined {
  if (v === undefined || v === null) return optional ? undefined : fail(file, line, `${field} is required`);
  if (typeof v !== 'string') fail(file, line, `${field} must be a string`);
  return v;
}

function jsonLines(path: string, file: string): { value: Record<string, unknown>; line: number }[] {
  const out: { value: Record<string, unknown>; line: number }[] = [];
  const lines = readFileSync(path, 'utf8').split('\n');
  for (const [i, raw] of lines.entries()) {
    if (!raw.trim()) continue;
    let value: unknown;
    try {
      value = JSON.parse(raw);
    } catch {
      fail(file, i + 1, 'not valid JSON');
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) fail(file, i + 1, 'expected a JSON object');
    out.push({ value: value as Record<string, unknown>, line: i + 1 });
  }
  return out;
}

function checkMessage(v: Record<string, unknown>, file: string, line: number): ExportMessage & { line: number; epoch: number } {
  const session_id = str(v.session_id, file, line, 'session_id')!;
  if (!session_id.trim()) fail(file, line, 'session_id is empty');
  const epoch = zonedEpoch(v.ts, file, line, 'ts');
  const role = v.role;
  if (role !== 'user' && role !== 'assistant' && role !== 'tool') fail(file, line, 'role must be user, assistant or tool');
  const content = str(v.content, file, line, 'content')!;
  const tool_name = str(v.tool_name, file, line, 'tool_name', true) ?? null;
  if (tool_name !== null && !/^[A-Za-z0-9_.:-]{1,64}$/.test(tool_name)) fail(file, line, 'tool_name must be 1-64 characters of [A-Za-z0-9_.:-]');
  if (v.sensitive !== undefined && typeof v.sensitive !== 'boolean') fail(file, line, 'sensitive must be true or false');
  return { session_id, ts: v.ts as string, role, content, tool_name, sensitive: v.sensitive === true, line, epoch };
}

function checkFailure(v: Record<string, unknown>, file: string, line: number): ExportFailure & { line: number } {
  const failure_type = v.failure_type;
  if (!(FAILURE_TYPES as readonly unknown[]).includes(failure_type)) fail(file, line, `failure_type must be one of ${FAILURE_TYPES.join(', ')}`);
  const what_happened = str(v.what_happened, file, line, 'what_happened')!;
  if (!what_happened.trim()) fail(file, line, 'what_happened is empty');
  if (v.uncertain !== undefined && typeof v.uncertain !== 'boolean') fail(file, line, 'uncertain must be true or false');
  const opt = (k: string) => str(v[k], file, line, k, true);
  return {
    date: str(v.date, file, line, 'date')!, failure_type: failure_type as ExportFailure['failure_type'], what_happened, line,
    ...(opt('memory_ref') && { memory_ref: opt('memory_ref') }), ...(opt('evidence') && { evidence: opt('evidence') }),
    ...(opt('user_reaction') && { user_reaction: opt('user_reaction') }), ...(opt('root_cause_guess') && { root_cause_guess: opt('root_cause_guess') }),
    ...(v.uncertain === true && { uncertain: true }),
  };
}

/** A relative path inside a directory, or an error (no absolute paths, no `..`). */
function inside(dir: string, rel: string, file: string): string {
  if (typeof rel !== 'string' || !rel || isAbsolute(rel) || normalize(rel).split(sep).includes('..')) fail(file, null, 'memory paths must be relative and stay inside memory/');
  return join(dir, rel);
}

/** Reads and validates a `migrate/v1` directory. Nothing is written. */
export function parseExport(dir: string): ParsedExport {
  const mpath = join(dir, 'manifest.json');
  if (!existsSync(mpath)) fail('manifest.json', null, 'missing');
  let manifest: ExportManifest;
  try {
    manifest = JSON.parse(readFileSync(mpath, 'utf8')) as ExportManifest;
  } catch {
    fail('manifest.json', null, 'not valid JSON');
  }
  if (manifest?.format !== MIGRATE_FORMAT) fail('manifest.json', null, `format must be "${MIGRATE_FORMAT}"`);
  if (typeof manifest.source_agent !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,31}$/.test(manifest.source_agent)) {
    fail('manifest.json', null, 'source_agent must be 1-32 characters of [a-z0-9_-]');
  }
  zonedEpoch(manifest.exported_at, 'manifest.json', null, 'exported_at');
  const cpath = join(dir, 'conversations.jsonl');
  if (!existsSync(cpath)) fail('conversations.jsonl', null, 'missing');
  const messages = jsonLines(cpath, 'conversations.jsonl').map(({ value, line }) => checkMessage(value, 'conversations.jsonl', line));
  const memory: ParsedExport['memory'] = [];
  const memDir = join(dir, 'memory');
  if (existsSync(memDir)) {
    const listPath = join(memDir, 'manifest.json');
    if (!existsSync(listPath)) fail('memory/manifest.json', null, 'missing (memory/ needs a file list with mtimes)');
    let list: MemoryFileEntry[];
    try {
      list = JSON.parse(readFileSync(listPath, 'utf8')) as MemoryFileEntry[];
    } catch {
      fail('memory/manifest.json', null, 'not valid JSON');
    }
    if (!Array.isArray(list)) fail('memory/manifest.json', null, 'expected an array');
    for (const [i, e] of list.entries()) {
      const path = inside(memDir, e?.path, 'memory/manifest.json');
      zonedEpoch(e.mtime, 'memory/manifest.json', i + 1, 'mtime');
      if (!existsSync(path) || !statSync(path).isFile()) fail('memory/manifest.json', i + 1, 'listed file is missing');
      memory.push({ path: e.path, mtime: e.mtime, text: readFileSync(path, 'utf8') });
    }
  }
  const fpath = join(dir, 'failures.jsonl');
  const failures = existsSync(fpath) ? jsonLines(fpath, 'failures.jsonl').map(({ value, line }) => checkFailure(value, 'failures.jsonl', line)) : [];
  return { manifest, messages, memory, failures };
}

// ---- memory paragraphs ----

const LIST_ITEM = /^\s*(?:[-*+]|\d+[.)])\s+/;
const REF = /^\s*(?:[-*+]\s*|\d+[.)]\s*)?(?:\*\*)?\[?([A-Z]{1,3}\d{1,4})\]?(?:\*\*)?(?=[\s:：.)\]-]|$)/;

/** One entry per paragraph (blank-line separated); each list item is its own entry. Headings and rules alone are skipped. */
export function memoryParagraphs(text: string): string[] {
  const out: string[] = [];
  for (const block of text.replace(/\r\n?/g, '\n').split(/\n\s*\n/)) {
    let cur: string[] = [];
    const flush = () => {
      const p = cur.join('\n').trim();
      if (p && !/^(?:#{1,6}\s.*|[-*_]{3,}|```\w*)$/.test(p)) out.push(p);
      cur = [];
    };
    for (const line of block.split('\n')) {
      if (LIST_ITEM.test(line) || /^#{1,6}\s/.test(line)) flush();
      cur.push(line);
      if (/^#{1,6}\s/.test(line)) flush();
    }
    flush();
  }
  return out;
}

/** A memory reference such as M02 or U15 at the start of a paragraph, if any. */
export function memoryRef(paragraph: string): string | null {
  return REF.exec(paragraph)?.[1] ?? null;
}

// ---- pack: the agent's raw dump into the migrate/v1 layout ----

export interface PackInput {
  agent: string;
  /** JSONL of ExportMessage, plus optional `cron: true` for automatic sessions. */
  messages: string;
  cron?: string;
  /** Memory files or directories (directories: every regular file inside, recursively). */
  memory?: string[];
  failures?: string;
  out: string;
  now?: Date;
}

function writePrivate(path: string, content: string): void {
  writeFileSync(path, content, { mode: 0o600 });
  chmodSync(path, 0o600);
}

function filesUnder(path: string): string[] {
  if (statSync(path).isFile()) return [path];
  return readdirSync(path, { withFileTypes: true }).flatMap((d) => (d.name.startsWith('.') ? [] : d.isDirectory() ? filesUnder(join(path, d.name)) : d.isFile() ? [join(path, d.name)] : []));
}

const isoZone = (d: Date) => d.toISOString().replace(/\.\d{3}Z$/, 'Z');

/**
 * Writes a `migrate/v1` directory from an agent's raw dump. Every text is redacted by fixed rules here (the product
 * rules plus the migration rules); the hit counts go into manifest.json. Cron messages become session metadata only.
 */
export function packMigration(input: PackInput): ExportManifest {
  if (!/^[a-z0-9][a-z0-9_-]{0,31}$/.test(input.agent)) throw new MigrateFormatError('agent must be 1-32 characters of [a-z0-9_-]');
  if (existsSync(input.out) && readdirSync(input.out).length) throw new MigrateFormatError(`output directory is not empty: ${input.out}`);
  mkdirSync(input.out, { recursive: true, mode: 0o700 });
  const hits: Record<string, number> = {};
  const red = (t: string) => {
    const r = redactMigrate(t);
    addHits(hits, r.hits);
    return r.text;
  };
  const human: string[] = [];
  const cron = new Map<string, CronSession>();
  const sessions = new Set<string>();
  const raw = jsonLines(input.messages, basename(input.messages));
  for (const { value, line } of raw) {
    if (value.cron === true) {
      const id = str(value.session_id, basename(input.messages), line, 'session_id')!;
      const c = cron.get(id) ?? { session_id: id };
      if (!c.started_at && typeof value.ts === 'string') c.started_at = value.ts;
      if (typeof value.task === 'string') c.task = red(value.task);
      if (typeof value.ok === 'boolean') c.ok = value.ok;
      cron.set(id, c);
      continue;
    }
    const m = checkMessage(value, basename(input.messages), line);
    sessions.add(m.session_id);
    human.push(JSON.stringify({ session_id: m.session_id, ts: m.ts, role: m.role, content: red(m.content), ...(m.tool_name && { tool_name: m.tool_name }), ...(m.sensitive && { sensitive: true }) }));
  }
  if (input.cron) {
    for (const { value, line } of jsonLines(input.cron, basename(input.cron))) {
      const id = str(value.session_id, basename(input.cron), line, 'session_id')!;
      cron.set(id, { session_id: id, ...(typeof value.started_at === 'string' && { started_at: value.started_at }),
        ...(typeof value.task === 'string' && { task: red(value.task) }), ...(typeof value.ok === 'boolean' && { ok: value.ok }) });
    }
  }
  writePrivate(join(input.out, 'conversations.jsonl'), human.join('\n') + (human.length ? '\n' : ''));
  const files: MemoryFileEntry[] = [];
  if (input.memory?.length) {
    const memDir = join(input.out, 'memory');
    mkdirSync(memDir, { recursive: true, mode: 0o700 });
    for (const root of input.memory) {
      for (const f of filesUnder(root)) {
        const rel = (statSync(root).isFile() ? basename(f) : relative(root, f)).split(sep).join('/');
        if (files.some((x) => x.path === rel)) throw new MigrateFormatError(`two memory files map to the same path: ${rel}`);
        const target = join(memDir, rel);
        mkdirSync(join(target, '..'), { recursive: true, mode: 0o700 });
        const text = red(readFileSync(f, 'utf8'));
        writePrivate(target, text);
        files.push({ path: rel, mtime: isoZone(statSync(f).mtime), bytes: Buffer.byteLength(text) });
      }
    }
    writePrivate(join(memDir, 'manifest.json'), JSON.stringify(files, null, 2) + '\n');
  }
  let failures = 0;
  if (input.failures) {
    const lines = jsonLines(input.failures, basename(input.failures)).map(({ value, line }) => {
      const f = checkFailure(value, basename(input.failures!), line);
      const { line: _l, ...rest } = f;
      for (const k of ['what_happened', 'evidence', 'user_reaction', 'root_cause_guess'] as const) if (rest[k]) rest[k] = red(rest[k]!);
      return JSON.stringify(rest);
    });
    failures = lines.length;
    writePrivate(join(input.out, 'failures.jsonl'), lines.join('\n') + (lines.length ? '\n' : ''));
  }
  const manifest: ExportManifest = {
    format: MIGRATE_FORMAT, source_agent: input.agent, exported_at: isoZone(input.now ?? new Date()),
    counts: { sessions: sessions.size, messages: human.length, cron_sessions: cron.size, memory_files: files.length, failures },
    redaction: { rules: MIGRATE_RULES_NAME, hits },
    cron_sessions: [...cron.values()],
  };
  writePrivate(join(input.out, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  return manifest;
}

// ---- plan: what an import would write ----

const sha = (parts: unknown[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');

export interface PlannedMessage { hash: string; session_id: string; epoch: number; ts: string; line: number; role: ExportMessage['role']; tool_name: string | null; text: string; sensitive: boolean; hits: Record<string, number> }
export interface PlannedEntry { hash: string; kind: 'memory' | 'failure'; text: string; hits: Record<string, number>; title: string; url: string | null; assessment: Record<string, unknown>; ref: string | null }
export interface MigrationPlan {
  agent: string;
  /** A hash over every source line (no content). */
  exportHash: string;
  sessions: { session_id: string; messages: PlannedMessage[] }[];
  entries: PlannedEntry[];
  cronSessions: number;
  /** The hit counts the export's manifest reports for redaction at pack time. */
  packRedactions: Record<string, number>;
}

/** Redacts and orders an export (time order, then line order); hashes are of the text as received. */
/** Hit counts from a manifest: rule names to whole numbers; anything else is dropped. */
function validHits(h: unknown): Record<string, number> {
  const out: Record<string, number> = {};
  if (h && typeof h === 'object') for (const [k, n] of Object.entries(h)) if (/^[a-z0-9-]{1,32}$/.test(k) && Number.isInteger(n) && (n as number) >= 0) out[k] = n as number;
  return out;
}

export function planImport(parsed: ParsedExport): MigrationPlan {
  const agent = parsed.manifest.source_agent;
  const ordered = [...parsed.messages].sort((a, b) => a.epoch - b.epoch || a.line - b.line);
  const bySession = new Map<string, PlannedMessage[]>();
  for (const m of ordered) {
    const r = redactMigrate(m.content);
    const p: PlannedMessage = { hash: sha(['message', agent, m.session_id, m.ts, m.role, m.tool_name ?? null, m.content]), session_id: m.session_id, epoch: m.epoch,
      ts: m.ts, line: m.line, role: m.role, tool_name: m.tool_name ?? null, text: r.text, sensitive: m.sensitive === true, hits: r.hits };
    const list = bySession.get(m.session_id) ?? [];
    list.push(p);
    bySession.set(m.session_id, list);
  }
  const entries: PlannedEntry[] = [];
  for (const f of parsed.memory) {
    for (const [i, para] of memoryParagraphs(f.text).entries()) {
      const r = redactMigrate(para);
      const ref = memoryRef(r.text);
      entries.push({ hash: sha(['memory', agent, f.path, para]), kind: 'memory', text: r.text, hits: r.hits, title: `${f.path} ¶${i + 1}`, url: `memory/${f.path}`,
        assessment: { trust: 'low', kind: 'memory_file', mtime: f.mtime, ...(ref && { ref }) }, ref });
    }
  }
  for (const f of parsed.failures) {
    const r = redactMigrate(f.what_happened);
    const { line: _l, ...rest } = f;
    entries.push({ hash: sha(['failure', agent, rest]), kind: 'failure', text: r.text, hits: r.hits, title: `${f.failure_type} ${redactMigrate(f.date).text}`, url: null,
      assessment: { trust: 'low', kind: 'failure', failure_type: f.failure_type, ...(f.memory_ref && { memory_ref: redactMigrate(f.memory_ref).text }), ...(f.uncertain && { uncertain: true }) }, ref: null });
  }
  const exportHash = sha([agent, ...ordered.map((m) => sha([m.session_id, m.ts, m.role, m.content])), ...entries.map((e) => e.hash)]);
  return { agent, exportHash, sessions: [...bySession].map(([session_id, messages]) => ({ session_id, messages })), entries, cronSessions: parsed.manifest.cron_sessions?.length ?? 0,
    packRedactions: validHits(parsed.manifest.redaction?.hits) };
}

// ---- import ----

export class MigrateRefused extends Error {
  override name = 'MigrateRefused';
}

export interface ImportCounts {
  sessions: number;
  records: { user: number; assistant: number; tool: number };
  skipped: number;
  intake: { memory: number; failure: number };
  redactions: Record<string, number>;
}

/** Records written by a non-migrated session (live use). */
export function liveRecordCount(db: Db): number {
  return (db.prepare(`SELECT count(*) n FROM records r JOIN sessions s USING (session_id)
    WHERE s.host_session_id IS NULL OR s.host_session_id NOT LIKE '${MIGRATE_SESSION_PREFIX}%'`).get() as { n: number }).n;
}

const seen = (db: Db, hash: string) => !!db.prepare('SELECT 1 FROM migrate_imports WHERE hash = ?').get(hash);

/** Drops hashes already in `migrate_imports` (if `db` is given) and intra-batch duplicates, sharing one dedup rule between estimate and import. */
function dedupPlan(db: Db | null, plan: MigrationPlan): { plan: MigrationPlan; skipped: number } {
  const batchSeen = new Set<string>();
  const keep = (hash: string) => {
    if (batchSeen.has(hash) || (db !== null && seen(db, hash))) return false;
    batchSeen.add(hash);
    return true;
  };
  let skipped = 0;
  const sessions = plan.sessions.map((s) => {
    const messages = s.messages.filter((m) => keep(m.hash));
    skipped += s.messages.length - messages.length;
    return { ...s, messages };
  }).filter((s) => s.messages.length > 0);
  const entries = plan.entries.filter((e) => keep(e.hash));
  skipped += plan.entries.length - entries.length;
  return { plan: { ...plan, sessions, entries }, skipped };
}

/**
 * Writes the plan: one closed session per export session (records in time order on the interaction clock, original
 * time kept in `meta.migrate`), then one intake carrier session. Lines already imported (by hash) or duplicated
 * within the batch are skipped. Refused when the store already holds live records, unless `afterUse` (see the
 * MIGRATE-1 report on ordering).
 */
export function importPlan(db: Db, plan: MigrationPlan, opts: { afterUse?: boolean; now?: number } = {}): ImportCounts {
  if (!opts.afterUse && liveRecordCount(db) > 0) {
    throw new MigrateRefused('this store already has records from daily use; import before daily use, or pass --after-use (old history then sorts after new on the interaction clock)');
  }
  const now = opts.now ?? nowTs();
  const deduped = dedupPlan(db, plan);
  const counts: ImportCounts = { sessions: 0, records: { user: 0, assistant: 0, tool: 0 }, skipped: deduped.skipped, intake: { memory: 0, failure: 0 }, redactions: {} };
  const mark = db.prepare('INSERT INTO migrate_imports (hash, kind, record_id, created_ts) VALUES (?, ?, ?, ?)');
  for (const s of deduped.plan.sessions) {
    const fresh = s.messages;
    if (!fresh.length) continue;
    tx(db, () => {
      const sid = openSession(db, `${MIGRATE_SESSION_PREFIX}${plan.agent}:${s.session_id}`, fresh[0]!.epoch);
      for (const m of fresh) {
        const source = m.role === 'tool' ? `tool:${m.tool_name ?? 'unknown'}` : m.role;
        const rec = appendRecord(db, { session_id: sid, role: m.role, source, content: m.text, ts: m.epoch, ...(m.sensitive && { sensitivity: 'sensitive' as const }),
          meta: { migrate: { agent: plan.agent, session: s.session_id, ts: m.ts, line: m.line }, ...(Object.keys(m.hits).length && { migrate_redactions: m.hits }) } });
        mark.run(m.hash, 'message', rec.record_id, now);
        counts.records[m.role]++;
        addHits(counts.redactions, m.hits);
      }
      closeSession(db, sid, 'migrated', undefined, false, fresh.at(-1)!.epoch);
      counts.sessions++;
    });
  }
  const entries = deduped.plan.entries;
  if (entries.length) {
    tx(db, () => {
      const sid = openSession(db, `${MIGRATE_SESSION_PREFIX}${plan.agent}:intake`, now);
      const insert = db.prepare(`INSERT INTO intake (intake_id, record_id, feed, url, title, summary, assessment, status, created_ts)
        VALUES (?, ?, ?, ?, ?, ?, ?, 'proposed', ?)`);
      const refIds = new Map<string, string>();
      for (const e of entries.filter((x) => x.kind === 'memory')) {
        const rec = appendRecord(db, { session_id: sid, role: 'external', source: MEMORY_SOURCE, content: e.text, ts: now, meta: { migrate: { agent: plan.agent, kind: 'memory' }, ...(Object.keys(e.hits).length && { migrate_redactions: e.hits }) } });
        const id = newId('in');
        insert.run(id, rec.record_id, `migrate:${plan.agent}:memory`, e.url, e.title, rec.content, JSON.stringify(e.assessment), now);
        mark.run(e.hash, 'memory', rec.record_id, now);
        if (e.ref && !refIds.has(e.ref)) refIds.set(e.ref, id);
        counts.intake.memory++;
        addHits(counts.redactions, e.hits);
      }
      // A failure points to the memory paragraph its memory_ref names (this import or an earlier one).
      const earlier = (ref: string) => (db.prepare(`SELECT intake_id FROM intake WHERE feed = ? AND json_extract(assessment, '$.ref') = ? ORDER BY rowid LIMIT 1`)
        .get(`migrate:${plan.agent}:memory`, ref) as { intake_id: string } | undefined)?.intake_id;
      for (const e of entries.filter((x) => x.kind === 'failure')) {
        const ref = e.assessment.memory_ref as string | undefined;
        const pointsTo = ref ? refIds.get(ref) ?? earlier(ref) : undefined;
        const rec = appendRecord(db, { session_id: sid, role: 'external', source: FAILURE_SOURCE, content: e.text, ts: now, meta: { migrate: { agent: plan.agent, kind: 'failure' }, ...(Object.keys(e.hits).length && { migrate_redactions: e.hits }) } });
        insert.run(newId('in'), rec.record_id, `migrate:${plan.agent}:failure`, e.url, e.title, rec.content,
          JSON.stringify({ ...e.assessment, ...(pointsTo && { points_to: pointsTo }) }), now);
        mark.run(e.hash, 'failure', rec.record_id, now);
        counts.intake.failure++;
        addHits(counts.redactions, e.hits);
      }
      closeSession(db, sid, 'migrated', undefined, false, now);
    });
  }
  audit(db, 'user', 'migrate_import', plan.agent, undefined, { sessions: counts.sessions, records: counts.records, skipped: counts.skipped, intake: counts.intake,
    ...(counts.sessions + counts.intake.memory + counts.intake.failure > 0 && { pack_redactions: plan.packRedactions }) });
  return counts;
}

// ---- estimate (dry run) and the confirm token ----

export interface ImportEstimate {
  records: { user: number; assistant: number; tool: number };
  sessions: number;
  cronSessionsSkipped: number;
  intake: { memory: number; failure: number };
  /** Already imported (by hash): nothing is written for them. */
  skipped: number;
  /** Batch compile calls for the migrated records, assuming no length split and no retry. */
  compileCalls: number;
  /** Up to one cue call per batch when `compile.cues` is on. */
  cueCalls: number;
  redactions: Record<string, number>;
}

/**
 * The real batch planner on a throwaway in-memory store: nothing touches the user's store or its WAL. Each batch is
 * applied with an empty reply, which advances the watermark exactly as a compiled batch does.
 */
export function estimateImport(db: Db | null, plan: MigrationPlan, compileConfig: Partial<RetrieveConfig>, cues: boolean): ImportEstimate {
  const { plan: unseen, skipped } = dedupPlan(db, plan);
  const mem = openStore(':memory:');
  try {
    const counts = importPlan(mem, unseen, { afterUse: true });
    let calls = 0;
    for (;;) {
      const work = prepareExperienceBatch(mem, { config: compileConfig });
      if (!work) break;
      calls++;
      applyExperienceBatch(mem, work, { changes: [] });
      if (calls > 100_000) throw new Error('estimate did not converge');
    }
    return { records: counts.records, sessions: counts.sessions, cronSessionsSkipped: plan.cronSessions, intake: counts.intake, skipped: skipped + counts.skipped,
      compileCalls: calls, cueCalls: cues ? calls : 0, redactions: counts.redactions };
  } finally {
    mem.close();
  }
}

/** A short token over the export and its estimate; the real import must repeat it, so it cannot skip the dry run. */
export function confirmToken(plan: MigrationPlan, estimate: ImportEstimate): string {
  return createHash('sha256').update(JSON.stringify([plan.exportHash, estimate.compileCalls, estimate.cueCalls, estimate.records, estimate.intake])).digest('hex').slice(0, 10);
}

// ---- verify ----

export interface MigrateStatus {
  records: { user: number; assistant: number; tool: number };
  sessions: number;
  compile: { compiled: number; total: number; sensitive: number; state: string | null; error: string | null };
  items: Record<string, number>;
  intake: Record<string, Record<string, number>>;
  /** Hits counted again on import (the export was redacted at pack time; these are what pack missed). */
  redactions: Record<string, number>;
  /** Hits the export manifests reported at pack time, summed over imports that added anything. */
  packRedactions: Record<string, number>;
}

export function migrateStatus(db: Db): MigrateStatus {
  const conv = `SELECT r.rowid AS rid, r.role, r.sensitivity, r.meta FROM records r JOIN sessions s USING (session_id)
    WHERE s.host_session_id LIKE '${MIGRATE_SESSION_PREFIX}%' AND s.host_session_id NOT LIKE '%:intake'`;
  const rows = db.prepare(conv).all() as { rid: number; role: string; sensitivity: string; meta: string | null }[];
  const records = { user: 0, assistant: 0, tool: 0 };
  const redactions: Record<string, number> = {};
  const through = compiledThrough(db);
  let compiled = 0;
  let sensitive = 0;
  for (const r of rows) {
    if (r.role in records) records[r.role as keyof typeof records]++;
    if (r.rid <= through) compiled++;
    if (r.sensitivity === 'sensitive') sensitive++;
    const meta = r.meta ? JSON.parse(r.meta) as { migrate_redactions?: Record<string, number>; redactions?: Record<string, number> } : {};
    addHits(redactions, meta.migrate_redactions ?? {});
  }
  for (const r of db.prepare(`SELECT meta FROM records WHERE source IN ('${MEMORY_SOURCE}', '${FAILURE_SOURCE}')`).all() as { meta: string | null }[]) {
    addHits(redactions, (r.meta ? JSON.parse(r.meta) as { migrate_redactions?: Record<string, number> } : {}).migrate_redactions ?? {});
  }
  const packRedactions: Record<string, number> = {};
  for (const r of db.prepare(`SELECT after FROM audit_log WHERE action = 'migrate_import'`).all() as { after: string | null }[]) {
    addHits(packRedactions, (r.after ? JSON.parse(r.after) as { pack_redactions?: Record<string, number> } : {}).pack_redactions ?? {});
  }
  const state = getFlag(db, 'service_compile_state');
  const parsed = state ? JSON.parse(state) as { state?: string; error?: string } : {};
  const items: Record<string, number> = {};
  for (const r of db.prepare(`SELECT i.status, count(DISTINCT i.item_id) n FROM items i JOIN item_evidence e USING (item_id) JOIN records r USING (record_id)
      JOIN sessions s ON s.session_id = r.session_id WHERE s.host_session_id LIKE '${MIGRATE_SESSION_PREFIX}%' GROUP BY i.status`).all() as { status: string; n: number }[]) items[r.status] = r.n;
  const intake: Record<string, Record<string, number>> = {};
  for (const r of db.prepare(`SELECT feed, status, count(*) n FROM intake WHERE feed LIKE 'migrate:%' GROUP BY feed, status`).all() as { feed: string; status: string; n: number }[]) {
    (intake[r.feed] ??= {})[r.status] = r.n;
  }
  return { records, sessions: (db.prepare(`SELECT count(*) n FROM sessions WHERE host_session_id LIKE '${MIGRATE_SESSION_PREFIX}%' AND host_session_id NOT LIKE '%:intake'`).get() as { n: number }).n,
    compile: { compiled, total: rows.length, sensitive, state: parsed.state ?? null, error: parsed.error ?? null }, items, intake, redactions, packRedactions };
}

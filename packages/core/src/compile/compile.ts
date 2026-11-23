// Minimal compile (05 §5.4 steps 1-5, M2-min-1): rule filter, extraction, merge with conflict handling,
// initial status rules, profile rewrite, and draining the forget rewrite queue (04 §4.14).
// Out of scope here: handoff cards, commitments, rules, persona layers, maintenance, daily compile.
//
// Range and idempotency: compile reads records past a rowid watermark (flags.compiled_through_rowid) and
// moves it only after the run succeeded, so a range is compiled once. Deleting records clamps the watermark
// (store/forget.ts) because SQLite can reuse the highest rowid.

import { type Db, tx, nowTs, getFlag, setFlag, truncateWal } from '../store/db.ts';
import { audit } from '../store/audit.ts';
import {
  addEvidence, canTransition, createItem, evidenceOf, getItem, setStatus, supersede, updateItem,
  type CreateItemInput, type ItemRow, type SourceType, type Status,
} from '../store/items.ts';
import { latestSnapshot, saveSnapshot } from '../store/injections.ts';
import { currentTick } from '../store/records.ts';
import { forgetGeneration } from '../store/forget.ts';
import { recall } from '../retrieve/recall.ts';
import { allEntries } from '../retrieve/types.ts';
import { privacyLevel, resolveConfig, type RetrieveConfig } from '../retrieve/config.ts';
import { estimateTokens } from '../retrieve/tokens.ts';
import { dropAssistantClauses, neutralizeKinship, secrecyRequested } from './faithful.ts';
import { PROFILE_DIRTY, profileEligible, profilePicks } from './profile.ts';
import { callUsage, isReasoningLevel, knownReason, type ModelClient, type ModelRequest } from './model.ts';
import { detectDirective } from '../capture/directives.ts';
import { redact } from '../capture/redact.ts';
import { GIST_MAX_CHARS, aliasesOf, cleanAliases, type Visibility } from '../store/items.ts';
import { buildRequest } from './prompts.ts';
import { parseExtractReply, parseMerge, parseProfile, parseRewrite, type Candidate, type MergeDecision } from './schema.ts';

export class ForgottenDuringCompile extends Error {
  override name = 'ForgottenDuringCompile';
}

/**
 * What one compile run has read and may have sent to the model: record ids, and items with the text the
 * model saw. A forget only aborts the run when it hit one of these (M-final-2 N3).
 */
interface RunCtx {
  gen: number;
  holdSensitive: boolean;
  /** What the extract request showed of each record (text, tool input summary, nothing for hidden content). */
  shown: Map<string, string>;
  records: Set<string>;
  items: Map<string, { gist: string; condition: string | null; queued: boolean }>;
}

const isQueued = (db: Db, itemId: string): boolean => !!db.prepare('SELECT 1 FROM rewrite_queue WHERE item_id = ?').get(itemId);

/** Known lineage, including uncited context copied into a stored item (06 §6.2). */
function markedEvidenceCheck(db: Db): (item: ItemRow) => boolean {
  const marked = db.prepare(
    `SELECT 1 FROM item_evidence e JOIN records r ON r.record_id = e.record_id
     WHERE e.item_id = ? AND r.sensitivity = 'sensitive' LIMIT 1`,
  );
  return (item) => !!marked.get(item.item_id);
}

function readItems(db: Db, run: RunCtx, list: Pick<ItemRow, 'item_id' | 'gist' | 'condition'>[]): void {
  for (const i of list) if (!run.items.has(i.item_id)) run.items.set(i.item_id, { gist: i.gist, condition: i.condition, queued: isQueued(db, i.item_id) });
}

/** Did a forget since the run started touch anything the run read? DB checks, so a forget from another process counts. */
function runWasHit(db: Db, run: RunCtx): boolean {
  const ids = [...run.records];
  for (let i = 0; i < ids.length; i += 500) {
    const part = ids.slice(i, i + 500);
    const n = (db.prepare(`SELECT count(*) n FROM records WHERE record_id IN (${part.map(() => '?').join(',')})`).get(...part) as { n: number }).n;
    if (n !== part.length) return true;
  }
  for (const [id, seen] of run.items) {
    const cur = getItem(db, id);
    if (!cur || cur.gist !== seen.gist || cur.condition !== seen.condition) return true;
    if (!seen.queued && isQueued(db, id)) return true; // its evidence was forgotten: the text is due for a rewrite
  }
  return false;
}

/**
 * A write transaction of a compile run. If a forget since the last check hit what the run read, its pending
 * writes may carry forgotten text (a gist, a profile line), so the run aborts with nothing written. An
 * unrelated forget is let through. After the write, the run's view of its items is refreshed (its own
 * writes are not forgetting).
 */
function guarded<T>(db: Db, run: RunCtx, fn: () => T): T {
  return tx(db, () => {
    const g = forgetGeneration(db);
    if (g !== run.gen) {
      if (runWasHit(db, run)) throw new ForgottenDuringCompile('something this run read was forgotten while compile awaited the model');
      run.gen = g;
    }
    const out = fn();
    for (const [id, seen] of run.items) {
      const cur = getItem(db, id);
      if (cur) run.items.set(id, { gist: cur.gist, condition: cur.condition, queued: seen.queued || isQueued(db, id) });
    }
    return out;
  });
}

export const WATERMARK = 'compiled_through_rowid';

export interface CompileOptions {
  /** Unix seconds; world time for supersede / valid_from. */
  now?: number;
  config?: Partial<RetrieveConfig>;
  /** parameters.md profile_budget_tokens. */
  profileBudgetTokens?: number;
}

type ResolvedCompileOptions = CompileOptions & { config: RetrieveConfig; holdSensitive: boolean };

export interface CompileResult {
  /** True when there was nothing to do (no new records, no queue, profile clean): no rows were written. */
  noop: boolean;
  records: number;
  passed: number;
  candidates: number;
  created: number;
  merged: number;
  supplemented: number;
  superseded: number;
  exceptions: number;
  contested: number;
  /** Sensitive candidates kept as `candidate` until the user consents (06 §6.2). */
  pendingConsent: number;
  /** Staged directives no extracted candidate cited, added deterministically (M2-min-1b). */
  fallbacks: number;
  /** Staged directives the model vetoed with not_a_directive (M-final F9a). */
  vetoed: number;
  /** Candidates that failed validation and were dropped (M-final F5). */
  dropped: number;
  /** Candidates an earlier, aborted run had already applied (M-final F10). */
  alreadyApplied: number;
  /** True when the retry cap stopped this run before any model call. */
  capped: boolean;
  /** Context-evidence links written this run (records whose words an item copied without citing them). */
  contextLinks: number;
  /** Elder/younger kinship terms no cited user record said, replaced by neutral ones (M-fix-11). */
  neutralized: number;
  /** Clauses of user_stated items dropped because they were copied from the assistant's words (M-fix-16). */
  assistantClausesDropped: number;
  /** Candidates made private by an explicit secrecy request (flag or phrase backstop), M-fix-17. */
  confidential: number;
  /** Per candidate with a dropped clause: the matching assistant record ids and all cited record ids (ids only). */
  assistantClauseSources: { assistant: string[]; cited: string[] }[];
  skipped: number;
  rewritten: number;
  profileWritten: boolean;
  watermark: number;
}

interface RecRow {
  rowid: number;
  record_id: string;
  session_id: string;
  role: string;
  source: string;
  trust: string;
  content: string;
  meta: string | null;
  sensitivity: string;
}

export function compiledThrough(db: Db): number {
  return Number(getFlag(db, WATERMARK) ?? 0);
}

/** User messages recorded after the watermark (for the compile_every_turns trigger). */
export function uncompiledUserTurns(db: Db): number {
  return (db.prepare("SELECT count(*) n FROM records WHERE rowid > ? AND source = 'user'").get(compiledThrough(db)) as { n: number }).n;
}

/** Audit row for a failed compile: error class only, never record text. The watermark is not moved. */
export function recordCompileError(db: Db, err: unknown): void {
  const e = err as { name?: unknown; task?: unknown; status?: unknown; reason?: unknown };
  audit(db, 'compiler', 'compile_error', 'compile', undefined, {
    error: typeof e?.name === 'string' ? e.name : 'Error',
    ...(typeof e?.task === 'string' && { task: e.task }),
    ...(typeof e?.status === 'number' && e.status > 0 && { status: e.status }),
    // Fixed vocabulary only (M-pi-2): free text from a provider can quote the request.
    ...(e?.reason !== undefined && { reason: knownReason(e.reason) }),
  });
}

/**
 * Calls the model and parses the reply, writing one compile_call audit row per call (M-pi-2): task, tier,
 * duration, outcome and token counts; numbers and fixed codes only, never content.
 */
async function ask<T>(db: Db, client: ModelClient, req: ModelRequest, parse: (reply: unknown) => T): Promise<T> {
  const t0 = performance.now();
  let outcome = 'ok';
  try {
    return parse(await client.complete(req));
  } catch (err) {
    outcome = callOutcome(err);
    throw err;
  } finally {
    const u = callUsage.get(req);
    try {
      audit(db, 'compiler', 'compile_call', 'compile', undefined, {
        task: req.task,
        tier: req.tier,
        ms: Math.round(performance.now() - t0),
        outcome,
        ...(typeof u?.input === 'number' && { tokens_in: u.input }),
        ...(typeof u?.output === 'number' && { tokens_out: u.output }),
        ...(typeof u?.reasoning === 'number' && { tokens_reasoning: u.reasoning }),
        // Fixed vocabulary only (M-perf-1): what the client asked for, not what the provider used.
        ...(isReasoningLevel(u?.reasoning_level) && { reasoning: u.reasoning_level }),
      });
    } catch {
      // The store was closed under a late call (host shutdown); nothing left to log to.
    }
  }
}

function callOutcome(err: unknown): string {
  const e = err as { name?: unknown; status?: unknown; reason?: unknown };
  if (e?.name === 'SchemaError') return 'schema';
  if (e?.name === 'ModelReplyError') return 'bad_json';
  if (e?.name === 'RecordingWriteError') return 'recording_write';
  if (e?.reason !== undefined) return knownReason(e.reason);
  if (e?.name === 'ModelHttpError' && typeof e.status === 'number' && e.status > 0) return `http_${e.status}`;
  return 'other';
}

// ---- retry caps (M-final F5, M-final-2 N3 / N7) ----

const FAILURES = 'compile_failures';
/** Transport failures (HTTP, network) in a row: then no model calls until the user says something new. */
export const MAX_RANGE_FAILURES = 3;
/** Content failures (a reply that does not validate) on the same range start: then its oldest turn is skipped. */
export const MAX_CONTENT_FAILURES = 3;
/** Runs aborted by an intersecting forget on the same range start: then no model calls until the user says something new. */
export const MAX_FORGET_ABORTS = 5;

interface Failures {
  from: number;
  /** Interaction tick at the last failure: "something new" means the tick moved (monotonic, survives deletes). */
  tick: number;
  transport: number;
  content: number;
  aborts: number;
}

/** A reply problem that will repeat on the same records; anything else is treated as transport. */
const CONTENT_ERRORS = new Set(['SchemaError', 'ModelReplyError']);

function failures(db: Db, from: number): Failures | null {
  const v = getFlag(db, FAILURES);
  const f = v ? (JSON.parse(v) as Failures) : null;
  return f && f.from === from ? f : null;
}

export async function compile(db: Db, client: ModelClient, opts: CompileOptions = {}): Promise<CompileResult> {
  const config = resolveConfig(opts.config);
  // Strict privacy keeps explicitly marked records on local compilers (06 §6.2).
  const holdSensitive = config.privacy_mode === 'strict' && config.model_location === 'cloud';
  // Pending forgets first, and outside the caps: a tombstone must not wait on an unrelated stuck range (M-fix-8).
  const rewritten = await drainRewriteQueue(db, client, holdSensitive);
  const res = await compileRange(db, client, { ...opts, config, holdSensitive });
  res.rewritten = rewritten;
  res.noop = res.noop && rewritten === 0;
  return res;
}

async function compileRange(db: Db, client: ModelClient, opts: ResolvedCompileOptions): Promise<CompileResult> {
  const from = compiledThrough(db);
  const tick = currentTick(db);
  const f = failures(db, from);
  const quiet = f !== null && f.tick === tick;
  if (quiet && (f.transport >= MAX_RANGE_FAILURES || f.aborts >= MAX_FORGET_ABORTS)) return { ...emptyResult(from), noop: true, capped: true };
  try {
    const res = await compileOnce(db, client, opts);
    db.prepare('DELETE FROM flags WHERE name = ?').run(FAILURES);
    return res;
  } catch (err) {
    const name = (err as { name?: string })?.name ?? 'Error';
    const next: Failures = f ?? { from, tick, transport: 0, content: 0, aborts: 0 };
    next.tick = tick;
    if (err instanceof ForgottenDuringCompile) {
      // A pause marker, not a failed call: its own action so compile_error rows count failed calls (M-pi-2).
      if (++next.aborts === MAX_FORGET_ABORTS) audit(db, 'compiler', 'compile_paused', 'compile', undefined, { error: 'AbortCapReached', from_rowid: from });
    } else if (CONTENT_ERRORS.has(name)) {
      if (++next.content >= MAX_CONTENT_FAILURES) {
        skipOldestTurn(db, from);
        db.prepare('DELETE FROM flags WHERE name = ?').run(FAILURES);
        throw err;
      }
    } else {
      // An outage must not drop memory: transport errors only pause.
      next.transport = quiet ? next.transport + 1 : 1;
      if (next.transport === MAX_RANGE_FAILURES) audit(db, 'compiler', 'compile_paused', 'compile', undefined, { error: 'RetryCapReached', from_rowid: from });
    }
    setFlag(db, FAILURES, JSON.stringify(next));
    throw err;
  }
}

/**
 * The range keeps getting replies that do not validate (a refusal, a malformed answer). Give up on its oldest
 * turn: the first user record and everything up to the next user record. The records stay in the raw log;
 * they are only not compiled. Audit: record ids only (M-final-2 N7).
 */
function skipOldestTurn(db: Db, from: number): void {
  const rows = db.prepare('SELECT rowid, record_id, source FROM records WHERE rowid > ? ORDER BY rowid').all(from) as { rowid: number; record_id: string; source: string }[];
  const firstUser = rows.findIndex((r) => r.source === 'user');
  const nextUser = rows.findIndex((r, i) => i > firstUser && r.source === 'user');
  const skip = rows.slice(0, nextUser === -1 ? rows.length : nextUser);
  if (!skip.length) return;
  tx(db, () => {
    setFlag(db, WATERMARK, String(skip[skip.length - 1]!.rowid));
    audit(db, 'compiler', 'compile_skip_records', 'records', undefined, { record_ids: skip.map((r) => r.record_id), reason: 'content_failures' });
  });
}

function emptyResult(watermark: number): CompileResult {
  return {
    noop: false, capped: false, records: 0, passed: 0, candidates: 0, created: 0, merged: 0, supplemented: 0, superseded: 0,
    exceptions: 0, contested: 0, pendingConsent: 0, fallbacks: 0, vetoed: 0, dropped: 0, alreadyApplied: 0, contextLinks: 0, neutralized: 0, assistantClausesDropped: 0, assistantClauseSources: [], confidential: 0, skipped: 0, rewritten: 0,
    profileWritten: false, watermark,
  };
}

async function compileOnce(db: Db, client: ModelClient, opts: ResolvedCompileOptions): Promise<CompileResult> {
  const now = opts.now ?? nowTs();
  const { config, holdSensitive } = opts;
  const res = emptyResult(compiledThrough(db));

  const run: RunCtx = { gen: forgetGeneration(db), holdSensitive, shown: new Map(), records: new Set(), items: new Map() };

  const from = compiledThrough(db);
  const rows = db
    .prepare('SELECT rowid, record_id, session_id, role, source, trust, content, meta, sensitivity FROM records WHERE rowid > ? ORDER BY rowid')
    .all(from) as unknown as RecRow[];
  res.records = rows.length;
  for (const r of rows) run.records.add(r.record_id);

  if (rows.length) {
    const lines = filterRecords(db, rows, holdSensitive);
    run.shown = lines.shown;
    res.passed = lines.passedUser;
    const to = rows[rows.length - 1]!.rowid;
    // Eligible staged directives up to this range, including earlier ones a store rule refused.
    const pending = db
      .prepare(
        `SELECT s.directive, s.record_id, r.rowid FROM staging s JOIN records r ON r.record_id = s.record_id
         WHERE r.rowid <= ? AND s.compiled = 0 AND (? = 0 OR r.sensitivity != 'sensitive') ORDER BY r.rowid`,
      )
      .all(to, Number(holdSensitive)) as { directive: string; record_id: string; rowid: number }[];
    for (const d of pending) run.records.add(d.record_id);
    let candidates: Candidate[] = [];
    let dropped: { index: number; error: string }[] = [];
    const vetoed = new Set<string>();
    if (lines.passedUser > 0) {
      const directives = pending.filter((d) => d.rowid > from);
      const req = buildRequest('extract', {
        directives: directives.length ? directives.map((d) => `- [${lines.aliasOf.get(d.record_id) ?? 'earlier'}] ${d.directive}`).join('\n') : '(none)',
        records: lines.text,
      });
      const reply = await ask(db, client, req, (r) => parseExtractReply(r, new Set(lines.alias.keys())));
      candidates = reply.candidates.map((c) => ({
        ...c,
        evidence: c.evidence.map((a) => lines.alias.get(a)!),
        claim_tool: c.claim_tool ? lines.alias.get(c.claim_tool)! : null,
      }));
      dropped = reply.dropped;
      // A veto only counts for a line that really is a staged directive of this range.
      const stagedHere = new Set(directives.map((d) => d.record_id));
      for (const a of reply.notADirective) {
        const id = lines.alias.get(a)!;
        if (stagedHere.has(id)) vetoed.add(id);
      }
    }
    res.dropped = dropped.length;
    res.vetoed = vetoed.size;
    // An explicit directive must never depend on the model's recall (M2-min-1b): any staged directive no
    // candidate cites gets a deterministic candidate from its stored (redacted) text.
    const cited = new Set(candidates.flatMap((c) => c.evidence));
    for (const d of pending) {
      if (cited.has(d.record_id) || vetoed.has(d.record_id)) continue;
      candidates.push(fallbackDirective(d.directive, d.record_id));
      res.fallbacks++;
    }
    res.candidates = candidates.length;
    for (const c of candidates) await applyCandidate(db, client, c, now, config, res, run);
    guarded(db, run, () => {
      for (const d of dropped) audit(db, 'compiler', 'compile_skip', 'candidate', undefined, { error: d.error, index: d.index });
      // A vetoed directive is done without an item; the audit row names only the staging row.
      for (const id of vetoed) {
        const st = db.prepare('SELECT staging_id FROM staging WHERE record_id = ? AND compiled = 0').all(id) as { staging_id: string }[];
        for (const { staging_id } of st) {
          db.prepare('UPDATE staging SET compiled = 1 WHERE staging_id = ?').run(staging_id);
          audit(db, 'compiler', 'directive_veto', staging_id);
        }
      }
      // Compiled only once covered: some item now cites the directive's record. A directive a store rule
      // refused stays uncompiled and is tried again with the next range.
      db.prepare(
        `UPDATE staging SET compiled = 1 WHERE compiled = 0
           AND record_id IN (SELECT record_id FROM records WHERE rowid <= ? AND (? = 0 OR sensitivity != 'sensitive'))
           AND record_id IN (SELECT record_id FROM item_evidence)`,
      ).run(to, Number(holdSensitive));
      db.prepare(
        `UPDATE sessions SET compiled = 1 WHERE compiled = 0 AND end_ts IS NOT NULL
           AND NOT EXISTS (SELECT 1 FROM records r WHERE r.session_id = sessions.session_id AND r.rowid > ?)`,
      ).run(to);
      // Never above the highest rowid that still exists (forget clamps too; this covers any later delete).
      const max = (db.prepare('SELECT coalesce(max(rowid), 0) m FROM records').get() as { m: number }).m;
      setFlag(db, WATERMARK, String(Math.min(to, max)));
      const { noop: _n, watermark: _w, profileWritten: _p, capped: _c, ...counts } = res;
      audit(db, 'compiler', 'compile', 'records', undefined, { from_rowid: from, to_rowid: to, ...counts });
    });
    res.watermark = to;
  }

  if (getFlag(db, PROFILE_DIRTY) === '1') {
    res.profileWritten = await rewriteProfile(db, client, opts.profileBudgetTokens ?? 2000, run);
  }

  res.noop = res.records === 0 && res.rewritten === 0 && !res.profileWritten;
  if (!res.noop) truncateWal(db);
  return res;
}

// ---- step 1: rule filter (no model) ----

const CHITCHAT =
  /^(?:hi|hello|hey|thanks?|thank you|ok(?:ay)?|got it|cool|lol|好的?|好吧|嗯+|哦+|哈+|谢谢(?:你)?|早(?:安|上好)?|晚安|在吗|拜拜|再见)[\s!！。.~～?？,，]*$/i;

/** Records are shown to the model as r1, r2, … (per request): short, and the request does not depend on random ids. */
function filterRecords(db: Db, rows: RecRow[], holdSensitive = false): { text: string; alias: Map<string, string>; aliasOf: Map<string, string>; shown: Map<string, string>; passedUser: number } {
  const staged = new Set(
    (db.prepare('SELECT record_id FROM staging').all() as { record_id: string }[]).map((r) => r.record_id),
  );
  const seen = new Set<string>();
  const out: string[] = [];
  const alias = new Map<string, string>();
  const aliasOf = new Map<string, string>();
  const name = (id: string) => {
    const a = `r${alias.size + 1}`;
    alias.set(a, id);
    aliasOf.set(id, a);
    return a;
  };
  let passedUser = 0;
  const shown = new Map<string, string>();
  for (const r of rows) {
    if (r.source === 'host') continue; // host text is not the user's
    if (holdSensitive && r.sensitivity === 'sensitive') continue; // stays in the raw log, never sent to the cloud
    const flat = r.content.replace(/\s+/g, ' ').trim();
    if (r.role === 'tool') {
      // Tool output stays in the raw log; extraction only sees that a tool ran and whether it worked,
      // so the assistant's claims about its own actions can be checked (05 §5.4 step 4).
      const meta = JSON.parse(r.meta ?? '{}') as { is_error?: boolean; input?: unknown };
      // Name and a short, redacted input summary, so the model can name the tool behind a claim (M-final F6).
      const input = meta.input == null ? '' : ` input: ${clip(redact(JSON.stringify(meta.input)).text, 80)}`;
      out.push(`[${name(r.record_id)}] tool/${r.source.slice(5)}: (${meta.is_error ? 'error' : 'ok'})${input}`);
      shown.set(r.record_id, input);
      continue;
    }
    if (r.role === 'external' || r.role === 'subagent') {
      // Text from outside (web pages, mail, RSS, sub-agents) can carry instructions ("记住：…"). Extraction
      // only sees that it arrived; what is worth keeping from it goes through intake (06 §6.3, M-final F4).
      out.push(`[${name(r.record_id)}] ${r.role}/${r.source}: (content hidden)`);
      continue;
    }
    if (!flat) continue;
    if (r.source === 'user' && !staged.has(r.record_id) && CHITCHAT.test(flat)) continue;
    const key = `${r.source}|${flat}`;
    if (seen.has(key)) continue; // exact repeat inside the range
    seen.add(key);
    const text = r.role === 'assistant' && [...flat].length > 300 ? `${[...flat].slice(0, 300).join('')}…` : flat;
    out.push(`[${name(r.record_id)}] ${r.role}/${r.source}: ${text}`);
    shown.set(r.record_id, text);
    if (r.source === 'user') passedUser++;
  }
  return { text: out.join('\n'), alias, aliasOf, shown, passedUser };
}

function clip(text: string, max: number): string {
  const ch = [...text.replace(/\s+/g, ' ')];
  return ch.length > max ? `${ch.slice(0, max - 1).join('')}…` : ch.join('');
}

// ---- fallback for staged directives (M2-min-1b) ----

const PROHIBITION_RULES = new Set(['dont', 'stop', 'biezai', 'buyao']);

/** Directive vs boundary, by the same rule that staged it: a prohibition is a boundary. */
export function directiveKind(text: string): 'directive' | 'boundary' {
  const d = detectDirective(text);
  if (!d) return 'directive';
  if (PROHIBITION_RULES.has(d.rule)) return 'boundary';
  if (d.rule === 'yihou' && /以后(?:你)?(?:请|都|每次|记得|先)?(?:别|不要|不用)/.test(text)) return 'boundary';
  if (d.rule === 'from-now-on' && /\b(?:never|don't|do not)\b/i.test(text)) return 'boundary';
  return 'directive';
}

/** Cuts to `max` chars at the last clause boundary inside the limit; hard cut with an ellipsis if there is none. */
export function clipAtClause(text: string, max = GIST_MAX_CHARS): string {
  const chars = [...text];
  if (chars.length <= max) return text;
  const head = chars.slice(0, max);
  for (let i = head.length - 1; i >= Math.floor(max / 3); i--) {
    if (/[，。；！？、,.;!?：:]/.test(head[i]!)) return head.slice(0, i).join('').trim();
  }
  return `${chars.slice(0, max - 1).join('')}…`;
}

function fallbackDirective(text: string, recordId: string): Candidate {
  const gist = clipAtClause(text);
  return {
    partition: 'user',
    kind: directiveKind(text),
    gist,
    detail: gist === text ? null : text,
    condition: null,
    importance: 3,
    evidence: [recordId],
    source: 'user_stated',
    negative: false,
    assistant_action_claim: false,
    category: null,
    aliases: [],
    confidential: false,
    claim_tool: null,
  };
}

// ---- steps 3-4: merge and initial status ----

function evidenceRows(db: Db, ids: string[]): RecRow[] {
  return ids
    .map((id) => db.prepare('SELECT rowid, record_id, session_id, role, source, trust, content, meta FROM records WHERE record_id = ?').get(id) as RecRow | undefined)
    .filter((r): r is RecRow => !!r);
}

/**
 * Cheap check that a user record actually says what a candidate says: shared CJK character bigrams and
 * latin words (2+ chars) between the record and the candidate's gist + detail + condition. The third-person
 * subject ("用户", "user") does not count. Threshold: SHARED_MIN keys, or every key when the candidate has
 * fewer. Cross-language candidates (English line, Chinese gist) fail it and stay tentative; the extract
 * prompt asks the model to keep the user's language.
 */
export const SHARED_MIN = 2;
const SUBJECT = new Set(['用户', 'user', 'the', 'and']);

export function contentKeys(text: string): Set<string> {
  const keys = new Set<string>();
  const t = text.toLowerCase();
  for (const run of t.match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]+/gu) ?? []) {
    const ch = [...run];
    if (ch.length === 1) keys.add(ch[0]!);
    for (let i = 0; i + 1 < ch.length; i++) keys.add(ch[i]! + ch[i + 1]!);
  }
  for (const w of t.match(/[a-z0-9]{2,}/g) ?? []) keys.add(w);
  for (const k of SUBJECT) keys.delete(k);
  return keys;
}

export function sharesContent(recordText: string, c: Pick<Candidate, 'gist' | 'detail' | 'condition'>): boolean {
  const want = contentKeys([c.gist, c.detail, c.condition].filter(Boolean).join(' '));
  const have = contentKeys(recordText);
  let shared = 0;
  for (const k of want) if (have.has(k)) shared++;
  return shared >= Math.min(SHARED_MIN, want.size);
}

function successfulTool(r: RecRow): boolean {
  return r.source.startsWith('tool:') && !(JSON.parse(r.meta ?? '{}') as { is_error?: boolean }).is_error;
}

async function applyCandidate(db: Db, client: ModelClient, c: Candidate, now: number, config: RetrieveConfig, res: CompileResult, run: RunCtx): Promise<void> {
  const ev = evidenceRows(db, c.evidence);
  if (!ev.length) {
    res.skipped++;
    return;
  }
  // Faithfulness (M-fix-11): a sibling's seniority the user never stated is neutralized; the fact is kept.
  const userTexts = ev.filter((r) => r.source === 'user').map((r) => r.content);
  for (const k of ['gist', 'detail', 'condition'] as const) {
    const v = c[k];
    if (!v) continue;
    const n = neutralizeKinship(v, userTexts);
    if (n.count) {
      (c as { [K in typeof k]: string | null })[k] = n.text;
      res.neutralized += n.count;
    }
  }
  // The assistant's advice is not the user's memory (M-fix-16): a clause copied from an assistant record (cited
  // or shown in this run) is dropped from a user_stated gist / detail; if the whole gist is the assistant's,
  // the candidate becomes the assistant's inference below.
  let adviceOnly = false;
  if (c.partition === 'user' && c.source === 'user_stated') {
    const shownIds = [...run.shown.keys()].filter((id) => !ev.some((r) => r.record_id === id));
    const assistants = [...ev, ...evidenceRows(db, shownIds)].filter((r) => r.role === 'assistant').map((r) => ({ id: r.record_id, text: r.content }));
    const hit = new Set<string>();
    for (const k of ['gist', 'detail'] as const) {
      const v = c[k];
      if (!v) continue;
      const d = dropAssistantClauses(v, userTexts, assistants);
      if (d.allDropped) {
        if (k === 'gist') adviceOnly = true;
        else {
          c.detail = null;
          res.assistantClausesDropped++;
          for (const a of assistants) hit.add(a.id);
        }
        continue;
      }
      if (!d.dropped.length) continue;
      (c as { [K in typeof k]: string | null })[k] = d.text;
      res.assistantClausesDropped += d.dropped.length;
      for (const id of d.dropped) hit.add(id);
    }
    if (hit.size) res.assistantClauseSources.push({ assistant: [...hit], cited: ev.map((r) => r.record_id) });
  }
  // "user_stated" only when the model's own first cited record is the user's (no reordering: the store rule
  // must see the real origin, M-final F4) and some cited user record says what the gist says. Otherwise the
  // candidate is kept as the assistant's inference, which starts tentative.
  const sourceType: SourceType =
    !adviceOnly && c.source === 'user_stated' && ev[0]!.source === 'user' && ev.some((r) => r.source === 'user' && sharesContent(r.content, c)) ? 'user_stated' : 'assistant_inferred';
  const toolBacked = c.assistant_action_claim && claimBacked(db, ev, c.claim_tool);
  // The assistant's identity is the user's to set (05 §5.12): compile proposes it, never confirms it.
  const identity = c.partition === 'self' || c.kind === 'persona';

  // Step 4: initial status.
  let status: Status;
  // 06 §6.2: the preset (or a per-category override) decides where a sensitive memory shows up. Only "ask"
  // (strict) holds it back as a candidate; nothing else waits on consent because of sensitivity.
  const level = privacyLevel(config, c.category);
  let visibility: Visibility = level === 'ask' ? 'private' : level;
  // The user's explicit request to keep it between them (the extract flag, or a secrecy phrase in a cited user
  // record) makes it at least private under every preset (06 §6.2, M-fix-17). It only ever raises.
  if (visibility === 'open' && (c.confidential || secrecyRequested(userTexts))) {
    visibility = 'private';
    res.confidential++;
  }
  if (level === 'ask') status = 'candidate';
  else if (c.assistant_action_claim) status = 'tentative'; // confirmed below only with a successful tool record
  else if (c.negative) status = 'tentative'; // needs two independent pieces of evidence
  else status = sourceType === 'user_stated' ? 'confirmed' : 'tentative';
  if (identity && status === 'confirmed') status = 'tentative';

  const input: CreateItemInput = {
    partition: c.partition,
    kind: c.kind,
    gist: c.gist,
    ...(c.detail && { detail: c.detail }),
    ...(c.condition && { condition: c.condition }),
    importance: identity ? (Math.min(c.importance, 3) as 1 | 2 | 3) : c.importance,
    source_type: sourceType,
    status,
    ...(visibility !== 'open' && { visibility }),
    ...(c.aliases.length && { aliases: c.aliases }),
    evidence: ev.map((r) => r.record_id),
    ...(c.category && { category: c.category }),
  };

  // Retry after an aborted run (M-final F10): this candidate may already be in the store.
  if (alreadyApplied(db, input.kind, [c.gist], input.evidence![0]!)) {
    res.alreadyApplied++;
    return;
  }

  const pickSimilar = () => {
    const hasMarkedEvidence = run.holdSensitive ? markedEvidenceCheck(db) : undefined;
    // Similar existing items via M1-2 recall, with a generous budget for the lookup.
    const picked = allEntries(
      recall(db, { query: lookupQuery(c.gist), trigger: 'other', now, config: { ...config, retrieval_budget_tokens: 100_000 } }),
    )
      // Ties come back in no fixed order; the request must not depend on that (replay, prompt caching).
      .sort((a, b) => b.score - a.score || (a.item.gist < b.item.gist ? -1 : a.item.gist > b.item.gist ? 1 : 0))
      .map((e) => e.item)
      .filter((item) => !hasMarkedEvidence?.(item))
      .slice(0, 5);
    readItems(db, run, picked);
    return picked;
  };
  // Read item text and its evidence together, including when forget runs in another process.
  const similar = run.holdSensitive ? tx(db, pickSimilar) : pickSimilar();
  let decision: MergeDecision = { relation: 'unrelated', target: null, gist: null, detail: null, condition: null };
  // A non-open candidate is never folded into an open item (that would expose it or hide the item).
  if (similar.length && visibility === 'open') {
    const req = buildRequest('merge', {
      candidate: `[${c.kind}] ${c.gist}${c.condition ? ` | if: ${c.condition}` : ''}`,
      existing: similar.map((i, n) => `[m${n + 1}] [${i.kind}, ${i.status}] ${i.gist}${i.condition ? ` | if: ${i.condition}` : ''}`).join('\n'),
    });
    const d = await ask(db, client, req, (r) => parseMerge(r, new Set(similar.map((_, n) => `m${n + 1}`))));
    decision = { ...d, target: d.target ? similar[Number(d.target.slice(1)) - 1]!.item_id : null };
  }

  try {
    guarded(db, run, () => {
      // Every cited record and the merge target must still exist at write time.
      if (evidenceRows(db, input.evidence ?? []).length !== (input.evidence ?? []).length) throw new ForgottenDuringCompile('cited record gone');
      if (decision.target && !getItem(db, decision.target)) throw new ForgottenDuringCompile('merge target gone');
      const written = applyDecision(db, decision, input, c, toolBacked, now, res);
      if (written) res.contextLinks += linkContext(db, run, written);
    });
  } catch (err) {
    if (err instanceof AlreadyApplied) {
      res.alreadyApplied++;
      return;
    }
    if (err instanceof ForgottenDuringCompile) throw err;
    res.skipped++;
    audit(db, 'compiler', 'compile_skip', decision.target ?? 'candidate', undefined, { relation: decision.relation, error: (err as Error).name });
  }
}

function evidenceLinked(db: Db, itemId: string, recordId: string): boolean {
  return !!db.prepare('SELECT 1 FROM item_evidence WHERE item_id = ? AND record_id = ?').get(itemId, recordId);
}

class AlreadyApplied extends Error {
  override name = 'AlreadyApplied';
}

/**
 * The merge lookup's query (M-perf-2): the candidate's gist without the subject marker. Every gist names its
 * subject (用户…, "The user …"), so on its own the marker matched every item and caused a merge call each time.
 * Removed as a substring (用户) and as whole words (user, users, user's), which also drops the bigrams across its
 * edges (户每, 户的). Recall for injection and the items' index text keep it.
 */
export function lookupQuery(gist: string): string {
  return gist.replace(/用户/g, ' ').replace(/\buser(?:s|['’]s)?\b/gi, ' ');
}

/** A merge may not touch the assistant's identity or a locked item (05 §5.12, M-final F7). */
class ProtectedTarget extends Error {
  override name = 'ProtectedTarget';
}

/**
 * A retry of an aborted run (F10, M-final-2 N10): a live item of this kind already cites the record and says
 * the same thing. "Same" is an exact gist or a reworded one: at least SAME_GIST_RATIO of the smaller gist's
 * content keys shared. The kind + origin record alone is not enough: one user line often yields two facts of
 * the same kind ("我叫阿澄，在马德里做UI设计").
 */
export const SAME_GIST_RATIO = 0.6;

export function sameGist(a: string, b: string): boolean {
  if (a === b) return true;
  const ka = contentKeys(a);
  const kb = contentKeys(b);
  if (!ka.size || !kb.size) return false;
  let shared = 0;
  for (const k of ka) if (kb.has(k)) shared++;
  return shared / Math.min(ka.size, kb.size) >= SAME_GIST_RATIO;
}

function alreadyApplied(db: Db, kind: string, gists: (string | null)[], recordId: string): boolean {
  const g = gists.filter((x): x is string => !!x);
  if (!g.length) return false;
  const live = db
    .prepare(
      `SELECT i.gist FROM items i JOIN item_evidence e ON e.item_id = i.item_id
       WHERE e.record_id = ? AND i.kind = ? AND i.status NOT IN ('superseded', 'archived')`,
    )
    .all(recordId, kind) as { gist: string }[];
  return live.some((i) => g.some((x) => sameGist(i.gist, x)));
}

/**
 * An action claim is backed only by the tool record the model names (claim_tool): a successful tool call in
 * the same turn as the claim, i.e. same logical session and no user message between the two (either order:
 * tool records are logged before the assistant's final text). M-final F6.
 */
function claimBacked(db: Db, ev: RecRow[], claimTool: string | null): boolean {
  if (!claimTool) return false;
  const tool = evidenceRows(db, [claimTool])[0];
  const claim = ev.find((r) => r.role === 'assistant') ?? ev[0];
  if (!tool || !claim || !successfulTool(tool) || tool.session_id !== claim.session_id) return false;
  const [lo, hi] = tool.rowid < claim.rowid ? [tool.rowid, claim.rowid] : [claim.rowid, tool.rowid];
  const between = db.prepare("SELECT count(*) n FROM records WHERE session_id = ? AND source = 'user' AND rowid > ? AND rowid < ?").get(claim.session_id, lo, hi) as { n: number };
  return between.n === 0;
}

/** Applies one merge decision; returns the item whose text was written (for context lineage), if any. */
function applyDecision(db: Db, d: MergeDecision, input: CreateItemInput, c: Candidate, toolBacked: boolean, now: number, res: CompileResult): string | null {
  // 05 §5.4 step 5 (M-fix-11): rewrite the profile when a touched item is in the latest snapshot or eligible
  // for it, whatever its importance (the profile also holds importance < 3 items).
  const markDirty = (...ids: string[]) => {
    const snap = latestSnapshot(db);
    if (!snap || ids.some((id) => snap.item_ids.includes(id) || profileEligible(db, id))) setFlag(db, PROFILE_DIRTY, '1');
  };
  const create = (extra: Partial<CreateItemInput> = {}): ItemRow => {
    const it = createItem(db, { ...input, ...extra }, 'compiler');
    if (c.assistant_action_claim && toolBacked && it.status === 'tentative') setStatus(db, it.item_id, 'confirmed', 'compiler');
    if (it.status === 'candidate') res.pendingConsent++;
    markDirty(it.item_id, ...(it.parent_id ? [it.parent_id] : []));
    return it;
  };
  const target = d.target ? getItem(db, d.target) : undefined;
  if (target && d.relation !== 'unrelated' && (target.locked || target.partition === 'self' || target.kind === 'persona')) {
    throw new ProtectedTarget(d.relation);
  }
  // Idempotent retry (F10): a create whose result already exists is a no-op; evidence links are INSERT OR IGNORE.
  const origin = input.evidence![0]!;
  const createGists = d.relation === 'unrelated' ? [input.gist] : [input.gist, d.gist];
  if (['unrelated', 'time_update', 'exception'].includes(d.relation) && alreadyApplied(db, input.kind, createGists, origin)) {
    throw new AlreadyApplied();
  }
  switch (d.relation) {
    case 'unrelated': {
      const it = create();
      res.created++;
      return it.item_id;
    }
    case 'duplicate': {
      for (const id of input.evidence ?? []) addEvidence(db, target!.item_id, id, 'supports', 'compiler');
      const t = getItem(db, target!.item_id)!;
      // A repeat can lift tentative → confirmed: user words, or a negative judgment seen twice (step 4).
      const promote =
        t.status === 'tentative' &&
        ((input.source_type === 'user_stated' && !c.negative && !c.assistant_action_claim) || (c.negative && t.evidence_count >= 2));
      if (promote) setStatus(db, t.item_id, 'confirmed', 'compiler');
      markDirty(t.item_id);
      res.merged++;
      return null;
    }
    case 'supplement': {
      const item = target!;
      const evidence = input.evidence ?? [];
      const gist = d.gist!;
      const detail = d.detail;
      // Aliases of both sides, capped (M-fix-14).
      const aliases = [...new Set([...aliasesOf(item), ...(input.aliases ?? [])])];
      // A record can support multiple candidates. Compare the fields as updateItem would store them.
      if (
        item.gist === redact(gist).text &&
        (!detail || item.detail === redact(detail).text) &&
        item.aliases === cleanAliases(aliases) &&
        evidence.every((id) => evidenceLinked(db, item.item_id, id))
      ) {
        throw new AlreadyApplied();
      }
      for (const id of evidence) addEvidence(db, item.item_id, id, 'supports', 'compiler');
      const t = getItem(db, item.item_id)!;
      if (!t.locked) updateItem(db, t.item_id, t.version, { gist, ...(detail && { detail }), aliases }, 'compiler');
      markDirty(t.item_id);
      res.supplemented++;
      return t.item_id;
    }
    case 'time_update': {
      const it = supersede(db, target!.item_id, { ...input, gist: d.gist!, ...(d.detail && { detail: d.detail }) }, 'compiler', now);
      markDirty(it.item_id, target!.item_id);
      res.superseded++;
      return it.item_id;
    }
    case 'exception': {
      const it = create({ parent_id: target!.item_id, condition: d.condition!, ...(d.gist && { gist: d.gist }), partition: target!.partition });
      res.exceptions++;
      return it.item_id;
    }
    case 'unsure': {
      for (const id of input.evidence ?? []) addEvidence(db, target!.item_id, id, 'contradicts', 'compiler');
      if (canTransition(target!.status, 'contested')) setStatus(db, target!.item_id, 'contested', 'compiler');
      markDirty(target!.item_id);
      res.contested++;
      return null;
    }
  }
}

// ---- context lineage (04 §4.6, M-final-3 H1) ----

// What does not count as copying (M-fix-9): high-frequency function characters / words, and generic phrases
// that turned up as spurious links in the M-fix-8 probe. Everything else errs towards linking: a missed copy
// is a leak, a spurious link only costs a tombstone and a rewrite call.
const FUNCTION_CHARS = new Set([...'的了是在我你他她它这那有也就都和与及吗呢吧么啊着过个们']);
const FUNCTION_WORDS = new Set(['the', 'and', 'you', 'was', 'are', 'for', 'not', 'but', 'have', 'with', 'that', 'this', 'from', 'user', 'is', 'it', 'to', 'a', 'i']);
const GENERIC_PHRASES = ['觉得这个', '一起去', '知道了', 'is fine', 'really like'];
const MASK = '\u0000';

function maskGeneric(text: string): string {
  let t = text.toLowerCase();
  for (const p of GENERIC_PHRASES) t = t.split(p).join(MASK);
  return t;
}

const isCjkContent = (ch: string) => /[^\x00-\x7f]/.test(ch) && !FUNCTION_CHARS.has(ch) && !/[\p{P}\p{S}\s\u0000]/u.test(ch);
const words = (t: string) => t.match(/[a-z0-9]+/g) ?? [];

/**
 * Did an item's text copy words from a record the model was shown? (context lineage, 04 §4.6; M-fix-9)
 * - CJK / mixed: a shared 4-character window (whitespace removed) with at least one character outside the
 *   function set and punctuation;
 * - ASCII, on words: a shared run of consecutive words of ≥ 8 letters holding a non-function word; a shared
 *   token of ≥ 4 characters with a digit (plates, ids); or a shared capitalised / mixed-case token of ≥ 5
 *   letters (names: Tomasz, OnePlus), compared case-sensitively on the original text;
 * - keywords: `sharesContent` on the masked texts, ignoring keys made only of function characters / words.
 * Generic phrases are masked first in both texts. Paraphrase without any of these is not caught (documented).
 */
export function copiedFrom(source: string, c: Pick<Candidate, 'gist' | 'detail' | 'condition'>): boolean {
  const raw = [c.gist, c.detail, c.condition].filter(Boolean).join(' ');
  const src = maskGeneric(source);
  const txt = maskGeneric(raw);

  // CJK / mixed windows
  const s0 = src.replace(/\s+/g, '');
  const t0 = [...txt.replace(/\s+/g, '')];
  for (let i = 0; i + 4 <= t0.length; i++) {
    const w = t0.slice(i, i + 4);
    if (w.some((ch) => /[^\x00-\x7f]/.test(ch)) && w.some(isCjkContent) && !w.includes(MASK) && s0.includes(w.join(''))) return true;
  }

  // ASCII words
  const sw = words(src);
  const tw = words(txt);
  const sSeq = ` ${sw.join(' ')} `;
  for (let i = 0; i < tw.length; i++) {
    for (let j = i + 1; j <= tw.length; j++) {
      const run = tw.slice(i, j);
      if (run.join('').length < 8) continue;
      if (!run.some((w) => !FUNCTION_WORDS.has(w))) continue;
      if (sSeq.includes(` ${run.join(' ')} `)) return true;
      break; // longer runs from i cannot match if this one does not
    }
  }
  const sSet = new Set(sw);
  if (tw.some((w) => w.length >= 4 && /\d/.test(w) && sSet.has(w))) return true;
  const caps = (t: string) => new Set(t.match(/[A-Za-z]*[A-Z][A-Za-z]*/g)?.filter((w) => w.length >= 5 && /[A-Z]/.test(w) && !FUNCTION_WORDS.has(w.toLowerCase())) ?? []);
  const srcCaps = caps(source);
  for (const w of caps(raw)) if (srcCaps.has(w)) return true;

  // keywords, without function-only keys
  const content = (k: string) => [...k].some((ch) => /[a-z0-9]/.test(ch) || isCjkContent(ch)) && !FUNCTION_WORDS.has(k);
  const want = [...contentKeys(txt)].filter((k) => content(k) && !k.includes(MASK));
  if (!want.length) return false;
  const have = contentKeys(src);
  let shared = 0;
  for (const k of want) if (have.has(k)) shared++;
  return shared >= Math.min(SHARED_MIN, want.length);
}

/** Links every shown, uncited record whose words the item's text copied, as `context` evidence. */
function linkContext(db: Db, run: RunCtx, itemId: string): number {
  const it = getItem(db, itemId);
  if (!it) return 0;
  const linked = new Set(evidenceOf(db, itemId).map((e) => e.record_id));
  let n = 0;
  for (const [rid, shown] of run.shown) {
    if (linked.has(rid) || !shown) continue;
    if (copiedFrom(shown, it)) {
      addEvidence(db, itemId, rid, 'context', 'compiler');
      n++;
    }
  }
  return n;
}

// ---- step 5: profile rewrite ----

async function rewriteProfile(db: Db, client: ModelClient, budget: number, run: RunCtx): Promise<boolean> {
  const pickProfile = () => {
    const picked = profilePicks(db);
    if (!picked.length) db.prepare('DELETE FROM flags WHERE name = ?').run(PROFILE_DIRTY);
    // Keep the rebuild pending so frozenProfile uses its deterministic render.
    if (run.holdSensitive && picked.some(markedEvidenceCheck(db))) return [];
    readItems(db, run, picked);
    return picked;
  };
  const picked = run.holdSensitive ? tx(db, pickProfile) : pickProfile();
  if (!picked.length) return false;
  const req = buildRequest('profile', {
    budget: String(budget),
    items: picked.map((i) => `[${i.kind}, ${i.importance}] ${i.gist}${i.condition ? ` | if: ${i.condition}` : ''}`).join('\n'),
  });
  const text = await ask(db, client, req, parseProfile);
  const tokens = estimateTokens(text);
  if (tokens > budget) throw Object.assign(new Error('profile over budget'), { name: 'SchemaError', task: 'profile' });
  guarded(db, run, () => {
    // Every picked item must still exist with the text the model saw; otherwise the text may describe something forgotten.
    for (const i of picked) {
      const cur = getItem(db, i.item_id);
      if (!cur || cur.gist !== i.gist || cur.condition !== i.condition) throw new ForgottenDuringCompile('profile item changed');
    }
    saveSnapshot(db, text, picked.map((i) => i.item_id), tokens);
    db.prepare('DELETE FROM flags WHERE name = ?').run(PROFILE_DIRTY);
  });
  return true;
}

// ---- forget rewrite queue (04 §4.14, audit N12) ----

/**
 * Rewrites items tombstoned by forgetting, from their remaining origin/supports evidence only. A failure is
 * audited and stops draining for this call; it never blocks the rest of compile, and never counts toward
 * the range caps.
 */
async function drainRewriteQueue(db: Db, client: ModelClient, holdSensitive: boolean): Promise<number> {
  try {
    return await drainOnce(db, client, holdSensitive);
  } catch (err) {
    if (!(err instanceof ForgottenDuringCompile)) recordCompileError(db, Object.assign({ name: (err as Error)?.name ?? 'Error' }, { task: 'rewrite' }));
    return 0;
  }
}

async function drainOnce(db: Db, client: ModelClient, holdSensitive: boolean): Promise<number> {
  const run: RunCtx = { gen: forgetGeneration(db), holdSensitive, shown: new Map(), records: new Set(), items: new Map() };
  const queued = db.prepare("SELECT item_id FROM rewrite_queue WHERE reason = 'forget' ORDER BY queued_ts, rowid").all() as { item_id: string }[];
  let n = 0;
  for (const { item_id } of queued) {
    const item = getItem(db, item_id);
    if (!item) continue;
    const recs = db
      .prepare(
        `SELECT r.record_id, r.role, r.source, r.content, r.sensitivity FROM item_evidence e JOIN records r ON r.record_id = e.record_id
         WHERE e.item_id = ? AND e.relation IN ('origin', 'supports') ORDER BY r.rowid`,
      )
      .all(item_id) as Pick<RecRow, 'record_id' | 'role' | 'source' | 'content' | 'sensitivity'>[];
    if (holdSensitive && recs.some((r) => r.sensitivity === 'sensitive')) continue;
    readItems(db, run, [item]);
    for (const r of recs) run.records.add(r.record_id);
    const req = buildRequest('rewrite', {
      kind: item.kind,
      records: recs.map((r, n) => `[r${n + 1}] ${r.role}/${r.source}: ${r.content.replace(/\s+/g, ' ').trim()}`).join('\n') || '(none)',
    });
    const out = await ask(db, client, req, parseRewrite);
    guarded(db, run, () => {
      const cur = getItem(db, item_id);
      if (!cur) throw new ForgottenDuringCompile('rewrite target gone');
      // Old aliases may carry forgotten words; the rewrite gives none back (M-fix-14).
      updateItem(db, item_id, cur.version, { gist: out.gist, detail: out.detail, aliases: [] }, 'compiler');
      // Old text lives in this item's earlier audit rows (and the before-image of the update just made).
      db.prepare('UPDATE audit_log SET before = NULL, after = NULL WHERE target = ?').run(item_id);
      db.prepare('DELETE FROM rewrite_queue WHERE item_id = ?').run(item_id);
      setFlag(db, PROFILE_DIRTY, '1');
    });
    n++;
  }
  return n;
}

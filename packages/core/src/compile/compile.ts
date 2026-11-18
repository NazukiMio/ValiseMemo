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
  addEvidence, canTransition, createItem, getItem, setStatus, supersede, updateItem,
  type CreateItemInput, type ItemRow, type SourceType, type Status,
} from '../store/items.ts';
import { latestSnapshot, saveSnapshot } from '../store/injections.ts';
import { forgetGeneration } from '../store/forget.ts';
import { recall } from '../retrieve/recall.ts';
import { allEntries } from '../retrieve/types.ts';
import { resolveConfig, type RetrieveConfig } from '../retrieve/config.ts';
import { estimateTokens } from '../retrieve/tokens.ts';
import type { ModelClient } from './model.ts';
import { detectDirective } from '../capture/directives.ts';
import { redact } from '../capture/redact.ts';
import { GIST_MAX_CHARS } from '../store/items.ts';
import { buildRequest } from './prompts.ts';
import { parseExtractReply, parseMerge, parseProfile, parseRewrite, type Candidate, type MergeDecision } from './schema.ts';

export class ForgottenDuringCompile extends Error {
  override name = 'ForgottenDuringCompile';
}

/**
 * A write transaction of a compile run. If anything was forgotten since the run started, the run's pending
 * writes may carry forgotten text (a gist, a profile line), so the run aborts with nothing written.
 */
function guarded<T>(db: Db, gen: number, fn: () => T): T {
  return tx(db, () => {
    if (forgetGeneration(db) !== gen) throw new ForgottenDuringCompile('something was forgotten while compile awaited the model');
    return fn();
  });
}

export const WATERMARK = 'compiled_through_rowid';
const PROFILE_DIRTY = 'profile_dirty';

export interface CompileOptions {
  /** Unix seconds; world time for supersede / valid_from. */
  now?: number;
  config?: Partial<RetrieveConfig>;
  /** parameters.md profile_budget_tokens. */
  profileBudgetTokens?: number;
}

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
  const e = err as { name?: unknown; task?: unknown; status?: unknown };
  audit(db, 'compiler', 'compile_error', 'compile', undefined, {
    error: typeof e?.name === 'string' ? e.name : 'Error',
    ...(typeof e?.task === 'string' && { task: e.task }),
    ...(typeof e?.status === 'number' && { status: e.status }),
  });
}

// ---- retry cap (M-final F5) ----

const FAILURES = 'compile_failures';
/** After this many failed runs on the same record range, compile stops calling the model until the range changes. */
export const MAX_RANGE_FAILURES = 3;

function currentRange(db: Db): { from: number; to: number } {
  const from = compiledThrough(db);
  const to = (db.prepare('SELECT coalesce(max(rowid), 0) m FROM records').get() as { m: number }).m;
  return { from, to };
}

function failures(db: Db): { from: number; to: number; count: number } | null {
  const v = getFlag(db, FAILURES);
  return v ? (JSON.parse(v) as { from: number; to: number; count: number }) : null;
}

export async function compile(db: Db, client: ModelClient, opts: CompileOptions = {}): Promise<CompileResult> {
  const range = currentRange(db);
  const f = failures(db);
  const same = f !== null && f.from === range.from && f.to === range.to;
  if (same && f.count >= MAX_RANGE_FAILURES) return { ...emptyResult(range.from), noop: true, capped: true };
  try {
    const res = await compileOnce(db, client, opts);
    if (f) db.prepare('DELETE FROM flags WHERE name = ?').run(FAILURES);
    return res;
  } catch (err) {
    // A forget during the run is not the range's fault: the next run sees a different range anyway.
    if (!(err instanceof ForgottenDuringCompile)) {
      const count = same ? f.count + 1 : 1;
      setFlag(db, FAILURES, JSON.stringify({ ...range, count }));
      if (count === MAX_RANGE_FAILURES) {
        audit(db, 'compiler', 'compile_error', 'compile', undefined, { error: 'RetryCapReached', from_rowid: range.from, to_rowid: range.to });
      }
    }
    throw err;
  }
}

function emptyResult(watermark: number): CompileResult {
  return {
    noop: false, capped: false, records: 0, passed: 0, candidates: 0, created: 0, merged: 0, supplemented: 0, superseded: 0,
    exceptions: 0, contested: 0, pendingConsent: 0, fallbacks: 0, vetoed: 0, dropped: 0, alreadyApplied: 0, skipped: 0, rewritten: 0,
    profileWritten: false, watermark,
  };
}

async function compileOnce(db: Db, client: ModelClient, opts: CompileOptions = {}): Promise<CompileResult> {
  const now = opts.now ?? nowTs();
  const config = resolveConfig(opts.config);
  const res = emptyResult(compiledThrough(db));

  const gen = forgetGeneration(db);
  res.rewritten = await drainRewriteQueue(db, client, gen);

  const from = compiledThrough(db);
  const rows = db
    .prepare('SELECT rowid, record_id, session_id, role, source, trust, content, meta FROM records WHERE rowid > ? ORDER BY rowid')
    .all(from) as unknown as RecRow[];
  res.records = rows.length;

  if (rows.length) {
    const lines = filterRecords(db, rows);
    res.passed = lines.passedUser;
    const to = rows[rows.length - 1]!.rowid;
    // Every uncompiled staged directive up to this range, including earlier ones a store rule refused.
    const pending = db
      .prepare(`SELECT s.directive, s.record_id, r.rowid FROM staging s JOIN records r ON r.record_id = s.record_id WHERE r.rowid <= ? AND s.compiled = 0 ORDER BY r.rowid`)
      .all(to) as { directive: string; record_id: string; rowid: number }[];
    let candidates: Candidate[] = [];
    let dropped: { index: number; error: string }[] = [];
    const vetoed = new Set<string>();
    if (lines.passedUser > 0) {
      const directives = pending.filter((d) => d.rowid > from);
      const req = buildRequest('extract', {
        directives: directives.length ? directives.map((d) => `- [${lines.aliasOf.get(d.record_id) ?? 'earlier'}] ${d.directive}`).join('\n') : '(none)',
        records: lines.text,
      });
      const reply = parseExtractReply(await client.complete(req), new Set(lines.alias.keys()));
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
    for (const c of candidates) await applyCandidate(db, client, c, now, config, res, gen);
    guarded(db, gen, () => {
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
           AND record_id IN (SELECT record_id FROM records WHERE rowid <= ?)
           AND record_id IN (SELECT record_id FROM item_evidence)`,
      ).run(to);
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
    res.profileWritten = await rewriteProfile(db, client, opts.profileBudgetTokens ?? 2000, gen);
  }

  res.noop = res.records === 0 && res.rewritten === 0 && !res.profileWritten;
  if (!res.noop) truncateWal(db);
  return res;
}

// ---- step 1: rule filter (no model) ----

const CHITCHAT =
  /^(?:hi|hello|hey|thanks?|thank you|ok(?:ay)?|got it|cool|lol|好的?|好吧|嗯+|哦+|哈+|谢谢(?:你)?|早(?:安|上好)?|晚安|在吗|拜拜|再见)[\s!！。.~～?？,，]*$/i;

/** Records are shown to the model as r1, r2, … (per request): short, and the request does not depend on random ids. */
function filterRecords(db: Db, rows: RecRow[]): { text: string; alias: Map<string, string>; aliasOf: Map<string, string>; passedUser: number } {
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
  for (const r of rows) {
    if (r.source === 'host') continue; // host text is not the user's
    const flat = r.content.replace(/\s+/g, ' ').trim();
    if (r.role === 'tool') {
      // Tool output stays in the raw log; extraction only sees that a tool ran and whether it worked,
      // so the assistant's claims about its own actions can be checked (05 §5.4 step 4).
      const meta = JSON.parse(r.meta ?? '{}') as { is_error?: boolean; input?: unknown };
      // Name and a short, redacted input summary, so the model can name the tool behind a claim (M-final F6).
      const input = meta.input == null ? '' : ` input: ${clip(redact(JSON.stringify(meta.input)).text, 80)}`;
      out.push(`[${name(r.record_id)}] tool/${r.source.slice(5)}: (${meta.is_error ? 'error' : 'ok'})${input}`);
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
    if (r.source === 'user') passedUser++;
  }
  return { text: out.join('\n'), alias, aliasOf, passedUser };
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
    sensitive: false,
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

async function applyCandidate(db: Db, client: ModelClient, c: Candidate, now: number, config: RetrieveConfig, res: CompileResult, gen: number): Promise<void> {
  const ev = evidenceRows(db, c.evidence);
  if (!ev.length) {
    res.skipped++;
    return;
  }
  // "user_stated" only when the model's own first cited record is the user's (no reordering: the store rule
  // must see the real origin, M-final F4) and some cited user record says what the gist says. Otherwise the
  // candidate is kept as the assistant's inference, which starts tentative.
  const sourceType: SourceType =
    c.source === 'user_stated' && ev[0]!.source === 'user' && ev.some((r) => r.source === 'user' && sharesContent(r.content, c)) ? 'user_stated' : 'assistant_inferred';
  const toolBacked = c.assistant_action_claim && claimBacked(db, ev, c.claim_tool);
  // The assistant's identity is the user's to set (05 §5.12): compile proposes it, never confirms it.
  const identity = c.partition === 'self' || c.kind === 'persona';

  // Step 4: initial status.
  let status: Status;
  if (c.sensitive) status = 'candidate'; // 06 §6.2: needs the user's consent before it becomes a memory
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
    ...(c.sensitive && { sensitivity: 'sensitive' as const }),
    evidence: ev.map((r) => r.record_id),
  };

  // Retry after an aborted run (M-final F10): this candidate may already be in the store.
  if (alreadyApplied(db, input.kind, [c.gist], input.evidence![0]!)) {
    res.alreadyApplied++;
    return;
  }

  // Similar existing items via M1-2 recall (generous budget: this is a lookup, not an injection).
  const similar = allEntries(
    recall(db, { query: c.gist, trigger: 'other', now, config: { ...config, retrieval_budget_tokens: 100_000 } }),
  )
    // Ties come back in no fixed order; the request must not depend on that (replay, prompt caching).
    .sort((a, b) => b.score - a.score || (a.item.gist < b.item.gist ? -1 : a.item.gist > b.item.gist ? 1 : 0))
    .map((e) => e.item)
    .slice(0, 5);
  let decision: MergeDecision = { relation: 'unrelated', target: null, gist: null, detail: null, condition: null };
  if (similar.length && !c.sensitive) {
    const req = buildRequest('merge', {
      candidate: `[${c.kind}] ${c.gist}${c.condition ? ` | if: ${c.condition}` : ''}`,
      existing: similar.map((i, n) => `[m${n + 1}] [${i.kind}, ${i.status}] ${i.gist}${i.condition ? ` | if: ${i.condition}` : ''}`).join('\n'),
    });
    const d = parseMerge(await client.complete(req), new Set(similar.map((_, n) => `m${n + 1}`)));
    decision = { ...d, target: d.target ? similar[Number(d.target.slice(1)) - 1]!.item_id : null };
  }

  try {
    guarded(db, gen, () => {
      // Every cited record and the merge target must still exist at write time.
      if (evidenceRows(db, input.evidence ?? []).length !== (input.evidence ?? []).length) throw new ForgottenDuringCompile('cited record gone');
      if (decision.target && !getItem(db, decision.target)) throw new ForgottenDuringCompile('merge target gone');
      applyDecision(db, decision, input, c, toolBacked, now, res);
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

/** A merge may not touch the assistant's identity or a locked item (05 §5.12, M-final F7). */
class ProtectedTarget extends Error {
  override name = 'ProtectedTarget';
}

/** A live item of this kind with one of these gists already cites the record. */
function alreadyApplied(db: Db, kind: string, gists: (string | null)[], recordId: string): boolean {
  const g = gists.filter((x): x is string => !!x);
  if (!g.length) return false;
  return !!db
    .prepare(
      `SELECT 1 FROM items i JOIN item_evidence e ON e.item_id = i.item_id
       WHERE e.record_id = ? AND i.kind = ? AND i.status NOT IN ('superseded', 'archived') AND i.gist IN (${g.map(() => '?').join(',')}) LIMIT 1`,
    )
    .get(recordId, kind, ...g);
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

function applyDecision(db: Db, d: MergeDecision, input: CreateItemInput, c: Candidate, toolBacked: boolean, now: number, res: CompileResult): void {
  const markDirty = (importance: number) => {
    if (importance >= 3 || !latestSnapshot(db)) setFlag(db, PROFILE_DIRTY, '1');
  };
  const create = (extra: Partial<CreateItemInput> = {}): ItemRow => {
    const it = createItem(db, { ...input, ...extra }, 'compiler');
    if (c.assistant_action_claim && toolBacked && it.status === 'tentative') setStatus(db, it.item_id, 'confirmed', 'compiler');
    if (it.status === 'candidate') res.pendingConsent++;
    markDirty(it.importance);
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
  if (d.relation === 'supplement' && target && (input.evidence ?? []).every((id) => evidenceLinked(db, target.item_id, id))) {
    throw new AlreadyApplied();
  }

  switch (d.relation) {
    case 'unrelated': {
      create();
      res.created++;
      return;
    }
    case 'duplicate': {
      for (const id of input.evidence ?? []) addEvidence(db, target!.item_id, id, 'supports', 'compiler');
      const t = getItem(db, target!.item_id)!;
      // A repeat can lift tentative → confirmed: user words, or a negative judgment seen twice (step 4).
      const promote =
        t.status === 'tentative' &&
        ((input.source_type === 'user_stated' && !c.negative && !c.assistant_action_claim) || (c.negative && t.evidence_count >= 2));
      if (promote) setStatus(db, t.item_id, 'confirmed', 'compiler');
      markDirty(t.importance);
      res.merged++;
      return;
    }
    case 'supplement': {
      for (const id of input.evidence ?? []) addEvidence(db, target!.item_id, id, 'supports', 'compiler');
      const t = getItem(db, target!.item_id)!;
      if (!t.locked) updateItem(db, t.item_id, t.version, { gist: d.gist!, ...(d.detail && { detail: d.detail }) }, 'compiler');
      markDirty(t.importance);
      res.supplemented++;
      return;
    }
    case 'time_update': {
      const it = supersede(db, target!.item_id, { ...input, gist: d.gist!, ...(d.detail && { detail: d.detail }) }, 'compiler', now);
      markDirty(Math.max(it.importance, target!.importance));
      res.superseded++;
      return;
    }
    case 'exception': {
      create({ parent_id: target!.item_id, condition: d.condition!, ...(d.gist && { gist: d.gist }), partition: target!.partition });
      res.exceptions++;
      return;
    }
    case 'unsure': {
      for (const id of input.evidence ?? []) addEvidence(db, target!.item_id, id, 'contradicts', 'compiler');
      if (canTransition(target!.status, 'contested')) setStatus(db, target!.item_id, 'contested', 'compiler');
      markDirty(target!.importance);
      res.contested++;
      return;
    }
  }
}

// ---- step 5: profile rewrite ----

async function rewriteProfile(db: Db, client: ModelClient, budget: number, gen: number): Promise<boolean> {
  const items = db
    .prepare(
      `SELECT * FROM items WHERE status = 'confirmed' AND sensitivity = 'normal' AND suppressed = 0 AND parent_id IS NULL
         AND (valid_to_ts IS NULL OR valid_to_ts > ?)
       ORDER BY (partition = 'self' AND locked = 1) DESC, importance DESC, evidence_count DESC, created_tick ASC`,
    )
    .all(nowTs()) as unknown as ItemRow[];
  const picked = [...items.filter((i) => i.importance >= 3 || (i.partition === 'self' && i.locked)), ...items.filter((i) => i.importance < 3 && !(i.partition === 'self' && i.locked)).slice(0, 8)];
  if (!picked.length) {
    db.prepare('DELETE FROM flags WHERE name = ?').run(PROFILE_DIRTY);
    return false;
  }
  const req = buildRequest('profile', {
    budget: String(budget),
    items: picked.map((i) => `[${i.kind}, ${i.importance}] ${i.gist}${i.condition ? ` | if: ${i.condition}` : ''}`).join('\n'),
  });
  const text = parseProfile(await client.complete(req));
  const tokens = estimateTokens(text);
  if (tokens > budget) throw Object.assign(new Error('profile over budget'), { name: 'SchemaError', task: 'profile' });
  guarded(db, gen, () => {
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

async function drainRewriteQueue(db: Db, client: ModelClient, gen: number): Promise<number> {
  const queued = db.prepare("SELECT item_id FROM rewrite_queue WHERE reason = 'forget' ORDER BY queued_ts, rowid").all() as { item_id: string }[];
  let n = 0;
  for (const { item_id } of queued) {
    const item = getItem(db, item_id);
    if (!item) continue;
    const recs = db
      .prepare(`SELECT r.record_id, r.role, r.source, r.content FROM item_evidence e JOIN records r ON r.record_id = e.record_id WHERE e.item_id = ? AND e.relation != 'contradicts' ORDER BY r.rowid`)
      .all(item_id) as { record_id: string; role: string; source: string; content: string }[];
    const req = buildRequest('rewrite', {
      kind: item.kind,
      records: recs.map((r, n) => `[r${n + 1}] ${r.role}/${r.source}: ${r.content.replace(/\s+/g, ' ').trim()}`).join('\n') || '(none)',
    });
    const out = parseRewrite(await client.complete(req));
    guarded(db, gen, () => {
      const cur = getItem(db, item_id);
      if (!cur) throw new ForgottenDuringCompile('rewrite target gone');
      updateItem(db, item_id, cur.version, { gist: out.gist, detail: out.detail }, 'compiler');
      // Old text lives in this item's earlier audit rows (and the before-image of the update just made).
      db.prepare('UPDATE audit_log SET before = NULL, after = NULL WHERE target = ?').run(item_id);
      db.prepare('DELETE FROM rewrite_queue WHERE item_id = ?').run(item_id);
      setFlag(db, PROFILE_DIRTY, '1');
    });
    n++;
  }
  return n;
}

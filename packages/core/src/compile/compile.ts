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
import { recall } from '../retrieve/recall.ts';
import { allEntries } from '../retrieve/types.ts';
import { resolveConfig, type RetrieveConfig } from '../retrieve/config.ts';
import { estimateTokens } from '../retrieve/tokens.ts';
import type { ModelClient } from './model.ts';
import { buildRequest } from './prompts.ts';
import { parseExtract, parseMerge, parseProfile, parseRewrite, type Candidate, type MergeDecision } from './schema.ts';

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

export async function compile(db: Db, client: ModelClient, opts: CompileOptions = {}): Promise<CompileResult> {
  const now = opts.now ?? nowTs();
  const config = resolveConfig(opts.config);
  const res: CompileResult = {
    noop: false, records: 0, passed: 0, candidates: 0, created: 0, merged: 0, supplemented: 0, superseded: 0,
    exceptions: 0, contested: 0, pendingConsent: 0, skipped: 0, rewritten: 0, profileWritten: false, watermark: compiledThrough(db),
  };

  res.rewritten = await drainRewriteQueue(db, client);

  const from = compiledThrough(db);
  const rows = db
    .prepare('SELECT rowid, record_id, session_id, role, source, trust, content, meta FROM records WHERE rowid > ? ORDER BY rowid')
    .all(from) as unknown as RecRow[];
  res.records = rows.length;

  if (rows.length) {
    const lines = filterRecords(db, rows);
    res.passed = lines.passedUser;
    if (lines.passedUser > 0) {
      const directives = db
        .prepare(`SELECT s.directive, s.record_id FROM staging s JOIN records r ON r.record_id = s.record_id WHERE r.rowid > ? AND s.compiled = 0 ORDER BY r.rowid`)
        .all(from) as { directive: string; record_id: string }[];
      const req = buildRequest('extract', {
        directives: directives.length ? directives.map((d) => `- [${lines.aliasOf.get(d.record_id) ?? 'earlier'}] ${d.directive}`).join('\n') : '(none)',
        records: lines.text,
      });
      const candidates = parseExtract(await client.complete(req), new Set(lines.alias.keys())).map((c) => ({
        ...c,
        evidence: c.evidence.map((a) => lines.alias.get(a)!),
      }));
      res.candidates = candidates.length;
      for (const c of candidates) await applyCandidate(db, client, c, now, config, res);
    }
    const to = rows[rows.length - 1]!.rowid;
    tx(db, () => {
      db.prepare(`UPDATE staging SET compiled = 1 WHERE compiled = 0 AND record_id IN (SELECT record_id FROM records WHERE rowid <= ?)`).run(to);
      db.prepare(
        `UPDATE sessions SET compiled = 1 WHERE compiled = 0 AND end_ts IS NOT NULL
           AND NOT EXISTS (SELECT 1 FROM records r WHERE r.session_id = sessions.session_id AND r.rowid > ?)`,
      ).run(to);
      setFlag(db, WATERMARK, String(to));
      const { noop: _n, watermark: _w, profileWritten: _p, ...counts } = res;
      audit(db, 'compiler', 'compile', 'records', undefined, { from_rowid: from, to_rowid: to, ...counts });
    });
    res.watermark = to;
  }

  if (getFlag(db, PROFILE_DIRTY) === '1') {
    res.profileWritten = await rewriteProfile(db, client, opts.profileBudgetTokens ?? 2000);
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
      const ok = !(JSON.parse(r.meta ?? '{}') as { is_error?: boolean }).is_error;
      out.push(`[${name(r.record_id)}] tool/${r.source.slice(5)}: (${ok ? 'ok' : 'error'})`);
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

// ---- steps 3-4: merge and initial status ----

function evidenceRows(db: Db, ids: string[]): RecRow[] {
  return ids
    .map((id) => db.prepare('SELECT rowid, record_id, session_id, role, source, trust, content, meta FROM records WHERE record_id = ?').get(id) as RecRow | undefined)
    .filter((r): r is RecRow => !!r);
}

function successfulTool(r: RecRow): boolean {
  return r.source.startsWith('tool:') && !(JSON.parse(r.meta ?? '{}') as { is_error?: boolean }).is_error;
}

async function applyCandidate(db: Db, client: ModelClient, c: Candidate, now: number, config: RetrieveConfig, res: CompileResult): Promise<void> {
  const ev = evidenceRows(db, c.evidence);
  if (!ev.length) {
    res.skipped++;
    return;
  }
  // "user_stated" only when a user record can be the origin; it goes first (store rule, fix-4 N2).
  const userIdx = ev.findIndex((r) => r.source === 'user');
  const sourceType: SourceType = c.source === 'user_stated' && userIdx >= 0 ? 'user_stated' : 'assistant_inferred';
  if (userIdx > 0) ev.unshift(...ev.splice(userIdx, 1));
  const toolBacked = ev.some(successfulTool);

  // Step 4: initial status.
  let status: Status;
  if (c.sensitive) status = 'candidate'; // 06 §6.2: needs the user's consent before it becomes a memory
  else if (c.assistant_action_claim) status = 'tentative'; // confirmed below only with a successful tool record
  else if (c.negative) status = 'tentative'; // needs two independent pieces of evidence
  else status = sourceType === 'user_stated' ? 'confirmed' : 'tentative';

  const input: CreateItemInput = {
    partition: c.partition,
    kind: c.kind,
    gist: c.gist,
    ...(c.detail && { detail: c.detail }),
    ...(c.condition && { condition: c.condition }),
    importance: c.importance,
    source_type: sourceType,
    status,
    ...(c.sensitive && { sensitivity: 'sensitive' as const }),
    evidence: ev.map((r) => r.record_id),
  };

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
    tx(db, () => applyDecision(db, decision, input, c, toolBacked, now, res));
  } catch (err) {
    // A store rule refused this candidate (e.g. trust or lock rules). Skip it, keep the run going.
    res.skipped++;
    audit(db, 'compiler', 'compile_skip', decision.target ?? 'candidate', undefined, { relation: decision.relation, error: (err as Error).name });
  }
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

async function rewriteProfile(db: Db, client: ModelClient, budget: number): Promise<boolean> {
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
  tx(db, () => {
    saveSnapshot(db, text, picked.map((i) => i.item_id), tokens);
    db.prepare('DELETE FROM flags WHERE name = ?').run(PROFILE_DIRTY);
  });
  return true;
}

// ---- forget rewrite queue (04 §4.14, audit N12) ----

async function drainRewriteQueue(db: Db, client: ModelClient): Promise<number> {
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
    tx(db, () => {
      const cur = getItem(db, item_id)!;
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

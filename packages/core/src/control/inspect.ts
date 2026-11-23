import type { Db } from '../store/db.ts';
import { getFlag } from '../store/db.ts';
import { getItem, evidenceOf, type ItemRow, type EvidenceRelation } from '../store/items.ts';
import { auditFor, type AuditRow } from '../store/audit.ts';
import { getRecord, type RecordRow } from '../store/records.ts';
import { latestSnapshot } from '../store/injections.ts';
import { canRead } from '../iam/policy.ts';
import { OWNER } from '../iam/builtin.ts';

// Read-only views for the control plane (06 §6.5). Nothing here writes to the store.

export interface ItemFilter {
  partition?: string;
  kind?: string;
  status?: string;
  /** Substring match on gist and detail (case-insensitive for ASCII). */
  text?: string;
  /** open | private | sealed (06 §6.2). */
  visibility?: string;
  limit?: number;
}

export interface ItemSummary extends ItemRow {
  evidence_rows: number;
  /** No evidence rows left: the records expired (04 §4.6, 05 §5.10). */
  evidence_expired: boolean;
}

type WithEvidence = ItemRow & { evidence_rows: number };

const SUMMARY_SQL = `SELECT i.*, (SELECT count(*) FROM item_evidence e WHERE e.item_id = i.item_id) AS evidence_rows FROM items i`;

function summarize(r: WithEvidence): ItemSummary {
  return { ...r, evidence_expired: r.evidence_rows === 0 };
}

export function listItems(db: Db, f: ItemFilter = {}): ItemSummary[] {
  const where: string[] = [];
  const args: (string | number)[] = [];
  if (f.partition) {
    where.push('i.partition = ?');
    args.push(f.partition);
  }
  if (f.kind) {
    where.push('i.kind = ?');
    args.push(f.kind);
  }
  if (f.status) {
    where.push('i.status = ?');
    args.push(f.status);
  }
  if (f.visibility) {
    where.push('i.visibility = ?');
    args.push(f.visibility);
  }
  if (f.text) {
    // instr is a plain substring test: no LIKE wildcards to escape, works for any script.
    where.push("(instr(lower(i.gist), lower(?)) > 0 OR instr(lower(coalesce(i.detail, '')), lower(?)) > 0)");
    args.push(f.text, f.text);
  }
  let sql = `${SUMMARY_SQL}${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY i.created_tick, i.rowid`;
  if (f.limit) {
    sql += ' LIMIT ?';
    args.push(f.limit);
  }
  // The owner CLI reads through the policy too (owner: everything); the visibility filter above is the owner's own.
  return (db.prepare(sql).all(...args) as unknown as WithEvidence[]).filter((r) => canRead(OWNER, r, { surface: 'inspect' })).map(summarize);
}

export interface ItemDetail {
  item: ItemSummary;
  evidence: { record_id: string; relation: EvidenceRelation; record: RecordRow | undefined }[];
  audit: AuditRow[];
  children: ItemSummary[];
  queued: { reason: string; queued_ts: number } | undefined;
}

export function showItem(db: Db, itemId: string): ItemDetail | undefined {
  const row = getItem(db, itemId);
  if (!row || !canRead(OWNER, row, { surface: 'inspect' })) return undefined;
  const item = summarize(db.prepare(`${SUMMARY_SQL} WHERE i.item_id = ?`).get(itemId) as unknown as WithEvidence);
  return {
    item,
    evidence: evidenceOf(db, itemId).map((e) => ({ ...e, record: getRecord(db, e.record_id) })),
    audit: auditFor(db, itemId),
    children: (db.prepare(`${SUMMARY_SQL} WHERE i.parent_id = ? ORDER BY i.rowid`).all(itemId) as unknown as WithEvidence[]).map(summarize),
    queued: db.prepare('SELECT reason, queued_ts FROM rewrite_queue WHERE item_id = ?').get(itemId) as { reason: string; queued_ts: number } | undefined,
  };
}

export interface InjectionSummary {
  injection_id: string;
  session_id: string;
  record_id: string;
  ts: number | undefined;
  tick: number | undefined;
  token_estimate: number;
  items: { item_id: string; score: number; visibility?: 'private'; via?: string }[];
  staging_ids: string[];
  handoff_from: string | null;
  snapshot_id: string | null;
  rendered: string;
}

type InjectionRow = Record<string, unknown> & { item_ids: string; staging_ids: string };

/** Most recent first (by the interaction tick of the triggering record). */
export function listInjections(db: Db, opts: { limit?: number; session?: string } = {}): InjectionSummary[] {
  const rows = db
    .prepare(
      `SELECT i.*, r.ts AS ts, r.tick AS tick FROM injections i LEFT JOIN records r ON r.record_id = i.record_id
       ${opts.session ? 'WHERE i.session_id = ?' : ''} ORDER BY r.tick DESC, i.rowid DESC LIMIT ?`,
    )
    .all(...(opts.session ? [opts.session] : []), opts.limit ?? 10) as unknown as InjectionRow[];
  return rows.map(toInjection);
}

export function getInjection(db: Db, injectionId: string): InjectionSummary | undefined {
  const r = db
    .prepare('SELECT i.*, r.ts AS ts, r.tick AS tick FROM injections i LEFT JOIN records r ON r.record_id = i.record_id WHERE i.injection_id = ?')
    .get(injectionId) as unknown as InjectionRow | undefined;
  return r && toInjection(r);
}

function toInjection(r: InjectionRow): InjectionSummary {
  return {
    injection_id: r.injection_id as string,
    session_id: r.session_id as string,
    record_id: r.record_id as string,
    ts: (r.ts as number | null) ?? undefined,
    tick: (r.tick as number | null) ?? undefined,
    token_estimate: r.token_estimate as number,
    items: JSON.parse(r.item_ids) as InjectionSummary['items'],
    staging_ids: JSON.parse(r.staging_ids) as string[],
    handoff_from: (r.handoff_from as string | null) ?? null,
    snapshot_id: (r.snapshot_id as string | null) ?? null,
    rendered: r.rendered as string,
  };
}

export interface ProfileView {
  snapshot: { snapshot_id: string; content: string; item_ids: string[]; created_ts: number } | undefined;
  /** profile_dirty flag: the compiler still has to rebuild the profile. */
  dirty: boolean;
}

export function currentProfile(db: Db): ProfileView {
  const s = latestSnapshot(db);
  const created = s ? (db.prepare('SELECT created_ts FROM profile_snapshots WHERE snapshot_id = ?').get(s.snapshot_id) as { created_ts: number }).created_ts : 0;
  return { snapshot: s && { ...s, created_ts: created }, dirty: getFlag(db, 'profile_dirty') === '1' };
}

export interface QueueEntry {
  item_id: string;
  reason: string;
  queued_ts: number;
  gist: string;
  locked: boolean;
}

/** Rewrite queue; `forget_locked` entries (the user decides, 05 §5.12) come first. */
export function listQueue(db: Db): QueueEntry[] {
  return (
    db
      .prepare(
        `SELECT q.item_id, q.reason, q.queued_ts, i.gist, i.locked FROM rewrite_queue q JOIN items i ON i.item_id = q.item_id
         ORDER BY (q.reason = 'forget_locked') DESC, q.queued_ts, q.rowid`,
      )
      .all() as unknown as (Omit<QueueEntry, 'locked'> & { locked: number })[]
  ).map((r) => ({ ...r, locked: r.locked === 1 }));
}

import type { Db } from '../store/db.ts';
import { tx, truncateWal } from '../store/db.ts';
import { forgetItem, forgetRange, forgetRecords, type ForgetResult } from '../store/forget.ts';

// User forgetting from the control plane (05 §5.10). The preview runs the real forget inside a
// transaction and rolls it back, so what is shown is exactly what will happen (no second copy of the
// cascade rules to keep in sync).

export type ForgetTarget =
  | { type: 'item'; itemId: string }
  | { type: 'records'; recordIds: string[] }
  | { type: 'range'; fromTs: number; toTs: number };

export interface ItemBrief {
  item_id: string;
  kind: string;
  gist: string;
  locked: boolean;
  /** The item has no evidence rows (04 §4.6). */
  evidence_expired: boolean;
}

export interface ForgetPreview {
  result: ForgetResult;
  deleted: ItemBrief[];
  queuedForRewrite: ItemBrief[];
  queuedForUser: ItemBrief[];
  /** Deleted items that are not what the user named and have no evidence of their own (expired children). */
  expiredChildrenDeleted: ItemBrief[];
  /** Locked items the user is about to delete. */
  lockedDeleted: ItemBrief[];
  /** Something would change (records, items or feedback rows). */
  matched: boolean;
}

class RollBack extends Error {
  preview: ForgetPreview;
  constructor(preview: ForgetPreview) {
    super('rollback');
    this.preview = preview;
  }
}

function runStore(db: Db, t: ForgetTarget): ForgetResult {
  switch (t.type) {
    case 'item':
      return forgetItem(db, t.itemId, 'user');
    case 'records':
      return forgetRecords(db, t.recordIds, 'user');
    case 'range':
      return forgetRange(db, t.fromTs, t.toTs, 'user');
  }
}

/**
 * Forget as the user, plus 04 §4.13: when a forget drops an injection log, the feedback linked to it goes
 * too (it is the user's own words about that memory and may repeat the forgotten content). The store only
 * clears `feedback.injection_id` on these paths today, so this layer deletes the orphaned rows in the same
 * transaction. Once the store does it itself this finds nothing left to delete.
 */
function run(db: Db, t: ForgetTarget): ForgetResult {
  return tx(db, () => {
    const linked = (db.prepare('SELECT feedback_id FROM feedback WHERE injection_id IS NOT NULL').all() as { feedback_id: string }[]).map((r) => r.feedback_id);
    const res = runStore(db, t); // nested: the store defers its WAL truncate until this transaction commits
    let orphaned = 0;
    for (const id of linked) {
      orphaned += Number(db.prepare('DELETE FROM feedback WHERE feedback_id = ? AND injection_id IS NULL').run(id).changes);
    }
    res.feedbackDropped += orphaned;
    return res;
  });
}

type Brief = ItemBrief & { reason: string | undefined };

function briefs(db: Db): Map<string, Brief> {
  const rows = db
    .prepare(
      `SELECT i.item_id, i.kind, i.gist, i.locked, (SELECT count(*) FROM item_evidence e WHERE e.item_id = i.item_id) AS ev,
              (SELECT reason FROM rewrite_queue q WHERE q.item_id = i.item_id) AS reason FROM items i`,
    )
    .all() as unknown as { item_id: string; kind: string; gist: string; locked: number; ev: number; reason: string | null }[];
  return new Map(
    rows.map((r) => [r.item_id, { item_id: r.item_id, kind: r.kind, gist: r.gist, locked: r.locked === 1, evidence_expired: r.ev === 0, reason: r.reason ?? undefined }]),
  );
}

function strip({ reason: _reason, ...b }: Brief): ItemBrief {
  return b;
}

/** Dry run. The store is unchanged afterwards (the transaction is rolled back). */
export function previewForget(db: Db, target: ForgetTarget): ForgetPreview {
  if (db.isTransaction) throw new Error('previewForget cannot run inside a transaction');
  const before = briefs(db);
  try {
    tx(db, () => {
      const result = run(db, target);
      const after = briefs(db);
      const named = target.type === 'item' ? target.itemId : undefined;
      const deleted = [...before.values()].filter((b) => !after.has(b.item_id)).map(strip);
      const queued = [...after.values()].filter((a) => a.reason !== undefined && a.reason !== before.get(a.item_id)?.reason);
      throw new RollBack({
        result,
        deleted,
        queuedForRewrite: queued.filter((q) => q.reason === 'forget').map(strip),
        queuedForUser: queued.filter((q) => q.reason === 'forget_locked').map(strip),
        expiredChildrenDeleted: deleted.filter((d) => d.evidence_expired && d.item_id !== named),
        lockedDeleted: deleted.filter((d) => d.locked),
        matched: result.records > 0 || result.itemsDeleted > 0 || result.feedbackDropped > 0,
      });
    });
  } catch (e) {
    if (e instanceof RollBack) return e.preview;
    throw e;
  }
  throw new Error('unreachable');
}

/** Real forget as the user. Retries the WAL truncate once if it could not finish (residue may remain). */
export function executeForget(db: Db, target: ForgetTarget): ForgetResult {
  const res = run(db, target);
  // The store's truncate ran as a commit hook of run()'s transaction; confirm it, retrying once if it was blocked.
  res.residueMayRemain = !truncateWal(db);
  return res;
}

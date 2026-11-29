import { type Db, tx, nowTs, getFlag, setFlag, afterCommit, truncateWal, WAL_PENDING } from './db.ts';
import { audit, type Actor } from './audit.ts';
import { LockedItem, PENDING_REWRITE } from './items.ts';
import { deleteItemVectors } from './vectors.ts';
import { prepareForgetSweep, DEFAULT_SWEEP_DF_MAX, type SweepHit } from './sweep.ts';

// Two paths (04 §4.6, 05 §5.10):
//
// User forgetting ("忘掉这件事", "清空某段时间"): delete raw records and cascade along lineage.
// - items supported only by deleted records are deleted, and so are exception children with no
//   evidence of their own;
// - items (and children) that still have other evidence are kept and queued for the compiler to rewrite;
// - locked items are never deleted by a non-user actor and never rewritten by the compiler: they are
//   queued as forget_locked for the user;
// - every copy of the content is dropped: snapshots, injection logs (by trigger record, recalled item,
//   staging_ids, handoff_from), staging rows, intake rows, handoff cards;
// - the audit log keeps only counts.
//
// Retention expiry (expireRecords): deletes records and their raw-text copies only. Items stay; their
// evidence rows go with the records ("evidence expired"). Retention is a privacy knob, not forgetting.
//
// Both end with an FTS merge and a WAL truncate so no plaintext is left on disk.

export interface ForgetResult {
  records: number;
  itemsDeleted: number;
  /** Queued with reason = forget: the compiler rewrites them. */
  itemsQueuedForRewrite: number;
  /** Queued with reason = forget_locked: the user decides (05 §5.12). */
  itemsQueuedForUser: number;
  snapshotsDropped: number;
  injectionsDropped: number;
  feedbackDropped: number;
  /**
   * Of the queued items, how many only the forget-time sweep found: they hold a verbatim unit of a forgotten
   * record but no lineage to it (04 §4.6). Included in itemsQueuedForRewrite / itemsQueuedForUser.
   */
  itemsQueuedBySweep: number;
  /** One entry per swept item: the unit's length and kind only, never its text. */
  sweepHits: SweepHit[];
  /** Units not used by the sweep because a surviving record still holds them (M-fix-13). */
  sweepUnitsSupported: number;
  /** True if the write-ahead log could not be truncated yet (reader open, or inside an outer transaction): an old copy may remain in the WAL file. Says nothing about other records. */
  walResidue: boolean;
}

export interface ExpireResult {
  records: number;
  evidenceDetached: number;
  injectionsDropped: number;
  walResidue: boolean;
}

export interface ForgetOptions {
  /** forget_sweep_df_max: sweep units found in more than this share of the store are ignored as generic. */
  sweepDfMax?: number;
}

export function forgetRecords(db: Db, recordIds: string[], actor: Actor = 'user', opts: ForgetOptions = {}): ForgetResult {
  return withTruncate(db, () => purge(db, recordIds, [], actor, opts));
}

/** Forget one item and the records it came from. */
export function forgetItem(db: Db, itemId: string, actor: Actor = 'user', opts: ForgetOptions = {}): ForgetResult {
  return forgetItems(db, [itemId], actor, opts);
}

/** Forget selected items and their source records in one cascade. */
export function forgetItems(db: Db, itemIds: string[], actor: Actor = 'user', opts: ForgetOptions = {}): ForgetResult {
  return withTruncate(db, () => {
    const ids = JSON.stringify(itemIds);
    const locked = db.prepare('SELECT item_id FROM items WHERE locked = 1 AND item_id IN (SELECT value FROM json_each(?)) LIMIT 1')
      .get(ids) as { item_id: string } | undefined;
    if (locked && actor !== 'user') throw new LockedItem(`${locked.item_id} is locked; only the user can forget it`);
    const recs = db.prepare('SELECT DISTINCT record_id FROM item_evidence WHERE item_id IN (SELECT value FROM json_each(?))')
      .all(ids) as { record_id: string }[];
    return purge(db, recs.map((r) => r.record_id), itemIds, actor, opts);
  });
}

/** "清空某段时间": forget every record, feedback row and audit text with from <= ts < to. */
export function forgetRange(db: Db, fromTs: number, toTs: number, actor: Actor = 'user', opts: ForgetOptions = {}): ForgetResult {
  return withTruncate(db, () => {
    const recs = db.prepare('SELECT record_id FROM records WHERE ts >= ? AND ts < ?').all(fromTs, toTs) as { record_id: string }[];
    return purge(db, recs.map((r) => r.record_id), [], actor, opts, [fromTs, toTs]);
  });
}

/** Retention: delete records older than beforeTs without cascading to items (05 §5.10). */
export function expireRecords(db: Db, beforeTs: number, actor: Actor = 'compiler'): ExpireResult {
  return withTruncate(db, () => {
    const recordIds = (db.prepare('SELECT record_id FROM records WHERE ts < ?').all(beforeTs) as { record_id: string }[]).map((r) => r.record_id);
    const evidenceDetached = countIn(db, 'SELECT count(*) n FROM item_evidence WHERE record_id IN', recordIds);
    const { injectionsDropped } = dropRawCopies(db, recordIds, new Set(), 'expire');
    if (recordIds.length) db.exec("INSERT INTO records_fts(records_fts) VALUES ('optimize')");
    const res = { records: recordIds.length, evidenceDetached, injectionsDropped, walResidue: false };
    audit(db, actor, 'expire', 'records', undefined, { records: res.records, evidence_detached: evidenceDetached });
    return res;
  });
}

function withTruncate<T extends { walResidue: boolean }>(db: Db, fn: () => T): T {
  const nested = db.isTransaction;
  const res = tx(db, () => {
    const r = fn();
    // Only a forget that removed or queued something can have taken text a running compile read (N3).
    if (deletedSomething(r)) bumpForgetGeneration(db);
    return r;
  });
  if (nested) {
    // Checkpointing inside a transaction fails; do it once the outermost tx() commits.
    setFlag(db, WAL_PENDING, '1');
    afterCommit(db, () => void truncateWal(db));
    res.walResidue = true;
  } else {
    res.walResidue = !truncateWal(db);
  }
  return res;
}

/**
 * Every forget or expiry bumps this counter. A compile that awaited the model while it changed may hold
 * forgotten text in its pending writes, so it aborts instead of writing (compile/compile.ts, M-final F3).
 */
export const FORGET_GENERATION = 'forget_generation';

export function forgetGeneration(db: Db): number {
  return Number(getFlag(db, FORGET_GENERATION) ?? 0);
}

function deletedSomething(r: object): boolean {
  const n = (k: string) => Number((r as Record<string, unknown>)[k] ?? 0);
  return n('records') + n('itemsDeleted') + n('itemsQueuedForRewrite') + n('itemsQueuedForUser') + n('snapshotsDropped') + n('injectionsDropped') > 0;
}

function bumpForgetGeneration(db: Db): void {
  setFlag(db, FORGET_GENERATION, String(forgetGeneration(db) + 1));
}

type QueueReason = 'forget' | 'forget_locked';
type MatchesText = (text: string) => boolean;

function purge(db: Db, recordIdsIn: string[], forcedItemIds: string[], actor: Actor, opts: ForgetOptions, range?: [number, number]): ForgetResult {
  const recordIds = withEchoes(db, existing(db, 'records', 'record_id', recordIdsIn));
  const recSet = new Set(recordIds);

  // Context links (words the model copied without citing) are not evidence: an item left with only those is
  // deleted like an item left with none (M-fix-8).
  const independentEvidence = (itemId: string): number =>
    (db.prepare("SELECT record_id FROM item_evidence WHERE item_id = ? AND relation != 'context'").all(itemId) as { record_id: string }[]).filter(
      (e) => !recSet.has(e.record_id),
    ).length;
  const isLocked = (itemId: string): boolean =>
    (db.prepare('SELECT locked FROM items WHERE item_id = ?').get(itemId) as { locked: number }).locked === 1;

  // 1. classify
  const toDelete = new Set<string>();
  const queue = new Map<string, QueueReason>();
  const detach = new Set<string>(); // children kept after their parent is deleted
  const deleteOrQueue = (id: string) => {
    if (isLocked(id) && actor !== 'user') queue.set(id, 'forget_locked');
    else toDelete.add(id);
  };
  for (const id of existing(db, 'items', 'item_id', forcedItemIds)) toDelete.add(id);
  const affected = selectIn<{ item_id: string }>(db, 'SELECT DISTINCT item_id FROM item_evidence WHERE record_id IN', recordIds).map((r) => r.item_id);
  for (const id of affected) {
    if (toDelete.has(id)) continue;
    if (independentEvidence(id) === 0) deleteOrQueue(id);
    else queue.set(id, isLocked(id) ? 'forget_locked' : 'forget');
  }
  // exception children of deleted items: kept (detached, queued) if they have evidence of their own
  for (const stack = [...toDelete]; stack.length; ) {
    const parent = stack.pop()!;
    for (const c of db.prepare('SELECT item_id FROM items WHERE parent_id = ?').all(parent) as { item_id: string }[]) {
      const id = c.item_id;
      if (toDelete.has(id)) continue;
      if (queue.has(id) || independentEvidence(id) > 0) {
        detach.add(id);
        if (!queue.has(id)) queue.set(id, isLocked(id) ? 'forget_locked' : 'forget');
      } else if (isLocked(id) && actor !== 'user') {
        detach.add(id);
        queue.set(id, 'forget_locked');
      } else {
        toDelete.add(id);
        stack.push(id);
      }
    }
  }
  // 1b. forget-time sweep: remaining items holding a verbatim unit of a forgotten record, lineage or not.
  const { hits: sweepHits, unitsSupported, matchesText } = prepareForgetSweep(
    db, recordIds, new Set([...toDelete, ...queue.keys()]), opts.sweepDfMax ?? DEFAULT_SWEEP_DF_MAX,
  );
  for (const h of sweepHits) queue.set(h.item_id, isLocked(h.item_id) ? 'forget_locked' : 'forget');
  // AG-1c: an agenda row is never rebuilt by the experience compile (it never sees agenda rows), so a forget that
  // would queue one for a rewrite deletes it instead. The surviving records stay in the archive.
  const agendaRow = db.prepare("SELECT 1 FROM items WHERE item_id = ? AND tier = 'agenda'");
  for (const [id, reason] of [...queue]) {
    if (reason === 'forget' && agendaRow.get(id)) {
      queue.delete(id);
      toDelete.add(id);
    }
  }

  const deleted = [...toDelete];
  const tainted = new Set([...toDelete, ...queue.keys()]);

  // 2. snapshots built from tainted items or holding copies from older item versions
  const snapshots: string[] = [];
  const snapshotsOnDisk = db.prepare('SELECT snapshot_id, item_ids, content FROM profile_snapshots').iterate() as Iterable<{
    snapshot_id: string; item_ids: string; content: string;
  }>;
  for (const snapshot of snapshotsOnDisk) {
    if ((JSON.parse(snapshot.item_ids) as string[]).some((id) => tainted.has(id)) || matchesText?.(snapshot.content)) {
      snapshots.push(snapshot.snapshot_id);
    }
  }

  // 3. feedback and audit text in the range (M6)
  let feedbackDropped = 0;
  if (range) {
    feedbackDropped = Number(db.prepare('DELETE FROM feedback WHERE ts >= ? AND ts < ?').run(range[0], range[1]).changes);
    db.prepare('UPDATE audit_log SET before = NULL, after = NULL WHERE ts >= ? AND ts < ?').run(range[0], range[1]);
  }

  // 4. raw-text copies and injection logs, then snapshots and items
  const raw = dropRawCopies(db, recordIds, tainted, 'forget', matchesText);
  const injectionsDropped = raw.injectionsDropped;
  feedbackDropped += raw.feedbackDropped;
  // The dynamic block can be clean while its frozen profile was visible to the user.
  if (matchesText) {
    const feedback = selectIn<{ feedback_id: string; text: string }>(db,
      'SELECT f.feedback_id, f.text FROM feedback f JOIN injections i ON i.injection_id = f.injection_id WHERE i.snapshot_id IN',
      snapshots,
    );
    const matched = feedback.filter((row) => matchesText(row.text)).map((row) => row.feedback_id);
    runIn(db, 'DELETE FROM feedback WHERE feedback_id IN', matched);
    feedbackDropped += matched.length;
  }
  runIn(db, 'UPDATE injections SET snapshot_id = NULL WHERE snapshot_id IN', snapshots);
  runIn(db, 'DELETE FROM profile_snapshots WHERE snapshot_id IN', snapshots);

  const deletedPeopleSubjects = deleted.length
    ? selectIn<{ subject: string }>(db, "SELECT DISTINCT subject FROM items WHERE subject LIKE 'person:%' AND item_id IN", deleted).map((r) => r.subject)
    : [];

  runIn(db, 'UPDATE items SET parent_id = NULL, updated_ts = ' + nowTs() + ', version = version + 1 WHERE item_id IN', [...detach]);
  runIn(db, 'UPDATE items SET supersedes_id = NULL WHERE supersedes_id IN', deleted);
  runIn(db, 'UPDATE intake SET promoted_item_id = NULL WHERE promoted_item_id IN', deleted);
  runIn(db, 'DELETE FROM audit_log WHERE target IN', deleted);
  runIn(db, 'DELETE FROM rewrite_queue WHERE item_id IN', deleted);
  runIn(db, 'DELETE FROM items WHERE item_id IN', deleted);

  let peopleChanged = false;
  for (const subj of deletedPeopleSubjects) {
    const pid = subj.slice(7);
    const left = db.prepare('SELECT 1 FROM items WHERE subject = ? LIMIT 1').get(subj);
    if (!left && db.prepare('DELETE FROM people WHERE person_id = ?').run(pid).changes > 0) {
      peopleChanged = true;
    }
  }
  if (matchesText) {
    const remainingPeople = db.prepare('SELECT person_id, display_name, aliases, relation FROM people').all() as {
      person_id: string; display_name: string; aliases: string; relation: string | null;
    }[];
    for (const p of remainingPeople) {
      const aliases = JSON.parse(p.aliases) as string[];
      const scrubbedAliases = aliases.filter((a) => !matchesText(a));
      const matchedName = matchesText(p.display_name);
      const matchedRelation = p.relation ? matchesText(p.relation) : false;
      if (matchedName) {
        const hasItems = !!db.prepare('SELECT 1 FROM items WHERE subject = ? LIMIT 1').get(`person:${p.person_id}`);
        if (!hasItems) {
          if (db.prepare('DELETE FROM people WHERE person_id = ?').run(p.person_id).changes > 0) peopleChanged = true;
          continue;
        }
      }
      if (scrubbedAliases.length !== aliases.length || matchedRelation) {
        db.prepare('UPDATE people SET aliases = ?, relation = ? WHERE person_id = ?').run(
          JSON.stringify(scrubbedAliases),
          matchedRelation ? null : p.relation,
          p.person_id,
        );
        peopleChanged = true;
      }
    }
  }

  const q = db.prepare(
    `INSERT INTO rewrite_queue (item_id, reason, queued_ts) VALUES (?, ?, ?)
     ON CONFLICT(item_id) DO UPDATE SET reason = CASE WHEN excluded.reason = 'forget_locked' THEN excluded.reason ELSE reason END`,
  );
  // Tombstone at once (04 §4.6, §4.14): a kept item must not hold the forgotten words while it waits for a
  // compile. Evidence and metadata stay; the rewrite restores text from the remaining evidence only. The
  // item's audit rows lose their text (update before/after images held the old gist).
  const tomb = db.prepare("UPDATE items SET gist = ?, detail = NULL, condition = NULL, aliases = '[]', updated_ts = ?, version = version + 1 WHERE item_id = ?");
  const scrub = db.prepare('UPDATE audit_log SET before = NULL, after = NULL WHERE target = ?');
  for (const [id, reason] of queue) {
    q.run(id, reason, nowTs());
    tomb.run(PENDING_REWRITE, nowTs(), id);
    scrub.run(id);
  }
  // Vectors of deleted and tombstoned items were computed from the forgotten text: drop them in the same transaction.
  deleteItemVectors(db, [...deleted, ...queue.keys()]);
  if (matchesText) scrubRetiredAuditText(db, matchesText);
  if (snapshots.length || tainted.size || peopleChanged) setFlag(db, 'profile_dirty', '1');

  // FTS5 deletes are markers until segments merge; merge so no old tokens remain on disk.
  if (recordIds.length) db.exec("INSERT INTO records_fts(records_fts) VALUES ('optimize')");

  const reasons = [...queue.values()];
  const res: ForgetResult = {
    records: recordIds.length,
    itemsDeleted: deleted.length,
    itemsQueuedForRewrite: reasons.filter((r) => r === 'forget').length,
    itemsQueuedForUser: reasons.filter((r) => r === 'forget_locked').length,
    snapshotsDropped: snapshots.length,
    injectionsDropped,
    feedbackDropped,
    itemsQueuedBySweep: sweepHits.length,
    sweepHits,
    sweepUnitsSupported: unitsSupported,
    walResidue: false,
  };
  const { walResidue: _r, sweepHits: _h, ...counts } = res;
  audit(db, actor, 'forget', 'records', undefined, counts);
  return res;
}

/**
 * The records that answer a record in its own session: written after it and before the session's next user message.
 * Not by tick: the tick is global, so another session's message can move it between a prompt and its reply.
 */
export const ECHOES_SQL = (sources: string) => `SELECT e.record_id, e.content FROM records u JOIN records e
  ON e.session_id = u.session_id AND e.rowid > u.rowid AND (${sources})
  AND e.rowid < coalesce((SELECT min(n.rowid) FROM records n WHERE n.session_id = u.session_id AND n.source = 'user' AND n.rowid > u.rowid), 9223372036854775807)
  WHERE u.record_id IN`;

/**
 * C5 (audit M3): deleting a user message also deletes the assistant's reply to it, which echoes it ("好的，以后避开花生").
 * Tool output of the turn stays: it can hold unrelated data. Logical forget masks spans in both (experience-forget.ts).
 */
function withEchoes(db: Db, recordIds: string[]): string[] {
  const users = selectIn<{ record_id: string }>(db, "SELECT record_id FROM records WHERE source = 'user' AND record_id IN", recordIds).map((r) => r.record_id);
  const echoes = selectIn<{ record_id: string }>(db, ECHOES_SQL("e.source = 'assistant'"), users);
  return [...new Set([...recordIds, ...echoes.map((r) => r.record_id)])];
}

function scrubRetiredAuditText(db: Db, matchesText: MatchesText): void {
  // Item edits store the old and new text as JSON. Decode the images so whitespace and escaped
  // punctuation in the text match the same way as current item fields. Audit metadata stays intact.
  const imageMatches = (image: string | null) => {
    if (image === null) return false;
    const fields = JSON.parse(image) as Record<string, unknown> | null;
    return [fields?.gist, fields?.detail, fields?.condition, fields?.aliases].flat().some(
      (text) => typeof text === 'string' && matchesText(text),
    );
  };
  const matches: { rowid: number; before: boolean; after: boolean }[] = [];
  const edits = db.prepare("SELECT rowid, before, after FROM audit_log WHERE action = 'update' AND (before IS NOT NULL OR after IS NOT NULL)")
    .iterate() as Iterable<{ rowid: number; before: string | null; after: string | null }>;
  for (const edit of edits) {
    const before = imageMatches(edit.before);
    const after = imageMatches(edit.after);
    if (before || after) matches.push({ rowid: edit.rowid, before, after });
  }
  const scrub = db.prepare(
    'UPDATE audit_log SET before = CASE WHEN ? THEN NULL ELSE before END, after = CASE WHEN ? THEN NULL ELSE after END WHERE rowid = ?',
  );
  for (const edit of matches) scrub.run(Number(edit.before), Number(edit.after), edit.rowid);
}

const ROTATION_PREFIX = ' => today: ';
const CONDITION_PREFIX = ' | if: ';

function stripRotationDisplay(line: string): string {
  const start = line.indexOf(ROTATION_PREFIX);
  if (start === -1) return line;
  const valueStart = start + ROTATION_PREFIX.length;
  const value = line.slice(valueStart);
  const positions = [...value.matchAll(/(?:^| )\((?:day|week|[1-9]\d*-day block) [1-9]\d* of [1-9]\d*\)(?= \| if: |$)/g)];
  // Flattened history can contain delimiter lookalikes in user text. Keep ambiguous lines eligible for matching.
  const position = positions[0];
  if (positions.length !== 1 || !position || value.includes(ROTATION_PREFIX)) return line;
  const condition = line.indexOf(CONDITION_PREFIX);
  if (condition !== -1 && condition < valueStart + position.index) return line;
  const label = value.slice(0, position.index);
  // The matcher skips punctuation and whitespace. Keep a boundary between the gist and the label.
  return line.slice(0, start) + (label ? '\0' + label : '') + value.slice(position.index + position[0].length);
}

function stripRotationSyntax(rendered: string, itemIds: string[], ruleIds: Set<string>): string {
  const lines = rendered.split('\n');
  const itemLines: { index: number; kind: string }[] = [];
  let inRecall = false;
  for (const [index, line] of lines.entries()) {
    if (line === '<recalled>' || line === '<memory-private>') inRecall = true;
    if (line === '</recalled>' || line === '</memory-private>') inRecall = false;
    if (!inRecall) continue;
    const heading = /^[ \t]*- #[a-z]\d+ \[([a-z]+)(?:[ ,][^\]\r\n]*)?\] /.exec(line);
    if (heading?.[1]) itemLines.push({ index, kind: heading[1] });
  }

  // Exception headings hide the original kind. Modern injection IDs follow the rendered item order.
  const metadataAligned = itemLines.length === itemIds.length;
  for (const [order, { index, kind }] of itemLines.entries()) {
    if (kind === 'rule' || (kind === 'exception' && metadataAligned && ruleIds.has(itemIds[order]!))) {
      lines[index] = stripRotationDisplay(lines[index]!);
    }
  }
  return lines.join('\n');
}

function renderedContent(rendered: string, itemIds: string[], ruleIds: Set<string>): string {
  // The renderer emits these tags and prefixes. User text cannot emit a framing tag.
  return (rendered.includes(ROTATION_PREFIX) ? stripRotationSyntax(rendered, itemIds, ruleIds) : rendered)
    .replace(/^<\/?(?:memory(?:-private)?|handoff|directives|recalled)(?: now="[^"\r\n]*")?>$/gm, '')
    .replace(/^[ \t]*- (?:#[a-z]\d+ \[[^\]\r\n]*\] |\[counterclaim\] |this session: )/gm, '');
}

/**
 * Drops records and their raw-text copies. Forgetting also drops rendered texts that match the literal
 * sweep. Injections that only used a dropped snapshot keep their row; the caller clears the link.
 */
function dropRawCopies(
  db: Db,
  recordIds: string[],
  taintedItems: Set<string>,
  mode: 'forget' | 'expire',
  matchesText?: MatchesText,
): { injectionsDropped: number; feedbackDropped: number } {
  const recSet = new Set(recordIds);
  const stagingIds = new Set(
    selectIn<{ staging_id: string }>(db, 'SELECT staging_id FROM staging WHERE record_id IN', recordIds).map((r) => r.staging_id),
  );
  const sessions = new Set(
    selectIn<{ session_id: string }>(db, 'SELECT DISTINCT session_id FROM records WHERE record_id IN', recordIds).map((r) => r.session_id),
  );
  const ruleIds = new Set(matchesText
    ? (db.prepare("SELECT item_id FROM items WHERE kind = 'rule'").all() as { item_id: string }[]).map((row) => row.item_id)
    : []);
  const injIds: string[] = [];
  const injections = db.prepare(
    `SELECT injection_id, record_id, item_ids, staging_ids, handoff_from${matchesText ? ', rendered' : ''} FROM injections`,
  ).iterate() as Iterable<{
    injection_id: string;
    record_id: string;
    item_ids: string;
    staging_ids: string;
    handoff_from: string | null;
    rendered?: string;
  }>;
  for (const i of injections) {
    const itemIds = (JSON.parse(i.item_ids) as { item_id: string }[]).map((item) => item.item_id);
    if (
      recSet.has(i.record_id) ||
      (i.handoff_from !== null && sessions.has(i.handoff_from)) ||
      (JSON.parse(i.staging_ids) as string[]).some((s) => stagingIds.has(s)) ||
      itemIds.some((id) => taintedItems.has(id)) ||
      (i.rendered !== undefined && matchesText?.(renderedContent(i.rendered, itemIds, ruleIds)))
    ) injIds.push(i.injection_id);
  }

  // 04 §4.13: user forgetting deletes feedback on a dropped injection (it may quote the forgotten content);
  // retention keeps the feedback and only unlinks it.
  const feedbackDropped = mode === 'forget' ? countIn(db, 'SELECT count(*) n FROM feedback WHERE injection_id IN', injIds) : 0;
  runIn(db, mode === 'forget' ? 'DELETE FROM feedback WHERE injection_id IN' : 'UPDATE feedback SET injection_id = NULL WHERE injection_id IN', injIds);
  runIn(db, 'DELETE FROM injections WHERE injection_id IN', injIds);
  runIn(db, 'DELETE FROM staging WHERE record_id IN', recordIds);
  runIn(db, 'DELETE FROM intake WHERE record_id IN', recordIds);
  // Only closed sessions have a card; an open session's future card must not be born expired (N3).
  runIn(db, 'UPDATE sessions SET handoff = NULL, handoff_expired = 1 WHERE end_ts IS NOT NULL AND session_id IN', [...sessions]);
  runIn(db, 'DELETE FROM records WHERE record_id IN', recordIds);
  clampWatermark(db);
  return { injectionsDropped: injIds.length, feedbackDropped };
}

/**
 * The compile watermarks (the experience compile's and, AG-1c, the agenda pass's) are records rowids. SQLite can hand
 * the highest rowid out again after it is deleted, so a new record could hide below a watermark. Pull each one down
 * to the highest rowid left.
 */
function clampWatermark(db: Db): void {
  const max = (db.prepare('SELECT coalesce(max(rowid), 0) m FROM records').get() as { m: number }).m;
  for (const flag of ['compiled_through_rowid', 'agenda_through_rowid']) {
    const mark = Number(getFlag(db, flag) ?? 0);
    if (mark && max < mark) setFlag(db, flag, String(max));
  }
}

const CHUNK = 500;

function selectIn<T>(db: Db, sqlPrefix: string, ids: string[]): T[] {
  const out: T[] = [];
  for (let i = 0; i < ids.length; i += CHUNK) {
    const part = ids.slice(i, i + CHUNK);
    out.push(...(db.prepare(`${sqlPrefix} (${part.map(() => '?').join(',')})`).all(...part) as T[]));
  }
  return out;
}

function countIn(db: Db, sqlPrefix: string, ids: string[]): number {
  return selectIn<{ n: number }>(db, sqlPrefix, ids).reduce((a, r) => a + r.n, 0);
}

function runIn(db: Db, sqlPrefix: string, ids: string[]): void {
  for (let i = 0; i < ids.length; i += CHUNK) {
    const part = ids.slice(i, i + CHUNK);
    db.prepare(`${sqlPrefix} (${part.map(() => '?').join(',')})`).run(...part);
  }
}

function existing(db: Db, table: string, col: string, ids: string[]): string[] {
  return selectIn<Record<string, string>>(db, `SELECT ${col} FROM ${table} WHERE ${col} IN`, [...new Set(ids)]).map((r) => r[col]!);
}

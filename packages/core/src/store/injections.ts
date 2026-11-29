import { type Db, newId, nowTs } from './db.ts';
import { currentTick } from './records.ts';
import { redact } from '../capture/redact.ts';

// ---- profile snapshots (04 §4.10) ----

export function saveSnapshot(db: Db, content: string, itemIds: string[], tokenEstimate: number): string {
  const id = newId('snap');
  db.prepare('INSERT INTO profile_snapshots (snapshot_id, created_ts, content, token_estimate, item_ids) VALUES (?, ?, ?, ?, ?)').run(
    id,
    nowTs(),
    redact(content).text, // defense in depth (06 §6.2)
    tokenEstimate,
    JSON.stringify(itemIds),
  );
  return id;
}

export function latestSnapshot(db: Db): { snapshot_id: string; content: string; item_ids: string[] } | undefined {
  const r = db.prepare('SELECT snapshot_id, content, item_ids FROM profile_snapshots ORDER BY created_ts DESC, rowid DESC LIMIT 1').get() as
    | { snapshot_id: string; content: string; item_ids: string }
    | undefined;
  return r && { snapshot_id: r.snapshot_id, content: r.content, item_ids: JSON.parse(r.item_ids) as string[] };
}

// ---- injection log & feedback (04 §4.13) ----

export interface InjectedItem {
  item_id: string;
  score: number;
  /** Set for items rendered in <memory-private>. */
  visibility?: 'private';
  /** Set for a sibling (M-fix-15): `sibling of <item_id>`. */
  via?: string;
  /** AG-2: a timeline row shown in <agenda>. */
  agenda?: true;
}

export interface LogInjectionInput {
  session_id: string;
  record_id: string;
  snapshot_id?: string;
  rendered: string;
  /** Staging directives rendered into <directives> this turn (04 §4.13). */
  staging_ids?: string[];
  /** Logical session whose handoff card was rendered into <handoff> this turn. */
  handoff_from?: string;
  items: InjectedItem[];
  token_estimate: number;
}

export function logInjection(db: Db, input: LogInjectionInput): string {
  // Forgetting finds copies of staging directives and handoff cards only through these columns (N5).
  // Tags inside user content are neutralised by the renderer, so a literal tag here is a real block.
  if (input.rendered.includes('<handoff>') && !input.handoff_from) {
    throw new Error('rendered block contains <handoff> but handoff_from is missing');
  }
  if (input.rendered.includes('<directives>') && !(input.staging_ids?.length)) {
    throw new Error('rendered block contains <directives> but staging_ids is empty');
  }
  const id = newId('inj');
  db.prepare(
    `INSERT INTO injections (injection_id, session_id, record_id, snapshot_id, rendered, staging_ids, handoff_from, item_ids, token_estimate)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    input.session_id,
    input.record_id,
    input.snapshot_id ?? null,
    redact(input.rendered).text,
    JSON.stringify(input.staging_ids ?? []),
    input.handoff_from ?? null,
    JSON.stringify(input.items),
    input.token_estimate,
  );
  return id;
}

export type FeedbackKind = 'forgot' | 'wrong' | 'should_not_mention' | 'persona_drift' | 'other';

/** One-line feedback; links to the latest injection of the session unless one is given. */
export function recordFeedback(
  db: Db,
  input: { session_id: string; text: string; kind?: FeedbackKind; injection_id?: string; ts?: number },
): { feedback_id: string; injection_id: string | null } {
  const injectionId =
    input.injection_id ??
    (
      db
        .prepare(
          `SELECT i.injection_id FROM injections i JOIN records r ON r.record_id = i.record_id
           WHERE i.session_id = ? ORDER BY r.tick DESC, i.rowid DESC LIMIT 1`,
        )
        .get(input.session_id) as { injection_id: string } | undefined
    )?.injection_id ??
    null;
  const id = newId('fb');
  db.prepare('INSERT INTO feedback (feedback_id, ts, session_id, injection_id, kind, text) VALUES (?, ?, ?, ?, ?, ?)').run(
    id,
    input.ts ?? nowTs(),
    input.session_id,
    injectionId,
    input.kind ?? null,
    input.text,
  );
  return { feedback_id: id, injection_id: injectionId };
}

/** Rolling cleanup by interaction ticks; injections linked to feedback are kept. Returns rows removed. */
export function pruneInjections(db: Db, retentionTicks: number): number {
  const cutoff = currentTick(db) - retentionTicks;
  const r = db
    .prepare(
      `DELETE FROM injections WHERE injection_id IN (
         SELECT i.injection_id FROM injections i JOIN records r ON r.record_id = i.record_id
         WHERE r.tick <= ? AND NOT EXISTS (SELECT 1 FROM feedback f WHERE f.injection_id = i.injection_id))`,
    )
    .run(cutoff);
  return Number(r.changes);
}

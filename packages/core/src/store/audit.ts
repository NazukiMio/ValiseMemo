import { type Db, nowTs } from './db.ts';

export type Actor = 'user' | 'compiler' | 'assistant';

export interface AuditRow {
  ts: number;
  actor: Actor;
  action: string;
  target: string;
  before: string | null;
  after: string | null;
}

/**
 * Extra fields written into every audit row's `after`, for a test hook that must be visible in the log
 * (the service daemon sets `test_clock_offset_seconds` when a test entry starts it with a non-zero clock offset).
 */
let annotation: Record<string, unknown> | null = null;

export function setAuditAnnotation(extra: Record<string, unknown> | null): void {
  annotation = extra && Object.keys(extra).length ? { ...extra } : null;
}

export function audit(db: Db, actor: Actor, action: string, target: string, before?: unknown, after?: unknown): void {
  if (annotation) {
    after = after !== null && typeof after === 'object' && !Array.isArray(after)
      ? { ...(after as Record<string, unknown>), ...annotation }
      : { ...(after === undefined ? {} : { value: after }), ...annotation };
  }
  db.prepare('INSERT INTO audit_log (ts, actor, action, target, before, after) VALUES (?, ?, ?, ?, ?, ?)').run(
    nowTs(),
    actor,
    action,
    target,
    before === undefined ? null : JSON.stringify(before),
    after === undefined ? null : JSON.stringify(after),
  );
}

export function auditFor(db: Db, target: string): AuditRow[] {
  return db.prepare('SELECT * FROM audit_log WHERE target = ? ORDER BY rowid').all(target) as unknown as AuditRow[];
}

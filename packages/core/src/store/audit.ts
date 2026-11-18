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

export function audit(db: Db, actor: Actor, action: string, target: string, before?: unknown, after?: unknown): void {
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

// Stored roles and policy groups (custom roles, §11.3). Built-ins (owner, main) are code in iam/builtin.ts and never
// rows. Every write runs the §11.6 checks first and leaves one audit row with names only, never item content.
// First version: only the owner writes (the CLI exposes list and simulate only); agent-side writes are reachable
// with `agentIam: true` in tests.

import { audit, type Actor } from '../store/audit.ts';
import { nowTs, tx, type Db } from '../store/db.ts';
import { BUILTIN_GROUPS, BUILTIN_PRINCIPALS, MAIN, OWNER } from './builtin.ts';
import { checkAssume, checkGroupGrant, checkNotSelf, type BoundaryOptions } from './boundary.ts';
import { validateGroup, type PolicyGroup, type Principal } from './policy.ts';

export class IamError extends Error {
  override name = 'IamError';
  readonly errors: string[];
  constructor(errors: string[]) { super(errors.join('; ')); this.errors = errors; }
}

const actorOf = (p: Principal): Actor => (p.kind === 'owner' ? 'user' : 'assistant');

function record(db: Db, writer: Principal, action: string, target: string, after: Record<string, unknown>): void {
  audit(db, actorOf(writer), action, `iam:${target}`, undefined, { by: writer.id, ...after });
}

export function storedGroup(db: Db, name: string): PolicyGroup | null {
  const row = db.prepare('SELECT body FROM iam_policy_groups WHERE name = ?').get(name) as { body: string } | undefined;
  return row ? (JSON.parse(row.body) as PolicyGroup) : null;
}

/** A principal by id: the built-ins, or a stored role with its attached groups. Unknown ids read nothing. */
export function principalFor(db: Db, id: string): Principal {
  const builtin = BUILTIN_PRINCIPALS.find((p) => p.id === id);
  if (builtin) return builtin;
  const role = db.prepare('SELECT name FROM iam_roles WHERE name = ?').get(id);
  if (!role) return { id, kind: 'role', groups: [] };
  const names = (db.prepare('SELECT policy FROM iam_role_policies WHERE role = ? ORDER BY policy').all(id) as { policy: string }[]).map((r) => r.policy);
  return { id, kind: 'role', groups: names.map((n) => storedGroup(db, n)).filter((g): g is PolicyGroup => !!g) };
}

export interface IamListing {
  builtin: { principal: string; kind: string; groups: string[] }[];
  roles: { name: string; created_by: string; policies: string[] }[];
  groups: { name: string; created_by: string; statements: number; builtin: boolean }[];
}

export function listIam(db: Db): IamListing {
  const roles = (db.prepare('SELECT name, created_by FROM iam_roles ORDER BY name').all() as { name: string; created_by: string }[])
    .map((r) => ({ ...r, policies: (db.prepare('SELECT policy FROM iam_role_policies WHERE role = ? ORDER BY policy').all(r.name) as { policy: string }[]).map((x) => x.policy) }));
  const stored = (db.prepare('SELECT name, created_by, body FROM iam_policy_groups ORDER BY name').all() as { name: string; created_by: string; body: string }[])
    .map((g) => ({ name: g.name, created_by: g.created_by, statements: (JSON.parse(g.body) as PolicyGroup).statements.length, builtin: false }));
  return {
    builtin: BUILTIN_PRINCIPALS.map((p) => ({ principal: p.id, kind: p.kind, groups: p.groups.map((g) => g.name) })),
    roles,
    groups: [...BUILTIN_GROUPS.map((g) => ({ name: g.name, created_by: 'builtin', statements: g.statements.length, builtin: true })), ...stored],
  };
}

const reserved = (name: string) => BUILTIN_PRINCIPALS.some((p) => p.id === name) || BUILTIN_GROUPS.some((g) => g.name === name);

export function createRole(db: Db, writer: Principal, name: string, opts: BoundaryOptions = {}): void {
  const errors = [...checkGroupGrant(writer, { name: 'empty', statements: [] }, opts)];
  if (!/^[a-z][a-z0-9-]{0,63}$/.test(name) || reserved(name)) errors.push(`role name ${JSON.stringify(name)}: lowercase, not a built-in`);
  if (errors.length) throw new IamError(errors);
  tx(db, () => {
    if (db.prepare('SELECT 1 FROM iam_roles WHERE name = ?').get(name)) throw new IamError([`role ${name} exists`]);
    db.prepare('INSERT INTO iam_roles (name, created_by, created_ts) VALUES (?, ?, ?)').run(name, writer.id, nowTs());
    record(db, writer, 'iam_create_role', name, { role: name });
  });
}

export function createGroup(db: Db, writer: Principal, group: PolicyGroup, opts: BoundaryOptions = {}): void {
  const errors = [...validateGroup(group), ...checkGroupGrant(writer, group, opts)];
  if (reserved(group.name)) errors.push(`group name ${group.name} is a built-in`);
  if (errors.length) throw new IamError(errors);
  tx(db, () => {
    if (db.prepare('SELECT 1 FROM iam_policy_groups WHERE name = ?').get(group.name)) throw new IamError([`group ${group.name} exists`]);
    db.prepare('INSERT INTO iam_policy_groups (name, body, created_by, created_ts) VALUES (?, ?, ?, ?)').run(group.name, JSON.stringify(group), writer.id, nowTs());
    record(db, writer, 'iam_create_group', group.name, { group: group.name, statements: group.statements.length });
  });
}

export function attachGroup(db: Db, writer: Principal, role: string, groupName: string, opts: BoundaryOptions = {}): void {
  const group = storedGroup(db, groupName);
  const errors = [...checkNotSelf(writer, role)];
  if (!group) errors.push(`group ${groupName} not found`);
  if (!db.prepare('SELECT 1 FROM iam_roles WHERE name = ?').get(role)) errors.push(`role ${role} not found`);
  if (group) errors.push(...checkGroupGrant(writer, group, opts));
  if (errors.length) throw new IamError(errors);
  tx(db, () => {
    db.prepare('INSERT OR IGNORE INTO iam_role_policies (role, policy, attached_by, attached_ts) VALUES (?, ?, ?, ?)').run(role, groupName, writer.id, nowTs());
    record(db, writer, 'iam_attach', role, { role, group: groupName });
  });
}

export function detachGroup(db: Db, writer: Principal, role: string, groupName: string, opts: BoundaryOptions = {}): void {
  const errors = [...checkNotSelf(writer, role), ...checkGroupGrant(writer, { name: 'empty', statements: [] }, opts)];
  if (errors.length) throw new IamError(errors);
  tx(db, () => {
    db.prepare('DELETE FROM iam_role_policies WHERE role = ? AND policy = ?').run(role, groupName);
    record(db, writer, 'iam_detach', role, { role, group: groupName });
  });
}

export function deleteRole(db: Db, writer: Principal, role: string, opts: BoundaryOptions = {}): void {
  const errors = [...checkNotSelf(writer, role), ...checkGroupGrant(writer, { name: 'empty', statements: [] }, opts)];
  if (errors.length) throw new IamError(errors);
  tx(db, () => {
    db.prepare('DELETE FROM iam_roles WHERE name = ?').run(role);
    record(db, writer, 'iam_delete_role', role, { role });
  });
}

/** §11.6 rule 6: the owner removes every role and group one principal created, in one step. */
export function revokeAllBy(db: Db, writer: Principal, creator: string): { roles: number; groups: number } {
  if (writer.kind !== 'owner') throw new IamError(['owner-only: revoke']);
  return tx(db, () => {
    const roles = Number(db.prepare('DELETE FROM iam_roles WHERE created_by = ?').run(creator).changes);
    const groups = Number(db.prepare('DELETE FROM iam_policy_groups WHERE created_by = ?').run(creator).changes);
    record(db, writer, 'iam_revoke_all', creator, { creator, roles, groups });
    return { roles, groups };
  });
}

/** §11.6 rule 3, for the later SET ROLE task: may `approver` switch a session into `role`? */
export function assumeErrors(db: Db, approver: Principal, role: string): string[] {
  const row = db.prepare('SELECT name, created_by FROM iam_roles WHERE name = ?').get(role) as { name: string; created_by: string } | undefined;
  if (!row) return [`role ${role} not found`];
  return checkAssume(approver, row);
}

export { MAIN, OWNER };

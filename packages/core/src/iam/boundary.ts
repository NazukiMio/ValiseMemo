// §11.6 anti-escalation, as pure checks over policy groups. The store (iam/store.ts) runs them before any IAM write.
//
// 1. Permission boundary: every allow a non-owner writes must be covered by the writer's own expanded rights
//    (concrete action × resource condition × context condition × view), and must not overlap any of the writer's
//    denies. Judged on expanded rights, never on names.
// 2. No self-modification: a principal cannot change, attach to, detach from or delete its own role.
// 3. No self-assume: a role switch is approved by the owner only (§11.7 is a later task; the check is here).
// 4. No grant option: a non-owner never grants iam:* through a wildcard; an explicit iam:* action passes only when
//    the writer holds it (rule 1).
// 5. High-risk actions are never granted by a non-owner (HIGH_RISK_ACTIONS, and memory:Relabel unless the statement
//    limits it to `relabel: tighten`).
// 6. Audit: the store writes one content-free audit row per create, attach, detach and delete.
// 7. Simulator: iam/policy.ts simulate().
// First version (user decision v2.2): only the owner creates roles or attaches policies. Agent-side writes exist
// behind `agentIam: true` for tests and are not exposed by any CLI or MCP tool.

import { HIGH_RISK_ACTIONS } from './builtin.ts';
import { ACTIONS, actionMatches, VIEW_RANK, type ContextCondition, type PolicyGroup, type Principal, type Statement } from './policy.ts';

export interface BoundaryOptions {
  /** Allow agent-side IAM writes (tests only in the first version). */
  agentIam?: boolean;
}

const many = <T>(v: T | readonly T[] | undefined): readonly T[] | undefined => (v === undefined ? undefined : Array.isArray(v) ? v : [v as T]);

/** Concrete actions a statement's patterns cover. */
export function expandActions(patterns: readonly string[]): string[] {
  return ACTIONS.filter((a) => patterns.some((p) => actionMatches(p, a)));
}

/** Is every value `inner` allows also allowed by `outer`, key by key? An absent key in `outer` allows anything. */
function condCovers(outer: Record<string, unknown> | undefined, inner: Record<string, unknown> | undefined): boolean {
  for (const [k, ov] of Object.entries(outer ?? {})) {
    if (ov === undefined) continue;
    const iv = (inner ?? {})[k];
    if (iv === undefined) return false; // inner is wider on this key
    if (typeof ov === 'boolean') { if (iv !== ov) return false; continue; }
    const o = many(ov as unknown)!; const i = many(iv as unknown)!;
    if (!i.every((x) => o.includes(x))) return false;
  }
  return true;
}

/** Could some read match both conditions? Keys only one side constrains always overlap. */
function condOverlaps(a: Record<string, unknown> | undefined, b: Record<string, unknown> | undefined): boolean {
  for (const [k, av] of Object.entries(a ?? {})) {
    const bv = (b ?? {})[k];
    if (av === undefined || bv === undefined) continue;
    if (typeof av === 'boolean' || typeof bv === 'boolean') { if (av !== bv) return false; continue; }
    const x = many(av as unknown)!; const y = many(bv as unknown)!;
    if (!x.some((v) => y.includes(v))) return false;
  }
  return true;
}

const res = (s: Statement) => s.resource as Record<string, unknown> | undefined;
const ctx = (s: Statement) => s.context as Record<string, unknown> | undefined;

/** Rule 1: is this allow covered by the holder's rights for every concrete action it names, with no deny in the way? */
export function withinBoundary(holder: Principal, s: Statement): boolean {
  if (s.effect !== 'allow') return true; // a deny only narrows
  const view = VIEW_RANK[s.view ?? 'full'];
  const all = holder.groups.flatMap((g) => g.statements);
  for (const action of expandActions(s.actions)) {
    const covered = all.some((t) => t.effect === 'allow' && t.actions.some((p) => actionMatches(p, action)) &&
      condCovers(res(t), res(s)) && condCovers(ctx(t), ctx(s)) && VIEW_RANK[t.view ?? 'full'] >= view);
    if (!covered) return false;
    const denied = all.some((d) => d.effect === 'deny' && d.actions.some((p) => actionMatches(p, action)) &&
      condOverlaps(res(d), res(s)) && condOverlaps(ctx(d), ctx(s)));
    if (denied) return false;
  }
  return true;
}

/** Rule 5: a statement that grants a high-risk action (or a loosening relabel). */
export function grantsHighRisk(s: Statement): string | null {
  if (s.effect !== 'allow') return null;
  for (const a of HIGH_RISK_ACTIONS) if (s.actions.some((p) => actionMatches(p, a))) return a;
  if (s.actions.some((p) => actionMatches(p, 'memory:Relabel'))) {
    const r = many((s.context as ContextCondition | undefined)?.relabel);
    if (!r || r.length !== 1 || r[0] !== 'tighten') return 'memory:Relabel (loosen)';
  }
  return null;
}

/** Rule 4: an iam:* action granted through a wildcard. */
export function wildcardIam(s: Statement): boolean {
  return s.effect === 'allow' && s.actions.some((p) => (p === '*' || p === 'iam:*'));
}

/** Errors for `writer` creating or attaching `group` (rules 1, 4, 5 and the owner-only first version). */
export function checkGroupGrant(writer: Principal, group: PolicyGroup, opts: BoundaryOptions = {}): string[] {
  if (writer.kind === 'owner') return [];
  if (!opts.agentIam) return ['owner-only: only the owner creates roles or attaches policies in this version'];
  const errors: string[] = [];
  for (const s of group.statements) {
    const risk = grantsHighRisk(s);
    if (risk) errors.push(`${s.sid}: high-risk action ${risk} cannot be granted by ${writer.id}`);
    if (wildcardIam(s)) errors.push(`${s.sid}: iam actions must be named explicitly`);
    if (!withinBoundary(writer, s)) errors.push(`${s.sid}: exceeds ${writer.id}'s own rights`);
  }
  return errors;
}

/** Rule 2: a principal never changes its own role. */
export function checkNotSelf(writer: Principal, role: string): string[] {
  return writer.kind !== 'owner' && writer.id === role ? [`self-modification: ${writer.id} cannot change its own role`] : [];
}

/** Rule 3: only the owner approves a switch into a role; a creator never assumes what it created. */
export function checkAssume(approver: Principal, role: { name: string; created_by: string }): string[] {
  if (approver.kind === 'owner') return [];
  return [approver.id === role.created_by ? `self-assume: ${approver.id} created ${role.name}` : 'owner-only: role switches are approved by the owner'];
}


// Memory IAM policy engine (docs/11_memory_iam.md §11.4–§11.6, IAM-1 milestone A).
//
// One decision function for every read path: `evaluate(principal, action, item, ctx)`. Rules follow cloud IAM:
// default deny, an explicit deny beats any allow, a principal's rights are the union of its policy groups minus every
// deny. Statements condition on item fields (category, visibility, kind, subject, namespace) and on context keys the
// caller computes where it always has (the topic test, the owner-task proof, the turn frame, the model location).
// Those tests stay in recall and the experience paths; only the decision lives here.
//
// Views: an allow may carry `full`, `summary` or `exists`. Items carry no summary or exists text yet (it is to be
// written at compile time, §11.5), so a non-full view always falls back to deny with reason `view-unavailable`.
//
// `subject` now lives on `items` ('user' or 'person:<person_id>', docs/10); `namespace` remains `main` until §11.13 step 5.

import type { ItemRow } from '../store/items.ts';
import { privacyClass, type Level, type PrivacyOverrides } from './level.ts';

export const ACTIONS = [
  'memory:Read', 'memory:Write', 'memory:Recommend', 'memory:Forget', 'memory:BulkForget', 'memory:Relabel',
  'memory:Unseal', 'memory:Export',
  'iam:CreateRole', 'iam:DeleteRole', 'iam:AttachRolePolicy', 'iam:DetachRolePolicy', 'iam:AssumeRole',
  'egress:Cloud', 'audit:Read', 'audit:Write',
] as const;
export type Action = (typeof ACTIONS)[number];

/** Where a read happens. Each read path names itself, so a policy can allow a surface and not another. */
export const SURFACES = [
  'profile', 'standing', 'turn', 'sibling', 'history', 'tool', 'mcp', 'lookup', 'vector-doc', 'forget-preview', 'inspect', 'care',
] as const;
export type Surface = (typeof SURFACES)[number];

export type View = 'full' | 'summary' | 'exists';
export const VIEW_RANK: Readonly<Record<View, number>> = { exists: 1, summary: 2, full: 3 };

/** `proved`: an authorised owner task (experience channel); `unproved`: that channel, no proof; `none`: no such channel. */
export type OwnerProof = 'proved' | 'unproved' | 'none';

/** What the caller knows about this read. Absent booleans are false; absent ownerProof is `none`. */
export interface EvalContext {
  surface: Surface;
  /** The item matches the turn's topic (lexical, or semantic at the item's threshold). */
  topical?: boolean;
  ownerProof?: OwnerProof;
  /** The turn's frame is about another person, asks general information, or is a writing sample. */
  frameBlocks?: boolean;
  /** privacy_mode strict and a non-local model. */
  strictCloud?: boolean;
  /** The model this read feeds is local. */
  local?: boolean;
  /** The item's evidence carries a private or sensitive mark (store/experience.ts experienceHasMarkedSource). */
  markedSource?: boolean;
  /** memory:Relabel only: whether the change tightens or loosens. */
  relabel?: 'tighten' | 'loosen';
  /** The user's explicit per-category privacy settings, for the item's level (iam/level.ts). */
  privacy?: PrivacyOverrides;
}

type OneOrMany<T> = T | readonly T[];

export interface ResourceCondition {
  category?: OneOrMany<string | null>;
  visibility?: OneOrMany<string>;
  kind?: OneOrMany<string>;
  subject?: OneOrMany<string>;
  namespace?: OneOrMany<string>;
  /** The item's sensitivity level c1–c4 (docs/11 §11.15), computed by `privacyClass`, never stored. */
  level?: OneOrMany<Level>;
}

export interface ContextCondition {
  surface?: OneOrMany<Surface>;
  topical?: boolean;
  ownerProof?: OneOrMany<OwnerProof>;
  frameBlocks?: boolean;
  strictCloud?: boolean;
  local?: boolean;
  markedSource?: boolean;
  relabel?: OneOrMany<'tighten' | 'loosen'>;
}

export interface Statement {
  sid: string;
  effect: 'allow' | 'deny';
  /** Action names; `*` and `<service>:*` wildcards match by prefix. */
  actions: readonly string[];
  resource?: ResourceCondition;
  context?: ContextCondition;
  /** allow only; default full. */
  view?: View;
}

export interface PolicyGroup {
  name: string;
  statements: readonly Statement[];
}

export type PrincipalKind = 'owner' | 'admin' | 'role';

export interface Principal {
  /** `owner`, `main`, or a role name. */
  id: string;
  kind: PrincipalKind;
  groups: readonly PolicyGroup[];
}

/** The item fields policies can read. `category` is null for items written before IAM-1. */
export type PolicyItem = Pick<ItemRow, 'item_id' | 'visibility' | 'kind'> & { category?: string | null; subject?: string; namespace?: string };

export interface Decision {
  allow: boolean;
  view: View | null;
  /** `group/sid` of the statement that decided, or null for the default deny. */
  statement: string | null;
  reason: 'allow' | 'explicit-deny' | 'default-deny' | 'view-unavailable';
}

export const DEFAULT_SUBJECT = 'user';
export const DEFAULT_NAMESPACE = 'main';

const many = <T>(v: OneOrMany<T>): readonly T[] => (Array.isArray(v) ? v : [v as T]);

export function actionMatches(pattern: string, action: string): boolean {
  if (pattern === '*') return true;
  if (pattern.endsWith(':*')) return action.startsWith(pattern.slice(0, -1));
  return pattern === action;
}

function resourceMatches(cond: ResourceCondition | undefined, item: PolicyItem, privacy?: PrivacyOverrides): boolean {
  if (!cond) return true;
  const rawSubject = item.subject ?? DEFAULT_SUBJECT;
  const fields: Record<keyof ResourceCondition, string | null> = {
    level: cond.level === undefined ? null : privacyClass(item, privacy),
    category: item.category ?? null,
    visibility: item.visibility,
    kind: item.kind,
    subject: rawSubject === 'self' ? DEFAULT_SUBJECT : rawSubject,
    namespace: item.namespace ?? DEFAULT_NAMESPACE,
  };
  for (const key of Object.keys(cond) as (keyof ResourceCondition)[]) {
    const want = cond[key];
    if (want === undefined) continue;
    if (!many(want as OneOrMany<string | null>).includes(fields[key])) return false;
  }
  return true;
}

function contextValue(ctx: EvalContext, key: keyof ContextCondition): unknown {
  switch (key) {
    case 'surface': return ctx.surface;
    case 'ownerProof': return ctx.ownerProof ?? 'none';
    case 'relabel': return ctx.relabel;
    default: return ctx[key] ?? false;
  }
}

function contextMatches(cond: ContextCondition | undefined, ctx: EvalContext): boolean {
  if (!cond) return true;
  for (const key of Object.keys(cond) as (keyof ContextCondition)[]) {
    const want = cond[key];
    if (want === undefined) continue;
    const have = contextValue(ctx, key);
    if (typeof want === 'boolean') { if (have !== want) return false; } else if (!many(want as OneOrMany<string>).includes(have as string)) return false;
  }
  return true;
}

export function statementMatches(s: Statement, action: string, item: PolicyItem, ctx: EvalContext): boolean {
  return s.actions.some((a) => actionMatches(a, action)) && resourceMatches(s.resource, item, ctx.privacy) && contextMatches(s.context, ctx);
}

/**
 * Text of a non-full view. None is stored yet (§11.5: written at compile time), so every non-full view falls back
 * to deny. Kept as a function so the fallback is one place.
 */
export function viewText(_item: PolicyItem, view: View): string | null {
  return view === 'full' ? '' : null;
}

/** The decision for one action on one item. Default deny; an explicit deny beats any allow; the widest allowed view wins. */
export function evaluate(principal: Principal, action: string, item: PolicyItem, ctx: EvalContext): Decision {
  let best: { view: View; statement: string } | null = null;
  for (const g of principal.groups) {
    for (const s of g.statements) {
      if (!statementMatches(s, action, item, ctx)) continue;
      if (s.effect === 'deny') return { allow: false, view: null, statement: `${g.name}/${s.sid}`, reason: 'explicit-deny' };
      const view = s.view ?? 'full';
      if (!best || VIEW_RANK[view] > VIEW_RANK[best.view]) best = { view, statement: `${g.name}/${s.sid}` };
    }
  }
  if (!best) return { allow: false, view: null, statement: null, reason: 'default-deny' };
  if (viewText(item, best.view) === null) return { allow: false, view: null, statement: best.statement, reason: 'view-unavailable' };
  return { allow: true, view: best.view, statement: best.statement, reason: 'allow' };
}

/** Shorthand used by the read paths: may `principal` read `item` in full on this surface? */
export function canRead(principal: Principal, item: PolicyItem, ctx: EvalContext): boolean {
  const d = evaluate(principal, 'memory:Read', item, ctx);
  return d.allow && d.view === 'full';
}

export interface SimulationRow {
  statement: string;
  effect: 'allow' | 'deny';
  view: View | null;
}

/** §11.6 rule 7: the decision plus every statement that matched, in group order. */
export function simulate(principal: Principal, action: string, item: PolicyItem, ctx: EvalContext): { decision: Decision; matched: SimulationRow[] } {
  const matched: SimulationRow[] = [];
  for (const g of principal.groups) {
    for (const s of g.statements) {
      if (statementMatches(s, action, item, ctx)) matched.push({ statement: `${g.name}/${s.sid}`, effect: s.effect, view: s.effect === 'allow' ? s.view ?? 'full' : null });
    }
  }
  return { decision: evaluate(principal, action, item, ctx), matched };
}

/** Structural validation of a policy group (unknown actions, surfaces, keys or views are errors). */
export function validateGroup(g: PolicyGroup): string[] {
  const errors: string[] = [];
  if (!g || typeof g.name !== 'string' || !/^[a-z][a-z0-9-]{0,63}$/.test(g.name)) errors.push('name: lowercase letters, digits and dashes');
  if (!Array.isArray(g?.statements)) return [...errors, 'statements: array'];
  const sids = new Set<string>();
  for (const [i, s] of g.statements.entries()) {
    const w = `statements[${i}]`;
    if (typeof s.sid !== 'string' || !s.sid || sids.has(s.sid)) errors.push(`${w}.sid: unique string`);
    sids.add(s.sid);
    if (s.effect !== 'allow' && s.effect !== 'deny') errors.push(`${w}.effect: allow or deny`);
    if (!Array.isArray(s.actions) || !s.actions.length) errors.push(`${w}.actions: non-empty array`);
    for (const a of s.actions ?? []) {
      if (a !== '*' && !(a.endsWith(':*') && ACTIONS.some((x) => x.startsWith(a.slice(0, -1)))) && !(ACTIONS as readonly string[]).includes(a)) errors.push(`${w}.actions: unknown ${a}`);
    }
    for (const k of Object.keys(s.resource ?? {})) if (!['category', 'visibility', 'kind', 'subject', 'namespace', 'level'].includes(k)) errors.push(`${w}.resource: unknown key ${k}`);
    for (const k of Object.keys(s.context ?? {})) if (!['surface', 'topical', 'ownerProof', 'frameBlocks', 'strictCloud', 'local', 'markedSource', 'relabel'].includes(k)) errors.push(`${w}.context: unknown key ${k}`);
    for (const v of s.context?.surface ? many(s.context.surface) : []) if (!(SURFACES as readonly string[]).includes(v)) errors.push(`${w}.context.surface: unknown ${v}`);
    if (s.view !== undefined && (s.effect !== 'allow' || !(s.view in VIEW_RANK))) errors.push(`${w}.view: full, summary or exists on an allow`);
  }
  return errors;
}

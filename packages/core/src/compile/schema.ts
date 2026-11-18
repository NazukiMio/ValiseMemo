// Validators for compile model replies (08 §8.3: model output must be checkable). Hand-written, no deps.
// A reply that does not validate throws SchemaError; compile treats that as a failed run.

import { GIST_MAX_CHARS, KINDS, type Kind, type Partition } from '../store/items.ts';

export class SchemaError extends Error {
  override name = 'SchemaError';
}

const PARTITIONS: readonly Partition[] = ['user', 'relation', 'self', 'procedural'];
/** Kinds compile may create in M2-min; commitment and rule belong to later M2 work. */
export const MIN_KINDS: readonly Kind[] = KINDS.filter((k) => k !== 'commitment' && k !== 'rule');

export interface Candidate {
  partition: Partition;
  kind: Kind;
  gist: string;
  detail: string | null;
  condition: string | null;
  importance: 1 | 2 | 3 | 4;
  evidence: string[];
  source: 'user_stated' | 'assistant_inferred';
  negative: boolean;
  assistant_action_claim: boolean;
  sensitive: boolean;
}

export type Relation = 'duplicate' | 'supplement' | 'time_update' | 'exception' | 'unsure' | 'unrelated';
export interface MergeDecision {
  relation: Relation;
  target: string | null;
  gist: string | null;
  detail: string | null;
  condition: string | null;
}

function obj(v: unknown, where: string): Record<string, unknown> {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new SchemaError(`${where}: expected an object`);
  return v as Record<string, unknown>;
}
function str(v: unknown, where: string, max?: number): string {
  if (typeof v !== 'string' || !v.trim()) throw new SchemaError(`${where}: expected a non-empty string`);
  if (max !== undefined && [...v].length > max) throw new SchemaError(`${where}: longer than ${max} chars`);
  return v.trim();
}
function optStr(v: unknown, where: string, max?: number): string | null {
  return v === null || v === undefined || v === '' ? null : str(v, where, max);
}
function bool(v: unknown, where: string): boolean {
  if (v === undefined) return false;
  if (typeof v !== 'boolean') throw new SchemaError(`${where}: expected a boolean`);
  return v;
}
function oneOf<T extends string>(v: unknown, allowed: readonly T[], where: string): T {
  if (typeof v !== 'string' || !allowed.includes(v as T)) throw new SchemaError(`${where}: not one of ${allowed.join('|')}`);
  return v as T;
}

/** Extraction reply. Candidates with an out-of-scope kind are dropped, not fatal. */
export function parseExtract(reply: unknown, knownRecords: ReadonlySet<string>): Candidate[] {
  const r = obj(reply, 'extract');
  if (!Array.isArray(r.candidates)) throw new SchemaError('extract.candidates: expected an array');
  const out: Candidate[] = [];
  r.candidates.forEach((c0, i) => {
    const w = `extract.candidates[${i}]`;
    const c = obj(c0, w);
    const kind = oneOf(c.kind, KINDS, `${w}.kind`);
    if (!MIN_KINDS.includes(kind)) return;
    if (!Array.isArray(c.evidence) || c.evidence.length === 0) throw new SchemaError(`${w}.evidence: expected record ids`);
    const evidence = c.evidence.map((e, j) => str(e, `${w}.evidence[${j}]`));
    for (const e of evidence) if (!knownRecords.has(e)) throw new SchemaError(`${w}.evidence: unknown record ${e}`);
    const importance = c.importance ?? 2;
    if (![1, 2, 3, 4].includes(importance as number)) throw new SchemaError(`${w}.importance: expected 1-4`);
    out.push({
      partition: oneOf(c.partition, PARTITIONS, `${w}.partition`),
      kind,
      gist: str(c.gist, `${w}.gist`, GIST_MAX_CHARS),
      detail: optStr(c.detail, `${w}.detail`),
      condition: optStr(c.condition, `${w}.condition`),
      importance: importance as 1 | 2 | 3 | 4,
      evidence: [...new Set(evidence)],
      source: oneOf(c.source, ['user_stated', 'assistant_inferred'] as const, `${w}.source`),
      negative: bool(c.negative, `${w}.negative`),
      assistant_action_claim: bool(c.assistant_action_claim, `${w}.assistant_action_claim`),
      sensitive: bool(c.sensitive, `${w}.sensitive`),
    });
  });
  return out;
}

export function parseMerge(reply: unknown, knownItems: ReadonlySet<string>): MergeDecision {
  const r = obj(reply, 'merge');
  const relation = oneOf(r.relation, ['duplicate', 'supplement', 'time_update', 'exception', 'unsure', 'unrelated'] as const, 'merge.relation');
  const target = optStr(r.target, 'merge.target');
  if (relation !== 'unrelated') {
    if (!target) throw new SchemaError(`merge.target: required for ${relation}`);
    if (!knownItems.has(target)) throw new SchemaError(`merge.target: ${target} was not offered`);
  }
  const d: MergeDecision = {
    relation,
    target: relation === 'unrelated' ? null : target,
    gist: optStr(r.gist, 'merge.gist', GIST_MAX_CHARS),
    detail: optStr(r.detail, 'merge.detail'),
    condition: optStr(r.condition, 'merge.condition'),
  };
  if (relation === 'exception' && !d.condition) throw new SchemaError('merge.condition: required for exception');
  if ((relation === 'supplement' || relation === 'time_update') && !d.gist) throw new SchemaError(`merge.gist: required for ${relation}`);
  return d;
}

export function parseProfile(reply: unknown): string {
  return str(obj(reply, 'profile').profile, 'profile.profile');
}

export function parseRewrite(reply: unknown): { gist: string; detail: string | null } {
  const r = obj(reply, 'rewrite');
  return { gist: str(r.gist, 'rewrite.gist', GIST_MAX_CHARS), detail: optStr(r.detail, 'rewrite.detail') };
}

// Validators for compile model replies (08 §8.3: model output must be checkable). Hand-written, no deps.
// A reply that does not validate throws SchemaError; compile treats that as a failed run.

import { GIST_MAX_CHARS, KINDS, type Kind, type Partition } from '../store/items.ts';
import { PRIVACY_CATEGORIES, type PrivacyCategory } from '../retrieve/config.ts';
import { analyze } from '../retrieve/tokenize.ts';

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
  /** Sensitive category (06 §6.2), or null for ordinary memory. The preset maps it to a visibility. */
  category: PrivacyCategory | null;
  /** Retrieval aliases (M-fix-14): optional; anything malformed is dropped, never failing the candidate. */
  aliases: string[];
  /**
   * The user explicitly asked to keep this between them and the assistant (M-fix-17). Only a real `true`
   * counts; anything else is false and never fails the candidate.
   */
  confidential: boolean;
  /** For an action claim: the tool record the model says carried it out (alias, later a record id). */
  claim_tool: string | null;
}

export type Relation = 'duplicate' | 'supplement' | 'time_update' | 'exception' | 'unsure' | 'unrelated';
export interface MergeDecision {
  relation: Relation;
  target: string | null;
  gist: string | null;
  detail: string | null;
  condition: string | null;
}

const ALIAS_MAX_CHARS = 12;
const ALIASES_PER_CANDIDATE = 5;

/** Tolerant: not an array, non-strings, empty, too long, stop-word-only and duplicates are dropped silently. */
function looseAliases(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  const out: string[] = [];
  for (const a of v) {
    if (typeof a !== 'string') continue;
    const t = a.trim();
    if (!t || [...t].length > ALIAS_MAX_CHARS || out.includes(t) || analyze(t).terms.length === 0) continue;
    out.push(t);
    if (out.length >= ALIASES_PER_CANDIDATE) break;
  }
  return out;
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

export interface ExtractReply {
  candidates: Candidate[];
  /** Candidates that failed validation: index and error class only (no text, M-final F5). */
  dropped: { index: number; error: string }[];
  /** Record aliases the model says are not directives after all (M-final F9a). */
  notADirective: string[];
}

function parseCandidate(c0: unknown, w: string, knownRecords: ReadonlySet<string>): Candidate | null {
  const c = obj(c0, w);
  const kind = oneOf(c.kind, KINDS, `${w}.kind`);
  if (!MIN_KINDS.includes(kind)) return null;
  if (!Array.isArray(c.evidence) || c.evidence.length === 0) throw new SchemaError(`${w}.evidence: expected record ids`);
  const evidence = c.evidence.map((e, j) => str(e, `${w}.evidence[${j}]`));
  for (const e of evidence) if (!knownRecords.has(e)) throw new SchemaError(`${w}.evidence: unknown record`);
  const importance = c.importance ?? 2;
  if (![1, 2, 3, 4].includes(importance as number)) throw new SchemaError(`${w}.importance: expected 1-4`);
  const claimTool = optStr(c.claim_tool, `${w}.claim_tool`);
  if (claimTool !== null && !knownRecords.has(claimTool)) throw new SchemaError(`${w}.claim_tool: unknown record`);
  return {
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
    // Older replies carry a bare boolean: sensitive without a category is "others" (M-priv-1).
    category: c.category != null ? oneOf(c.category, PRIVACY_CATEGORIES, `${w}.category`) : bool(c.sensitive, `${w}.sensitive`) ? 'others' : null,
    claim_tool: claimTool,
    aliases: looseAliases(c.aliases),
    confidential: c.confidential === true,
  };
}

/**
 * Extraction reply. The envelope must be valid; each candidate is validated on its own, so one bad candidate
 * is dropped instead of failing the run (M-final F5). Out-of-scope kinds are dropped silently.
 */
export function parseExtractReply(reply: unknown, knownRecords: ReadonlySet<string>): ExtractReply {
  const r = obj(reply, 'extract');
  if (!Array.isArray(r.candidates)) throw new SchemaError('extract.candidates: expected an array');
  const out: ExtractReply = { candidates: [], dropped: [], notADirective: [] };
  r.candidates.forEach((c0, i) => {
    try {
      const c = parseCandidate(c0, `extract.candidates[${i}]`, knownRecords);
      if (c) out.candidates.push(c);
    } catch (err) {
      if (!(err instanceof SchemaError)) throw err;
      out.dropped.push({ index: i, error: err.name });
    }
  });
  if (r.not_a_directive !== undefined) {
    if (!Array.isArray(r.not_a_directive)) throw new SchemaError('extract.not_a_directive: expected an array');
    out.notADirective = r.not_a_directive.filter((a): a is string => typeof a === 'string' && knownRecords.has(a));
  }
  return out;
}

/** Candidates only (kept for callers that do not need drops or vetoes). */
export function parseExtract(reply: unknown, knownRecords: ReadonlySet<string>): Candidate[] {
  return parseExtractReply(reply, knownRecords).candidates;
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

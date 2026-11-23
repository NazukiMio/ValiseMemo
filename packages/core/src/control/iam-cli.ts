// `valise iam list` and `valise iam simulate` (IAM-1): read-only owner views of the policy layer. The local CLI is
// the owner's trusted channel (§11.3). Nothing here writes; creating roles or attaching policies is not exposed yet.

import type { Db } from '../store/db.ts';
import { getItem } from '../store/items.ts';
import { listIam, principalFor } from '../iam/store.ts';
import { simulate, SURFACES, type EvalContext, type OwnerProof, type Surface } from '../iam/policy.ts';

export interface IamCliIo {
  out(text: string): void;
}

export interface IamCliFlags {
  surface?: string;
  topical?: boolean;
  'owner-proof'?: string;
  'frame-blocks'?: boolean;
  'strict-cloud'?: boolean;
  local?: boolean;
  'marked-source'?: boolean;
}

export class IamUsageError extends Error {}

export function iamCli(db: Db, io: IamCliIo, sub: string | undefined, rest: string[], flags: IamCliFlags): number {
  if (sub === 'list') {
    const l = listIam(db);
    io.out('built-in principals\n');
    for (const p of l.builtin) io.out(`  ${p.principal} (${p.kind}): ${p.groups.join(', ')}\n`);
    io.out(`roles: ${l.roles.length}\n`);
    for (const r of l.roles) io.out(`  ${r.name} (created by ${r.created_by}): ${r.policies.join(', ') || '-'}\n`);
    io.out('policy groups\n');
    for (const g of l.groups) io.out(`  ${g.name}${g.builtin ? ' [built-in]' : ` (created by ${g.created_by})`}: ${g.statements} statements\n`);
    return 0;
  }
  if (sub === 'simulate') {
    const [principalId, action, itemId] = rest;
    if (!principalId || !action || !itemId) throw new IamUsageError('iam simulate <principal> <action> <item_id> [--surface S] [--topical] [--owner-proof proved|unproved|none] [--frame-blocks] [--strict-cloud] [--local] [--marked-source]');
    const item = getItem(db, itemId);
    if (!item) { io.out(`item not found: ${itemId}\n`); return 2; }
    const surface = (flags.surface ?? 'turn') as Surface;
    if (!(SURFACES as readonly string[]).includes(surface)) throw new IamUsageError(`--surface: one of ${SURFACES.join(', ')}`);
    const proof = (flags['owner-proof'] ?? 'none') as OwnerProof;
    if (!['proved', 'unproved', 'none'].includes(proof)) throw new IamUsageError('--owner-proof: proved, unproved or none');
    const ctx: EvalContext = {
      surface, ownerProof: proof, topical: !!flags.topical, frameBlocks: !!flags['frame-blocks'],
      strictCloud: !!flags['strict-cloud'], local: !!flags.local, markedSource: !!flags['marked-source'],
    };
    const { decision, matched } = simulate(principalFor(db, principalId), action, item, ctx);
    io.out(`${decision.allow ? 'ALLOW' : 'DENY'} ${principalId} ${action} ${itemId} (visibility ${item.visibility}, kind ${item.kind}, category ${item.category ?? '-'})\n`);
    io.out(`  surface ${surface}; reason ${decision.reason}; view ${decision.view ?? '-'}; statement ${decision.statement ?? '(default deny)'}\n`);
    for (const m of matched) io.out(`  matched ${m.effect} ${m.statement}${m.view ? ` view ${m.view}` : ''}\n`);
    return 0;
  }
  throw new IamUsageError('iam list | iam simulate <principal> <action> <item_id>');
}

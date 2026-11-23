// Built-in principals. These are code, not rows: they cannot be detached, edited or deleted through the store.
//
// `main-legacy` is the read behaviour of the product at 730fb12, written as statements. Every rule it encodes was
// an inline visibility test before IAM-1 (see the inventory in the IAM-1 report):
//   - sealed is never read or forgotten by main;
//   - open items are readable on every surface, except an item with a private or sensitive evidence mark on the
//     experience lookup surface (control/experience.ts canAccessItem);
//   - a private item is readable on a user turn when it is topical and either
//       * no owner channel is in use and the frame does not block it (recall.ts gate, non-experience callers), or
//       * the owner task is proved and the route is not strict-cloud (recall.ts gate, experience callers);
//   - a private sibling rides with a private root (recall.ts siblings; the root rule stays structural in recall);
//   - private items are embedded as vector documents (hybrid.ts vectorDocuments): only sealed is not;
//   - experience lookup reads a protected item (private, or marked evidence) only on a local route with a proved
//     owner task on its topic;
//   - main may forget open and private items (the confirmation flow stays in the caller).

import type { PolicyGroup, Principal } from './policy.ts';

export const OWNER_GROUP: PolicyGroup = {
  name: 'owner-all',
  statements: [{ sid: 'all', effect: 'allow', actions: ['*'] }],
};

export const MAIN_LEGACY: PolicyGroup = {
  name: 'main-legacy',
  statements: [
    { sid: 'deny-sealed', effect: 'deny', actions: ['memory:Read', 'memory:Forget'], resource: { visibility: 'sealed' } },
    { sid: 'open', effect: 'allow', actions: ['memory:Read'], resource: { visibility: 'open' }, context: { markedSource: false } },
    { sid: 'private-topic', effect: 'allow', actions: ['memory:Read'], resource: { visibility: 'private' }, context: { surface: 'turn', topical: true, ownerProof: 'none', frameBlocks: false } },
    { sid: 'private-owner-task', effect: 'allow', actions: ['memory:Read'], resource: { visibility: 'private' }, context: { surface: 'turn', topical: true, ownerProof: 'proved', strictCloud: false } },
    { sid: 'private-sibling', effect: 'allow', actions: ['memory:Read'], resource: { visibility: 'private' }, context: { surface: 'sibling' } },
    { sid: 'private-vector-doc', effect: 'allow', actions: ['memory:Read'], resource: { visibility: 'private' }, context: { surface: 'vector-doc' } },
    { sid: 'protected-lookup', effect: 'allow', actions: ['memory:Read'], resource: { visibility: ['open', 'private'] }, context: { surface: 'lookup', local: true, ownerProof: 'proved', topical: true } },
    { sid: 'forget', effect: 'allow', actions: ['memory:Forget'], resource: { visibility: ['open', 'private'] } },
  ],
};

export const OWNER: Principal = { id: 'owner', kind: 'owner', groups: [OWNER_GROUP] };
export const MAIN: Principal = { id: 'main', kind: 'admin', groups: [MAIN_LEGACY] };

/** §11.6 rule 5: actions no non-owner may ever grant. memory:Relabel counts unless the statement limits it to tighten. */
export const HIGH_RISK_ACTIONS = ['memory:Unseal', 'memory:Export', 'memory:BulkForget', 'egress:Cloud', 'audit:Write'] as const;

export const BUILTIN_GROUPS: readonly PolicyGroup[] = [OWNER_GROUP, MAIN_LEGACY];
export const BUILTIN_PRINCIPALS: readonly Principal[] = [OWNER, MAIN];

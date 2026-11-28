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
    // The care surface (IAM-1 B) is for private items only: open ones are in the resident profile. Inert in legacy.
    { sid: 'care-not-open', effect: 'deny', actions: ['memory:Read'], resource: { visibility: 'open' }, context: { surface: 'care' } },
    { sid: 'open', effect: 'allow', actions: ['memory:Read'], resource: { visibility: 'open' }, context: { markedSource: false } },
    { sid: 'private-topic', effect: 'allow', actions: ['memory:Read'], resource: { visibility: 'private' }, context: { surface: 'turn', topical: true, ownerProof: 'none', frameBlocks: false } },
    { sid: 'private-owner-task', effect: 'allow', actions: ['memory:Read'], resource: { visibility: 'private' }, context: { surface: 'turn', topical: true, ownerProof: 'proved', strictCloud: false } },
    { sid: 'private-sibling', effect: 'allow', actions: ['memory:Read'], resource: { visibility: 'private' }, context: { surface: 'sibling' } },
    { sid: 'private-vector-doc', effect: 'allow', actions: ['memory:Read'], resource: { visibility: 'private' }, context: { surface: 'vector-doc' } },
    { sid: 'protected-lookup', effect: 'allow', actions: ['memory:Read'], resource: { visibility: ['open', 'private'] }, context: { surface: 'lookup', local: true, ownerProof: 'proved', topical: true } },
    { sid: 'forget', effect: 'allow', actions: ['memory:Forget'], resource: { visibility: ['open', 'private'] } },
  ],
};

const replaceTurnPrivate = (name: string, extra: PolicyGroup['statements']): PolicyGroup => ({
  name,
  statements: [
    ...MAIN_LEGACY.statements.filter((s) => s.sid !== 'private-topic' && s.sid !== 'private-owner-task'),
    // §11.8 R1: in main's one-to-one session a private item passes on topicality alone (lexical, or semantic at
    // the private threshold). No owner proof. Still blocked when the frame is about another person, general
    // information or a writing sample, and under strict privacy with a non-local model (today's behaviour).
    { sid: 'private-topic', effect: 'allow', actions: ['memory:Read'], resource: { visibility: 'private' }, context: { surface: 'turn', topical: true, frameBlocks: false, strictCloud: false } },
    ...extra,
  ],
});

/** R1 (`privacy.main_policy: topic`). */
export const MAIN_TOPIC: PolicyGroup = replaceTurnPrivate('main-topic', []);

/**
 * R2 (`privacy.main_policy: care`, the default): R1 plus the private care area (§11.8), whose selection is the lab
 * P5 rule: confirmed private user items whose category is health or trauma, or whose kind is boundary or
 * directive. The non-IAM filters (confirmed, current, global, not suppressed, not queued, not forgotten) are in
 * retrieve/care.ts; sealed is denied above.
 */
export const MAIN_CARE: PolicyGroup = replaceTurnPrivate('main-care', [
  { sid: 'care-category', effect: 'allow', actions: ['memory:Read'], resource: { visibility: 'private', subject: 'user', category: ['health', 'trauma'] }, context: { surface: 'care', strictCloud: false } },
  { sid: 'care-kind', effect: 'allow', actions: ['memory:Read'], resource: { visibility: 'private', subject: 'user', kind: ['boundary', 'directive'] }, context: { surface: 'care', strictCloud: false } },
]);

/** Built-in restricted role for background / worker subagents: open non-sensitive memory only, no care, no forget. */
export const WORKER_GROUP: PolicyGroup = {
  name: 'worker-open',
  statements: [
    { sid: 'deny-private-sealed', effect: 'deny', actions: ['memory:Read', 'memory:Forget'], resource: { visibility: ['private', 'sealed'] } },
    { sid: 'deny-sensitive-category', effect: 'deny', actions: ['memory:Read'], resource: { category: ['health', 'money', 'intimacy', 'trauma', 'others'] } },
    { sid: 'deny-care', effect: 'deny', actions: ['memory:Read'], context: { surface: 'care' } },
    { sid: 'deny-forget', effect: 'deny', actions: ['memory:Forget'] },
    { sid: 'allow-open-work', effect: 'allow', actions: ['memory:Read'], resource: { visibility: 'open', category: null }, context: { surface: ['profile', 'standing', 'turn', 'sibling', 'tool', 'vector-doc'], markedSource: false } },
  ],
};

/** Built-in restricted role for external / group-facing agents: open uncateg. user items only, no person cards or care. */
export const EXTERNAL_GROUP: PolicyGroup = {
  name: 'external-open',
  statements: [
    { sid: 'deny-private-sealed', effect: 'deny', actions: ['memory:Read', 'memory:Forget'], resource: { visibility: ['private', 'sealed'] } },
    { sid: 'deny-sensitive-category', effect: 'deny', actions: ['memory:Read'], resource: { category: ['health', 'money', 'intimacy', 'trauma', 'others'] } },
    { sid: 'deny-internal-surfaces', effect: 'deny', actions: ['memory:Read'], context: { surface: ['care', 'history', 'lookup', 'mcp', 'tool'] } },
    { sid: 'deny-forget', effect: 'deny', actions: ['memory:Forget'] },
    { sid: 'allow-open-user', effect: 'allow', actions: ['memory:Read'], resource: { visibility: 'open', subject: 'user', category: null }, context: { surface: ['profile', 'standing', 'turn'], markedSource: false } },
  ],
};

export type MainPolicy = 'care' | 'topic' | 'legacy';
export const MAIN_POLICIES: readonly MainPolicy[] = ['care', 'topic', 'legacy'];

export const OWNER: Principal = { id: 'owner', kind: 'owner', groups: [OWNER_GROUP] };
/** `main` under the legacy group: the default for every caller that does not choose (v1 hooks, the MCP tools and direct library callers; service turns, Hermes included, pass their main policy). */
export const MAIN: Principal = { id: 'main', kind: 'admin', groups: [MAIN_LEGACY] };
export const WORKER: Principal = { id: 'worker', kind: 'role', groups: [WORKER_GROUP] };
export const EXTERNAL: Principal = { id: 'external', kind: 'role', groups: [EXTERNAL_GROUP] };
export const BUILTIN_ROLE_IDS: ReadonlySet<string> = new Set(['worker', 'external']);
const MAIN_BY_POLICY: Readonly<Record<MainPolicy, Principal>> = {
  legacy: MAIN,
  topic: { id: 'main', kind: 'admin', groups: [MAIN_TOPIC] },
  care: { id: 'main', kind: 'admin', groups: [MAIN_CARE] },
};
export const mainPrincipal = (policy: MainPolicy): Principal => MAIN_BY_POLICY[policy];

/** §11.6 rule 5: actions no non-owner may ever grant. memory:Relabel counts unless the statement limits it to tighten. */
export const HIGH_RISK_ACTIONS = ['memory:Unseal', 'memory:Export', 'memory:BulkForget', 'egress:Cloud', 'audit:Write'] as const;

export const BUILTIN_GROUPS: readonly PolicyGroup[] = [OWNER_GROUP, MAIN_LEGACY, MAIN_TOPIC, MAIN_CARE, WORKER_GROUP, EXTERNAL_GROUP];
export const BUILTIN_PRINCIPALS: readonly Principal[] = [OWNER, MAIN, WORKER, EXTERNAL];

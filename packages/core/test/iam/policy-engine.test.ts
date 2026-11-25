// IAM-1 milestone A: the policy engine, the anti-escalation rules, the built-in `main-legacy` group against the
// inline rules it replaced, category storage, and the owner CLI. Offline; no model.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { applyExperienceBatch, prepareExperienceBatch } from '../../src/compile/experience.ts';
import { recall } from '../../src/retrieve/recall.ts';
import { type Db } from '../../src/store/db.ts';
import { createItem, getItem, supersede, type ItemRow } from '../../src/store/items.ts';
import { appendRecord, openSession, type RecordRow } from '../../src/store/records.ts';
import { canRead, evaluate, simulate, validateGroup, type EvalContext, type OwnerProof, type PolicyGroup, type Principal } from '../../src/iam/policy.ts';
import { MAIN, MAIN_LEGACY, OWNER } from '../../src/iam/builtin.ts';
import { checkAssume, checkGroupGrant, grantsHighRisk, withinBoundary } from '../../src/iam/boundary.ts';
import { attachGroup, createGroup, createRole, deleteRole, detachGroup, IamError, listIam, principalFor, revokeAllBy } from '../../src/iam/store.ts';
import { runCli } from '../../src/control/cli.ts';
import { freshStore } from '../helpers.ts';

const NOW = Math.floor(Date.now() / 1000) - 1000;
const item = (visibility: ItemRow['visibility'], over: Partial<ItemRow> = {}) => ({ item_id: 'it_x', visibility, kind: 'fact', category: null, ...over }) as ItemRow;
const role = (id: string, ...groups: PolicyGroup[]): Principal => ({ id, kind: 'role', groups });

// ---------------- engine ----------------

test('evaluate: default deny, explicit deny beats any allow, groups union, widest view, wildcard actions', () => {
  const allowOpen: PolicyGroup = { name: 'a', statements: [{ sid: 'open', effect: 'allow', actions: ['memory:*'], resource: { visibility: 'open' } }] };
  const denyHealth: PolicyGroup = { name: 'b', statements: [{ sid: 'no-health', effect: 'deny', actions: ['memory:Read'], resource: { category: 'health' } }] };
  const ctx: EvalContext = { surface: 'turn' };
  assert.deepEqual(evaluate(role('r'), 'memory:Read', item('open'), ctx), { allow: false, view: null, statement: null, reason: 'default-deny' });
  assert.equal(evaluate(role('r', allowOpen), 'memory:Read', item('open'), ctx).allow, true);
  assert.equal(evaluate(role('r', allowOpen), 'memory:Forget', item('open'), ctx).allow, true, 'memory:* covers Forget');
  assert.equal(evaluate(role('r', allowOpen), 'iam:CreateRole', item('open'), ctx).allow, false);
  const d = evaluate(role('r', allowOpen, denyHealth), 'memory:Read', item('open', { category: 'health' }), ctx);
  assert.deepEqual(d, { allow: false, view: null, statement: 'b/no-health', reason: 'explicit-deny' });
  assert.equal(evaluate(role('r', denyHealth, allowOpen), 'memory:Read', item('open', { category: 'money' }), ctx).allow, true);
  // Views: the widest allowed view wins; a non-full view has no stored text yet and falls back to deny.
  const summaryOnly: PolicyGroup = { name: 's', statements: [{ sid: 'sum', effect: 'allow', actions: ['memory:Read'], view: 'summary' }] };
  assert.deepEqual(evaluate(role('r', summaryOnly), 'memory:Read', item('open'), ctx), { allow: false, view: null, statement: 's/sum', reason: 'view-unavailable' });
  assert.equal(evaluate(role('r', summaryOnly, allowOpen), 'memory:Read', item('open'), ctx).view, 'full');
  // Context conditions: absent booleans are false, absent owner proof is `none`.
  const topicOnly: PolicyGroup = { name: 't', statements: [{ sid: 't', effect: 'allow', actions: ['memory:Read'], context: { topical: true, ownerProof: 'none' } }] };
  assert.equal(canRead(role('r', topicOnly), item('private'), { surface: 'turn' }), false);
  assert.equal(canRead(role('r', topicOnly), item('private'), { surface: 'turn', topical: true }), true);
  assert.equal(canRead(role('r', topicOnly), item('private'), { surface: 'turn', topical: true, ownerProof: 'proved' }), false);
});

test('simulate returns the decision and every matched statement (§11.6 rule 7)', () => {
  const s = simulate(MAIN, 'memory:Read', item('sealed'), { surface: 'turn', topical: true, ownerProof: 'proved' });
  assert.equal(s.decision.allow, false);
  assert.equal(s.decision.statement, 'main-legacy/deny-sealed');
  assert.deepEqual(s.matched.map((m) => m.statement), ['main-legacy/deny-sealed']);
  const p = simulate(MAIN, 'memory:Read', item('private'), { surface: 'turn', topical: true, ownerProof: 'proved' });
  assert.deepEqual(p.matched, [{ statement: 'main-legacy/private-owner-task', effect: 'allow', view: 'full' }]);
});

test('validateGroup rejects unknown actions, keys, surfaces and views', () => {
  assert.deepEqual(validateGroup(MAIN_LEGACY), []);
  const bad = validateGroup({ name: 'Bad Name', statements: [
    { sid: 'x', effect: 'allow', actions: ['memory:Fly'] },
    { sid: 'x', effect: 'deny', actions: ['memory:Read'], view: 'summary' },
    { sid: 'y', effect: 'allow', actions: ['memory:Read'], resource: { colour: 'red' } as never, context: { surface: 'sky' as never } },
  ] });
  assert.equal(bad.length, 6, bad.join('\n'));
});

// ---------------- main-legacy equals the inline rules it replaced ----------------

/** recall.ts gate at 730fb12, the visibility part, as a reference (experience = an owner channel is in use). */
function oldTurnGate(vis: string, topical: boolean, proof: OwnerProof, frameBlocks: boolean, strictCloud: boolean): boolean {
  const experience = proof !== 'none';
  if (vis === 'sealed') return false;
  if (vis === 'private' && experience && (proof !== 'proved' || strictCloud)) return false;
  if (vis === 'private' && (!topical || (frameBlocks && !experience))) return false;
  return true;
}

test('main-legacy on the turn surface equals the 730fb12 gate for every input combination', () => {
  let n = 0;
  for (const vis of ['open', 'private', 'sealed'] as const) for (const topical of [false, true]) for (const proof of ['none', 'proved', 'unproved'] as const)
    for (const frameBlocks of [false, true]) for (const strictCloud of [false, true]) {
      // strict-cloud only exists with an owner channel (recall.ts computes it from `experience`).
      const sc = proof !== 'none' && strictCloud;
      const got = canRead(MAIN, item(vis), { surface: 'turn', topical, ownerProof: proof, frameBlocks, strictCloud: sc });
      assert.equal(got, oldTurnGate(vis, topical, proof, frameBlocks, sc), JSON.stringify({ vis, topical, proof, frameBlocks, sc }));
      n++;
    }
  assert.equal(n, 72);
});

test('main-legacy on the other surfaces equals the inline filters it replaced', () => {
  // open only: profile, standing directives, history, turn.tool, mcp.search, forget preview.
  for (const surface of ['profile', 'standing', 'history', 'tool', 'mcp', 'forget-preview'] as const) {
    for (const vis of ['open', 'private', 'sealed'] as const) assert.equal(canRead(MAIN, item(vis), { surface, topical: true, ownerProof: 'proved' }), vis === 'open', `${surface} ${vis}`);
  }
  // all but sealed: vector documents, siblings (the private-root rule stays structural in recall).
  for (const surface of ['vector-doc', 'sibling'] as const) {
    for (const vis of ['open', 'private', 'sealed'] as const) assert.equal(canRead(MAIN, item(vis), { surface }), vis !== 'sealed', `${surface} ${vis}`);
  }
  // control/experience.ts canAccessItem at 730fb12.
  const oldLookup = (vis: string, marked: boolean, local: boolean, proved: boolean, topical: boolean) =>
    vis !== 'sealed' && (!(vis === 'private' || marked) || (local && proved && topical));
  for (const vis of ['open', 'private', 'sealed'] as const) for (const marked of [false, true]) for (const local of [false, true])
    for (const proved of [false, true]) for (const topical of [false, true]) {
      const protectedItem = vis === 'private' || marked;
      const got = canRead(MAIN, item(vis), { surface: 'lookup', markedSource: marked, local, ownerProof: proved ? 'proved' : 'unproved', topical: protectedItem && local && proved && topical });
      assert.equal(got, oldLookup(vis, marked, local, proved, topical), JSON.stringify({ vis, marked, local, proved, topical }));
    }
  // forget: main forgets open and private, never sealed (api.ts forget: sealed is "not found").
  for (const vis of ['open', 'private', 'sealed'] as const) assert.equal(evaluate(MAIN, 'memory:Forget', item(vis), { surface: 'forget-preview' }).allow, vis !== 'sealed');
  // main holds none of the owner-only actions.
  for (const a of ['memory:Unseal', 'memory:Export', 'memory:BulkForget', 'egress:Cloud', 'audit:Write', 'iam:CreateRole', 'iam:AssumeRole']) {
    assert.equal(evaluate(MAIN, a, item('open'), { surface: 'turn' }).allow, false, a);
    assert.equal(evaluate(OWNER, a, item('sealed'), { surface: 'inspect' }).allow, true, a);
  }
});

test('recall decides through the policy: a different principal changes the gate, main does not', () => {
  const { db, session } = freshStore();
  const rec = appendRecord(db, { session_id: session, role: 'user', source: 'user', content: '我对青霉素过敏', ts: NOW });
  const priv = createItem(db, { partition: 'user', kind: 'fact', gist: '对青霉素过敏', source_type: 'user_stated', visibility: 'private', evidence: [rec.record_id] });
  const ids = (p?: Principal) => recall(db, { query: '青霉素过敏要注意什么', trigger: 'user_message', now: NOW + 10, hybrid: {}, ...(p && { principal: p }) })
    .entries.map((e) => e.item.item_id);
  assert.deepEqual(ids(), [priv.item_id], 'main: topical private passes without an owner channel');
  assert.deepEqual(ids(role('nobody')), [], 'a role with no policy reads nothing');
  const denyPrivate: PolicyGroup = { name: 'np', statements: [{ sid: 'open', effect: 'allow', actions: ['memory:Read'], resource: { visibility: 'open' } }] };
  assert.deepEqual(ids(role('social', denyPrivate)), []);
});

// ---------------- anti-escalation (§11.6) ----------------

const agentOpts = { agentIam: true };

test('first version: only the owner creates roles and attaches policies', () => {
  const { db } = freshStore();
  const g: PolicyGroup = { name: 'coder-read', statements: [{ sid: 'open', effect: 'allow', actions: ['memory:Read'], resource: { visibility: 'open' } }] };
  assert.throws(() => createRole(db, MAIN, 'coder'), (e: IamError) => /owner-only/.test(e.message));
  assert.throws(() => createGroup(db, MAIN, g), /owner-only/);
  createRole(db, OWNER, 'coder');
  createGroup(db, OWNER, g);
  attachGroup(db, OWNER, 'coder', 'coder-read');
  assert.throws(() => attachGroup(db, MAIN, 'coder', 'coder-read'), /owner-only/);
  assert.equal(canRead(principalFor(db, 'coder'), item('open'), { surface: 'turn' }), true);
  assert.equal(canRead(principalFor(db, 'coder'), item('private'), { surface: 'turn', topical: true }), false);
  assert.deepEqual(listIam(db).roles, [{ name: 'coder', created_by: 'owner', policies: ['coder-read'] }]);
  assert.throws(() => createRole(db, OWNER, 'main'), /built-in/);
  assert.throws(() => createGroup(db, OWNER, { ...MAIN_LEGACY }), /built-in/);
});

test('rule 1: an agent grants only a subset of its own expanded rights, never across its denies', () => {
  const narrower = { sid: 'open-profile', effect: 'allow' as const, actions: ['memory:Read'], resource: { visibility: 'open', kind: ['preference', 'style'] }, context: { surface: 'profile' as const, markedSource: false } };
  assert.equal(withinBoundary(MAIN, narrower), true);
  // Leaving out a condition the writer holds widens the grant (here: open items with marked evidence).
  assert.equal(withinBoundary(MAIN, { ...narrower, context: { surface: 'profile' } }), false);
  assert.equal(withinBoundary(MAIN, { sid: 'sealed', effect: 'allow', actions: ['memory:Read'], resource: { visibility: 'sealed' } }), false, 'main is denied sealed');
  assert.equal(withinBoundary(MAIN, { sid: 'any', effect: 'allow', actions: ['memory:Read'] }), false, 'wider than any one statement main holds');
  assert.equal(withinBoundary(MAIN, { sid: 'priv', effect: 'allow', actions: ['memory:Read'], resource: { visibility: 'private' }, context: { surface: 'profile' } }), false);
  assert.equal(withinBoundary(MAIN, { sid: 'w', effect: 'allow', actions: ['memory:Write'], resource: { visibility: 'open' } }), false, 'main-legacy holds no Write allow');
  // Judged on expanded rights, not on names: a wildcard that expands beyond the writer's rights fails.
  assert.equal(withinBoundary(MAIN, { sid: 'star', effect: 'allow', actions: ['memory:*'], resource: { visibility: 'open' } }), false);
  assert.deepEqual(checkGroupGrant(MAIN, { name: 'ok', statements: [narrower] }, agentOpts), []);
});

test('rules 4 and 5: no grant option through wildcards; high-risk actions never granted by a non-owner', () => {
  for (const a of ['memory:Unseal', 'memory:Export', 'memory:BulkForget', 'egress:Cloud', 'audit:Write']) {
    assert.equal(grantsHighRisk({ sid: 's', effect: 'allow', actions: [a] }), a);
    const writer = role('admin2', { name: 'everything', statements: [{ sid: 'all', effect: 'allow', actions: ['*'] }] });
    assert.match(checkGroupGrant(writer, { name: 'g', statements: [{ sid: 's', effect: 'allow', actions: [a] }] }, agentOpts).join(), /high-risk/, a);
  }
  assert.equal(grantsHighRisk({ sid: 's', effect: 'allow', actions: ['memory:*'] }), 'memory:Unseal', 'a wildcard counts');
  assert.equal(grantsHighRisk({ sid: 's', effect: 'allow', actions: ['memory:Relabel'] }), 'memory:Relabel (loosen)');
  assert.equal(grantsHighRisk({ sid: 's', effect: 'allow', actions: ['memory:Relabel'], context: { relabel: 'tighten' } }), null);
  assert.equal(grantsHighRisk({ sid: 's', effect: 'deny', actions: ['memory:Unseal'] }), null, 'a deny is always fine');
  const iamHolder = role('admin3', { name: 'iam', statements: [{ sid: 'c', effect: 'allow', actions: ['iam:CreateRole', 'memory:Read'] }] });
  assert.match(checkGroupGrant(iamHolder, { name: 'g', statements: [{ sid: 's', effect: 'allow', actions: ['iam:*'] }] }, agentOpts).join(), /named explicitly/);
  assert.deepEqual(checkGroupGrant(iamHolder, { name: 'g', statements: [{ sid: 's', effect: 'allow', actions: ['iam:CreateRole'] }] }, agentOpts), []);
  assert.match(checkGroupGrant(iamHolder, { name: 'g', statements: [{ sid: 's', effect: 'allow', actions: ['iam:AttachRolePolicy'] }] }, agentOpts).join(), /exceeds/);
});

test('rules 2, 3 and 6: no self-modification, no self-assume, a content-free audit row per change, revoke all', () => {
  const { db } = freshStore();
  const agent = role('helper', { name: 'helper-rights', statements: [
    { sid: 'read', effect: 'allow', actions: ['memory:Read'], resource: { visibility: 'open' } },
    { sid: 'iam', effect: 'allow', actions: ['iam:CreateRole', 'iam:AttachRolePolicy', 'iam:DetachRolePolicy', 'iam:DeleteRole'] },
  ] });
  createRole(db, agent, 'helper-child', agentOpts);
  createGroup(db, agent, { name: 'child-read', statements: [{ sid: 'r', effect: 'allow', actions: ['memory:Read'], resource: { visibility: 'open', kind: 'style' } }] }, agentOpts);
  attachGroup(db, agent, 'helper-child', 'child-read', agentOpts);
  assert.throws(() => attachGroup(db, agent, 'helper', 'child-read', agentOpts), /self-modification/);
  assert.throws(() => detachGroup(db, agent, 'helper', 'child-read', agentOpts), /self-modification/);
  assert.throws(() => deleteRole(db, agent, 'helper', agentOpts), /self-modification/);
  assert.match(checkAssume(agent, { name: 'helper-child', created_by: 'helper' }).join(), /self-assume/);
  assert.match(checkAssume(MAIN, { name: 'helper-child', created_by: 'helper' }).join(), /owner-only/);
  assert.deepEqual(checkAssume(OWNER, { name: 'helper-child', created_by: 'helper' }), []);
  const rows = db.prepare("SELECT action, target, after FROM audit_log WHERE action LIKE 'iam_%' ORDER BY rowid").all() as { action: string; target: string; after: string }[];
  assert.deepEqual(rows.map((r) => r.action), ['iam_create_role', 'iam_create_group', 'iam_attach']);
  for (const r of rows) assert.doesNotMatch(r.after, /statements"?:\s*\[|visibility|style/, 'names and counts only');
  assert.throws(() => revokeAllBy(db, agent, 'helper'), /owner-only/);
  assert.deepEqual(revokeAllBy(db, OWNER, 'helper'), { roles: 1, groups: 1 });
  assert.deepEqual(listIam(db).roles, []);
  assert.equal(principalFor(db, 'helper-child').groups.length, 0);
});

// ---------------- category storage ----------------

function rec(db: Db, session: string, content: string, offset: number): RecordRow {
  return appendRecord(db, { session_id: session, role: 'user', source: 'user', content, ts: NOW + offset });
}

test('items.category: stored on create and on supersede from the compile reply; null when absent', () => {
  const { db, session } = freshStore();
  const cols = (db.prepare('PRAGMA table_info(items)').all() as { name: string; notnull: number }[]).find((c) => c.name === 'category');
  assert.ok(cols && cols.notnull === 0, 'nullable column');
  const a = rec(db, session, '我每天早上吃降压药。', 1);
  const b = rec(db, session, '我最近在学吉他。', 2);
  const work = prepareExperienceBatch(db, { now: NOW + 25 })!;
  const r = applyExperienceBatch(db, work, { changes: [
    { op: 'add', id: 'bp', kind: 'fact', gist: '每天早上吃降压药', status: 'confirmed', category: 'health', evidence: [{ record_id: a.record_id, quote: a.content }] },
    { op: 'add', id: 'gt', kind: 'fact', gist: '最近在学吉他', status: 'confirmed', evidence: [{ record_id: b.record_id, quote: b.content }] },
  ] });
  const [bp, gt] = r.created as [string, string];
  assert.equal(getItem(db, bp)?.category, 'health');
  assert.equal(getItem(db, bp)?.visibility, 'private', 'the preset still maps health to private');
  assert.equal(getItem(db, gt)?.category, null);
  const c = rec(db, session, '以后我改成每天晚上吃降压药。', 3);
  const work2 = prepareExperienceBatch(db, { now: NOW + 40 })!;
  const r2 = applyExperienceBatch(db, work2, { changes: [
    { op: 'supersede', id: 'bp2', kind: 'fact', gist: '每天晚上吃降压药', status: 'confirmed', category: 'health', previous: { item_id: bp, version: 1 }, evidence: [{ record_id: c.record_id, quote: c.content }] },
  ] });
  assert.equal(getItem(db, r2.created[0]!)?.category, 'health');
  // The store API: supersede carries the replacement's category, not the old one.
  const s = openSession(db, 'x', NOW);
  const r3 = appendRecord(db, { session_id: s, role: 'user', source: 'user', content: '我换了工作', ts: NOW + 50 });
  const old = createItem(db, { partition: 'user', kind: 'fact', gist: '在 A 公司工作', source_type: 'user_stated', category: 'others', evidence: [r3.record_id] });
  const next = supersede(db, old.item_id, { partition: 'user', kind: 'fact', gist: '在 B 公司工作', source_type: 'user_stated', evidence: [r3.record_id] });
  assert.equal(getItem(db, next.item_id)?.category, null);
  assert.throws(() => db.prepare("UPDATE items SET category = 'astrology' WHERE item_id = ?").run(next.item_id), /CHECK/);
});

// ---------------- owner CLI ----------------

test('valise iam list and simulate are read-only owner views', async () => {
  const { db, session, path } = freshStore();
  const r = rec(db, session, '我对花粉过敏', 1);
  const priv = createItem(db, { partition: 'user', kind: 'fact', gist: '对花粉过敏', source_type: 'user_stated', visibility: 'private', category: 'health', evidence: [r.record_id] });
  db.close();
  const run = async (...args: string[]) => {
    let out = '';
    const code = await runCli(['--db', path, ...args], { out: (t) => void (out += t), err: (t) => void (out += t), env: {} });
    return { code, out };
  };
  const list = await run('iam', 'list');
  assert.equal(list.code, 0);
  assert.match(list.out, /main \(admin\): main-legacy/);
  assert.match(list.out, /owner \(owner\): owner-all/);
  const deny = await run('iam', 'simulate', 'main', 'memory:Read', priv.item_id, '--surface', 'profile');
  assert.match(deny.out, /^DENY main memory:Read .* category health/);
  assert.match(deny.out, /default-deny/);
  const allow = await run('iam', 'simulate', 'main', 'memory:Read', priv.item_id, '--surface', 'turn', '--topical', '--owner-proof', 'proved');
  assert.match(allow.out, /^ALLOW/);
  assert.match(allow.out, /main-legacy\/private-owner-task/);
  assert.doesNotMatch(allow.out, /花粉/, 'no item content');
  assert.equal((await run('iam', 'simulate', 'main', 'memory:Read', 'it_missing')).code, 2);
  assert.equal((await run('iam', 'create')).code, 1, 'nothing but list and simulate');
});

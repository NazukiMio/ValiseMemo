// AG-3 item 6: sensitivity levels c1–c4 (docs/11 §11.15). privacyClass is the one definition; the built-in roles now
// read by level. The pre-AG-3 role groups are kept here verbatim as the reference, and every decision over the full
// grid of item fields and contexts must be equal (a pure refactor). Invented content.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EXTERNAL_GROUP, WORKER_GROUP } from '../../src/iam/builtin.ts';
import { privacyClass } from '../../src/iam/level.ts';
import { evaluate, SURFACES, validateGroup, type PolicyGroup, type Principal } from '../../src/iam/policy.ts';
import { runCli } from '../../src/control/cli.ts';
import { createItem } from '../../src/store/items.ts';
import { appendRecord } from '../../src/store/records.ts';
import { freshStore } from '../helpers.ts';

const BEFORE_WORKER: PolicyGroup = {
  name: 'worker-open',
  statements: [
    { sid: 'deny-private-sealed', effect: 'deny', actions: ['memory:Read', 'memory:Forget'], resource: { visibility: ['private', 'sealed'] } },
    { sid: 'deny-sensitive-category', effect: 'deny', actions: ['memory:Read'], resource: { category: ['health', 'money', 'intimacy', 'trauma', 'others'] } },
    { sid: 'deny-care', effect: 'deny', actions: ['memory:Read'], context: { surface: 'care' } },
    { sid: 'deny-forget', effect: 'deny', actions: ['memory:Forget'] },
    { sid: 'allow-open-work', effect: 'allow', actions: ['memory:Read'], resource: { visibility: 'open', category: null }, context: { surface: ['profile', 'standing', 'turn', 'sibling', 'tool', 'vector-doc'], markedSource: false } },
  ],
};
const BEFORE_EXTERNAL: PolicyGroup = {
  name: 'external-open',
  statements: [
    { sid: 'deny-private-sealed', effect: 'deny', actions: ['memory:Read', 'memory:Forget'], resource: { visibility: ['private', 'sealed'] } },
    { sid: 'deny-sensitive-category', effect: 'deny', actions: ['memory:Read'], resource: { category: ['health', 'money', 'intimacy', 'trauma', 'others'] } },
    { sid: 'deny-internal-surfaces', effect: 'deny', actions: ['memory:Read'], context: { surface: ['care', 'history', 'lookup', 'mcp', 'tool'] } },
    { sid: 'deny-forget', effect: 'deny', actions: ['memory:Forget'] },
    { sid: 'allow-open-user', effect: 'allow', actions: ['memory:Read'], resource: { visibility: 'open', subject: 'user', category: null }, context: { surface: ['profile', 'standing', 'turn'], markedSource: false } },
  ],
};
const role = (g: PolicyGroup): Principal => ({ id: g.name, kind: 'role', groups: [g] });

test('privacyClass: c1–c4 from visibility, category and explicit overrides only', () => {
  assert.equal(privacyClass({ visibility: 'sealed', category: null }), 'c4');
  assert.equal(privacyClass({ visibility: 'sealed', category: 'health' }), 'c4');
  assert.equal(privacyClass({ visibility: 'private', category: null }), 'c3');
  assert.equal(privacyClass({ visibility: 'private', category: 'money' }, { money: 'open' }), 'c3');
  assert.equal(privacyClass({ visibility: 'open', category: 'health' }), 'c2');
  assert.equal(privacyClass({ visibility: 'open', category: 'others' }), 'c2', 'a preset never lowers the level');
  assert.equal(privacyClass({ visibility: 'open', category: null }), 'c1');
  assert.equal(privacyClass({ visibility: 'open' }), 'c1');
  assert.equal(privacyClass({ visibility: 'open', category: 'money' }, { money: 'open' }), 'c1', 'an explicit user setting does');
  assert.equal(privacyClass({ visibility: 'open', category: 'money' }, { money: 'private' }), 'c2');
});

test('the level-based WORKER and EXTERNAL groups decide exactly as before, over the whole grid', () => {
  for (const g of [WORKER_GROUP, EXTERNAL_GROUP]) assert.deepEqual(validateGroup(g), []);
  let n = 0;
  for (const [now, before] of [[WORKER_GROUP, BEFORE_WORKER], [EXTERNAL_GROUP, BEFORE_EXTERNAL]] as const) {
    for (const action of ['memory:Read', 'memory:Forget', 'memory:Write']) {
      for (const visibility of ['open', 'private', 'sealed'] as const) {
        for (const category of [null, 'health', 'money', 'intimacy', 'trauma', 'others']) {
          for (const subject of ['user', 'person:p1']) {
            for (const kind of ['fact', 'plan', 'event']) {
              for (const surface of SURFACES) {
                for (const markedSource of [false, true]) {
                  for (const topical of [false, true]) {
                    const item = { item_id: 'i1', visibility, category, subject, kind } as never;
                    const ctx = { surface, markedSource, topical };
                    const a = evaluate(role(now), action, item, ctx);
                    const b = evaluate(role(before), action, item, ctx);
                    assert.equal(a.allow, b.allow, `${now.name} ${action} ${visibility}/${category}/${subject}/${kind} ${surface} m=${markedSource}`);
                    assert.equal(a.view, b.view);
                    n++;
                  }
                }
              }
            }
          }
        }
      }
    }
  }
  assert.ok(n > 10_000, `${n} decisions compared`);
});

test('an explicit user setting moves a category to c1 for the roles (the designed change)', () => {
  const item = { item_id: 'i1', visibility: 'open', category: 'money', subject: 'user', kind: 'fact' } as never;
  assert.equal(evaluate(role(WORKER_GROUP), 'memory:Read', item, { surface: 'turn' }).allow, false);
  assert.equal(evaluate(role(WORKER_GROUP), 'memory:Read', item, { surface: 'turn', privacy: { money: 'open' } }).allow, true);
});

test('valise inspect shows the level', async () => {
  const { db, path, session } = freshStore();
  const rec = appendRecord(db, { session_id: session, role: 'user', source: 'user', content: '我对花粉过敏。', ts: 100 }).record_id;
  const it = createItem(db, { partition: 'user', kind: 'fact', gist: '对花粉过敏', source_type: 'user_stated', status: 'confirmed', visibility: 'open', category: 'health', evidence: [rec] });
  db.close();
  let out = '';
  const io = { out: (t: string) => void (out += t), err: () => {}, confirm: async () => false, env: {} };
  assert.equal(await runCli(['--db', path, 'inspect', 'item', it.item_id], io), 0);
  assert.match(out, /visibility: open {3}level: c2/);
  out = '';
  assert.equal(await runCli(['--db', path, 'inspect', 'items'], io), 0);
  assert.match(out, /\[c2\]/);
});

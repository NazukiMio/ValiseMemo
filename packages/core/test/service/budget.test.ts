import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { estimateTokens } from '../../src/retrieve/tokens.ts';
import { MemoryService } from '../../src/service/api.ts';
import { type Db } from '../../src/store/db.ts';
import { createItem } from '../../src/store/items.ts';
import { appendRecord, openSession } from '../../src/store/records.ts';
import { BUDGETS, budgetStatusLines, loadServiceConfig, resolveBudgets, type ServiceConfig } from '../../src/service/config.ts';
import { freshStore } from '../helpers.ts';

const NOW = 1_790_000_000;

/** 80 synthetic preference items that all match the probe turn ("garden"). */
function seed80(db: Db): void {
  const s = openSession(db, 'seed', NOW - 100);
  for (let i = 0; i < 80; i++) {
    const gist = `Prefers garden task number ${i}: water the ${['roses', 'ferns', 'herbs', 'tulips'][i % 4]} before sunrise and keep notes`;
    const rec = appendRecord(db, { session_id: s, role: 'user', source: 'user', content: gist, ts: NOW - 100 });
    createItem(db, {
      partition: 'user', kind: 'preference', gist, source_type: 'user_stated', status: 'confirmed', importance: 2,
      evidence: [rec.record_id], aliases: ['garden'],
    });
  }
}

function run(cfg: ServiceConfig) {
  const { db } = freshStore();
  seed80(db);
  const svc = new MemoryService(db, cfg);
  const open = svc.sessionOpen({ agent: 'claude-code', host_session_id: 'b', now: NOW });
  const user = svc.turnUser({ session_id: open.session_id, text: 'Help me plan the garden today', now: NOW + 5 });
  const tool = svc.turnTool({ session_id: open.session_id, tool_name: 'Bash', tool_input: { command: 'garden' }, now: NOW + 6 });
  return { db, open, user, tool };
}

test('each budget level keeps the injected tokens within the budget and grows with it', () => {
  let prev = -1;
  for (const turn_tokens of [0, 250, 500, 1000, 2000, 4000]) {
    const { user } = run({ budgets: { turn_tokens } });
    const tokens = estimateTokens(user.context);
    assert.ok(tokens <= turn_tokens, `budget ${turn_tokens}: injected ${tokens}`);
    assert.ok(tokens >= prev, `budget ${turn_tokens}: ${tokens} < previous ${prev}`);
    if (turn_tokens > 0) assert.ok(tokens > 0, `budget ${turn_tokens}: nothing injected`);
    prev = tokens;
  }
});

test('budgets above the default are honored up to max_chars; a max_chars cut is reported and audited', () => {
  const big = run({ budgets: { turn_tokens: 4000 } });
  assert.ok(estimateTokens(big.user.context) > BUDGETS.turn_tokens, 'a 4000 budget injects more than the 1500 default');
  assert.equal(big.user.cut, undefined);
  const capped = run({ budgets: { turn_tokens: 4000, max_chars: 1200 } });
  assert.ok(capped.user.context.length <= 1200);
  assert.equal(capped.user.cut, 'max_chars');
  const row = capped.db.prepare("SELECT target, after FROM audit_log WHERE action = 'injection_cut'").get() as { target: string; after: string };
  assert.equal(row.target, capped.user.injection_id);
  assert.equal(JSON.parse(row.after).budget_tokens, 4000);
  // A cut by the token budget alone is not a max_chars cut.
  assert.equal(run({ budgets: { turn_tokens: 250 } }).user.cut, undefined);
});

test('budget 0 means no memory in the context, but records are still written', () => {
  const { db, open, user, tool } = run({ budgets: { profile_tokens: 0, turn_tokens: 0 } });
  assert.equal(open.context, '');
  assert.equal(user.context, '');
  assert.equal(tool.context, '');
  assert.ok((db.prepare("SELECT count(*) n FROM records WHERE source_agent = 'claude-code'").get() as { n: number }).n >= 1);
  const svc = new MemoryService(db, { budgets: { profile_tokens: 0, turn_tokens: 0 } });
  const s = svc.sessionOpen({ agent: 'claude-code', host_session_id: 'z', now: NOW + 50 });
  svc.turnUser({ session_id: s.session_id, text: 'garden again', now: NOW + 51 });
  svc.turnAssistant({ session_id: s.session_id, text: 'ok', now: NOW + 52 });
  assert.ok((db.prepare("SELECT count(*) n FROM records WHERE role = 'assistant'").get() as { n: number }).n >= 1);
});

test('the guide is omitted only when profile_tokens is 0', () => {
  assert.match(run({ budgets: { turn_tokens: 0 } }).open.context, /<memory-guide>/);
  assert.equal(run({ budgets: { profile_tokens: 0 } }).open.context, '');
});

test('invalid budgets are rejected with a clear message', () => {
  const dir = mkdtempSync(join(tmpdir(), 'valise-budget-'));
  try {
    const store = join(dir, 'm.db');
    const load = (budgets: unknown) => { writeFileSync(join(dir, 'valise.json'), JSON.stringify({ budgets })); return loadServiceConfig(store); };
    assert.throws(() => load({ turn_tokens: -1 }), /turn_tokens: must be a non-negative integer/);
    assert.throws(() => load({ turn_tokens: 1.5 }), /non-negative integer/);
    assert.throws(() => load({ turn_tokens: '500' }), /non-negative integer/);
    assert.throws(() => load({ max_chars: 9501 }), /max_chars: 9501 exceeds the limit of 9500/);
    assert.throws(() => load({ turns: 5 }), /unknown key/);
    assert.throws(() => load([1]), /expected an object/);
    assert.deepEqual(load({ max_chars: 9500, turn_tokens: 0 }).budgets, { max_chars: 9500, turn_tokens: 0 });
    assert.throws(() => resolveBudgets({ budgets: { profile_tokens: -5 } }), /non-negative/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('defaults are unchanged when budgets is absent, and status lists only non-default budgets', () => {
  assert.deepEqual(resolveBudgets({}), { profile_tokens: 800, turn_tokens: 1500, standing_tokens: 300, max_chars: 9500, care_tokens: 150, agenda_tokens: 120, agenda_own_tokens: 200 });
  assert.deepEqual(budgetStatusLines({}), []);
  assert.deepEqual(budgetStatusLines({ budgets: { turn_tokens: 1500, profile_tokens: 0 } }), ['profile_tokens 0 (preset 800)']);
  assert.deepEqual(resolveBudgets({ preset: 'light' }), { profile_tokens: 500, turn_tokens: 1000, standing_tokens: 300, max_chars: 9500, care_tokens: 100, agenda_tokens: 120, agenda_own_tokens: 200 });
  assert.deepEqual(budgetStatusLines({ preset: 'light' }), [], 'a preset is not an override');
});

// C3: one preset sets every user-facing knob; explicit valise.json keys win; the default preset keeps a confirmed
// private condition in view of the assistant.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MemoryService } from '../../src/service/api.ts';
import { agentOptions, effectiveCues, effectiveUse, resolveBudgets, type ServiceConfig } from '../../src/service/config.ts';
import { PRESETS, resolvePreset } from '../../src/service/presets.ts';
import { createItem } from '../../src/store/items.ts';
import { appendRecord, openSession } from '../../src/store/records.ts';
import type { Db } from '../../src/store/db.ts';
import { freshStore } from '../helpers.ts';

const NOW = 1_790_000_000;

function privateHealth(db: Db, gist: string) {
  const s = openSession(db, 'seed', NOW - 100);
  const rec = appendRecord(db, { session_id: s, role: 'user', source: 'user', content: gist, ts: NOW - 100 });
  return createItem(db, {
    partition: 'user', kind: 'fact', gist, source_type: 'user_stated', status: 'confirmed', importance: 3,
    visibility: 'private', category: 'health', evidence: [rec.record_id],
  } as never);
}

test('presets: each sets policy, care area, extra calls, budgets and forget mode; no preset means warm', () => {
  assert.equal(resolvePreset({}).name, 'warm');
  assert.ok(resolvePreset({}).defaulted);
  for (const name of ['warm', 'careful', 'light'] as const) {
    const cfg: ServiceConfig = { preset: name };
    const v = PRESETS[name].values;
    assert.equal(agentOptions(cfg, 'claude-code').main_policy, v.main_policy);
    assert.equal(effectiveCues(cfg), v.cues);
    assert.equal(effectiveUse(cfg), v.use);
    const b = resolveBudgets(cfg);
    assert.deepEqual([b.profile_tokens, b.turn_tokens, b.care_tokens], [v.profile_tokens, v.turn_tokens, v.care_tokens]);
  }
  assert.throws(() => resolvePreset({ preset: 'cosy' }), /must be one of warm, careful, light/);
});

test('presets: explicit keys win and are reported as overrides; a per-host main_policy still wins over both', () => {
  const cfg: ServiceConfig = { preset: 'light', compile: { cues: true }, privacy: { main_policy: 'topic' }, budgets: { care_tokens: 200 } };
  const r = resolvePreset(cfg);
  assert.deepEqual(r.overridden.sort(), ['care_tokens', 'cues', 'main_policy']);
  assert.equal(effectiveCues(cfg), true);
  assert.equal(effectiveUse(cfg), false);
  assert.equal(resolveBudgets(cfg).care_tokens, 200);
  assert.equal(agentOptions(cfg, 'claude-code').main_policy, 'topic');
  assert.equal(agentOptions({ ...cfg, agents: { hermes: { main_policy: 'care' } } }, 'hermes').main_policy, 'care');
});

test('warm (default): a confirmed "我有抑郁症" is in the session profile the assistant gets; careful keeps it out until the topic comes up', () => {
  for (const [preset, inProfile] of [[undefined, true], ['careful', false]] as const) {
    const { db } = freshStore();
    privateHealth(db, '我有抑郁症，正在接受治疗');
    const svc = new MemoryService(db, preset ? { preset } : {});
    const s = svc.sessionOpen({ agent: 'claude-code', host_session_id: `p-${preset}`, now: NOW });
    assert.equal(/我有抑郁症/.test(s.context), inProfile, `${preset ?? 'warm'}: ${s.context.slice(-300)}`);
    if (!inProfile) {
      const t = svc.turnUser({ session_id: s.session_id, text: '我最近抑郁症又有点反复，周末该怎么安排？', now: NOW + 1 });
      assert.match(t.context, /我有抑郁症/, 'careful: shown once the conversation touches the topic');
    }
  }
});

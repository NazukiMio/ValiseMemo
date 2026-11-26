// BETA-1: cues are on by default (open items; private items stay off on a cloud route), off only with `cues: false`.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { effectiveCues, validateCompileRoute } from '../../src/service/config.ts';
import { cueEligibleItems } from '../../src/compile/cues.ts';
import { appendRecord, openSession } from '../../src/store/records.ts';
import { createItem } from '../../src/store/items.ts';
import { freshStore } from '../helpers.ts';

test('cues: on by default (preset warm) unless the compile config says cues: false', () => {
  assert.equal(effectiveCues({}), true);
  assert.equal(effectiveCues({ compile: {} }), true);
  assert.equal(effectiveCues({ compile: { cues: true } }), true);
  assert.equal(effectiveCues({ compile: { cues: false } }), false);
  assert.throws(() => validateCompileRoute({ cues: 'yes' }), /cues: must be true or false/);
});

test('the default still keeps private items out of the cue pass on a cloud route', () => {
  const { db } = freshStore();
  const now = 1_790_000_000;
  const s = openSession(db, 'seed', now - 100);
  const mk = (gist: string, visibility: 'open' | 'private') => {
    const r = appendRecord(db, { session_id: s, role: 'user', source: 'user', content: gist, ts: now - 100 });
    return createItem(db, { partition: 'user', kind: 'fact', gist, source_type: 'user_stated', status: 'confirmed', importance: 2, visibility, evidence: [r.record_id] });
  };
  const open = mk('Likes tea', 'open');
  mk('Allergic to shellfish', 'private');
  assert.deepEqual(cueEligibleItems(db, { location: 'cloud' }, now).map((i) => i.item_id), [open.item_id]);
});

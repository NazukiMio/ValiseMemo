import assert from 'node:assert/strict';
import { test } from 'node:test';
import { GROUPS, groupOf, loadDataset, parseDate } from './dataset.mjs';
import { draw, emptyLedger, markScored, promote, counts } from './ledger.mjs';
import { allocate, InsufficientUnused } from './sample.mjs';
import { FIXTURE } from './run.mjs';

const qs = loadDataset(FIXTURE);

test('same seed gives same ids, another seed may differ, groups hold perGroup each', () => {
  const a = draw(emptyLedger(), qs, 'alpha', 2);
  const b = draw(emptyLedger(), qs, 'alpha', 2);
  assert.deepEqual(a.ids, b.ids);
  for (const g of GROUPS) assert.equal(a.groups[g].length, 2, g);
  assert.equal(a.ids.length, 10);
  const many = new Set(Array.from({ length: 8 }, (_, i) => draw(emptyLedger(), qs, `s${i}`, 2).ids.join()));
  assert.ok(many.size > 1, 'different seeds draw different samples');
});

test('abstention questions only fill the abstention group; IE has sub-rows', () => {
  const s = draw(emptyLedger(), qs, 'x', 2);
  assert.ok(s.groups.abstention.every((id) => id.endsWith('_abs')));
  for (const g of GROUPS.filter((g) => g !== 'abstention')) assert.ok(s.groups[g].every((id) => !id.endsWith('_abs')));
  assert.equal(Object.values(s.subtypes).flat().length, 2);
});

test('allocate splits proportionally (12 over 70/56/30 sized pools)', () => {
  assert.deepEqual(allocate(12, { a: 70, b: 56, c: 30 }), { a: 6, b: 4, c: 2 });
});

test('scored ids are never drawn again; insufficient unused ids refuse with the group named', () => {
  const ledger = emptyLedger();
  const first = draw(ledger, qs, 'one', 1);
  markScored(ledger, { runId: 'r1', seed: 'one', date: '2026-01-01', ids: first.ids });
  const second = draw(ledger, qs, 'two', 1);
  assert.equal(second.ids.filter((id) => first.ids.includes(id)).length, 0);
  markScored(ledger, { runId: 'r2', seed: 'two', date: '2026-01-02', ids: second.ids });
  assert.throws(() => draw(ledger, qs, 'three', 2), (e) => e instanceof InsufficientUnused && /not enough unused questions in group \w+/i.test(e.message));
  assert.throws(() => markScored(ledger, { runId: 'r3', seed: 'x', date: 'd', ids: first.ids }), /status is scored/);
});

test('promote moves a reported run to dev; counts reflect statuses; ledger holds ids only', () => {
  const ledger = emptyLedger();
  const s = draw(ledger, qs, 'p', 1);
  markScored(ledger, { runId: 'r1', seed: 'p', date: '2026-01-01', ids: s.ids });
  assert.equal(counts(ledger).scored, 5);
  promote(ledger, 'r1');
  assert.equal(counts(ledger).dev, 5);
  const text = JSON.stringify(ledger);
  for (const q of qs) assert.ok(!text.includes(q.question), 'no question text in the ledger');
});

test('dates parse as UTC seconds; groupOf follows the _abs suffix', () => {
  assert.equal(parseDate('2023/05/20 (Sat) 02:21'), Date.UTC(2023, 4, 20, 2, 21) / 1000);
  assert.equal(groupOf({ question_id: 'x_abs', question_type: 'multi-session' }), 'abstention');
  assert.throws(() => groupOf({ question_id: 'y', question_type: 'nope' }));
});

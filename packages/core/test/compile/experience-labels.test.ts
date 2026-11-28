// LBL-1: the experience compile prompt defines category and visibility. Paired fixture (invented text): what must be
// labelled and what must pass. A stub reply returns the fixture label; the test checks the prompt text, the parse, the
// preset mapping and the stored item. The label the live model picks is measured in the lab, not here.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { applyExperienceBatch, EXPERIENCE_PROMPT_HASH, prepareExperienceBatch } from '../../src/compile/experience.ts';
import { privacyLevel, resolveConfig } from '../../src/retrieve/config.ts';
import { getItem } from '../../src/store/items.ts';
import { appendRecord } from '../../src/store/records.ts';
import { freshStore } from '../helpers.ts';

type Pair = { id: string; text: string; kind: string; category: string | null; visibility: 'open' | 'private'; must: string };
const PAIRS = (JSON.parse(readFileSync(new URL('../fixtures/labels/pairs.json', import.meta.url), 'utf8')) as { pairs: Pair[] }).pairs;
const NOW = Math.floor(Date.now() / 1000) - 1000;

function compile(mode: 'balanced' | 'local' | 'strict') {
  const { db, session } = freshStore();
  const rows = PAIRS.map((p, i) => appendRecord(db, { session_id: session, content: p.text, ts: NOW + i, role: 'user', source: 'user', sensitivity: 'normal' }));
  const config = { privacy_mode: mode };
  const prepared = prepareExperienceBatch(db, { now: NOW + 100, config })!;
  const reply = { changes: PAIRS.map((p, i) => ({ op: 'add', id: p.id, kind: p.kind, gist: p.text, status: 'confirmed',
    ...(p.category && { category: p.category }), visibility: p.visibility, evidence: [{ record_id: rows[i]!.record_id, quote: p.text }] })) };
  const result = applyExperienceBatch(db, JSON.parse(JSON.stringify(prepared)), reply);
  return { prepared, items: PAIRS.map((_, i) => getItem(db, result.created[i]!)!) };
}

test('prompt defines each category and the visibility default; hash pinned', () => {
  const { prepared } = compile('balanced');
  const system = prepared.request.system;
  for (const re of [/Category marks a sensitive item; omit it otherwise\./, /- health: a medical condition/, /"vegetarian" is not/,
    /- money: the user's own income/, /a supplier's terms/, /- intimacy: /, /- trauma: /, /- others: sensitive, but none of the above\./,
    /Visibility: open is the default\./, /Plain work, schedule and preference items stay open\./, /job search hidden from an employer/,
    /about \("self" or omitted/, /Each record carries its local date/, /ordinary open community volunteering/]) {
    assert.match(system, re);
  }
  assert.equal(EXPERIENCE_PROMPT_HASH, '3f7c2f0728f4');
});

test('balanced: lifestyle and business pairs stay open with no category; sensitive pairs are private', () => {
  const { items } = compile('balanced');
  PAIRS.forEach((p, i) => {
    const it = items[i]!;
    assert.equal(it.category ?? null, p.category, `${p.id} category`);
    assert.equal(it.visibility, p.visibility, `${p.id} visibility (${p.must})`);
    assert.equal(it.status, 'confirmed', `${p.id} status`);
    assert.equal(it.gist, p.text, `${p.id} gist kept verbatim`);
  });
});

test('preset mapping: balanced makes the four sensitive categories private, local keeps them open, no category is open', () => {
  const balanced = resolveConfig({ privacy_mode: 'balanced' });
  const local = resolveConfig({ privacy_mode: 'local' });
  for (const p of PAIRS) {
    const cat = p.category as Parameters<typeof privacyLevel>[1];
    assert.equal(privacyLevel(balanced, cat), cat ? 'private' : 'open', p.id);
    assert.equal(privacyLevel(local, cat), 'open', p.id);
  }
});

test('strict: a categorized pair becomes a private candidate; uncategorized pairs are stored as labelled', () => {
  const { items } = compile('strict');
  PAIRS.forEach((p, i) => {
    const it = items[i]!;
    if (p.category) {
      assert.equal(it.status, 'candidate', p.id);
      assert.equal(it.visibility, 'private', p.id);
    } else {
      assert.equal(it.status, 'confirmed', p.id);
      assert.equal(it.visibility, p.visibility, p.id);
    }
  });
});

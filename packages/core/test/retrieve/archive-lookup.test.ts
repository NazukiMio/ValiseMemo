import { test } from 'node:test';
import assert from 'node:assert/strict';
import { archiveLookup } from '../../src/retrieve/archive.ts';
import { appendRecord } from '../../src/store/records.ts';
import { freshStore } from '../helpers.ts';

const day = (d: number) => Date.UTC(2026, 9, d, 12) / 1000;

function seed() {
  const s = freshStore();
  const add = (role: 'user' | 'assistant' | 'tool', source: string, content: string, ts: number) =>
    appendRecord(s.db, { session_id: s.session, role, source, content, ts });
  const a = add('user', 'user', '我想把头像换成橘猫的样子，团子那种', day(3));
  const b = add('assistant', 'assistant', '好的，我先画一版橘猫头像草图', day(3));
  const c = add('user', 'user', '数据分析脚本报错了：KeyError: revenue', day(10));
  const d = add('tool', 'tool:bash', 'Traceback (most recent call last): KeyError: revenue', day(10));
  const e = add('user', 'user', '周末去爬山，路线选人少的', day(20));
  return { ...s, a, b, c, d, e };
}

test('archive_lookup finds raw records by Chinese words, English words and error text', () => {
  const { db, a, b, c, d, e } = seed();
  const ids = (q: string, o = {}) => archiveLookup(db, q, o).map((h) => h.record_id);
  assert.deepEqual(new Set(ids('头像')), new Set([a.record_id, b.record_id]));
  assert.deepEqual(ids('爬山路线'), [e.record_id]);
  assert.deepEqual(new Set(ids('KeyError revenue')), new Set([c.record_id, d.record_id]));
  assert.deepEqual(ids('完全不相关的量子色动力学'), []);
  assert.deepEqual(ids(''), []);
});

test('archive_lookup honors time_range (inclusive) and limit', () => {
  const { db, a, b, c, d } = seed();
  const ids = (q: string, o = {}) => archiveLookup(db, q, o).map((h) => h.record_id);
  assert.deepEqual(ids('KeyError', { time_range: { from: day(1), to: day(5) } }), []);
  assert.deepEqual(new Set(ids('KeyError', { time_range: { from: day(10) } })), new Set([c.record_id, d.record_id]));
  assert.deepEqual(new Set(ids('橘猫头像', { time_range: { to: day(3) } })), new Set([a.record_id, b.record_id]));
  assert.equal(ids('橘猫头像', { limit: 1 }).length, 1);
});

test('archive_lookup returns provenance so the caller can treat low-trust text as data', () => {
  const { db, d } = seed();
  const hit = archiveLookup(db, 'Traceback')[0]!;
  assert.equal(hit.record_id, d.record_id);
  assert.equal(hit.role, 'tool');
  assert.equal(hit.source, 'tool:bash');
  assert.equal(hit.trust, 'medium');
  assert.equal(hit.ts, day(10));
  const long = appendRecord(db, { session_id: hit.session_id, role: 'user', source: 'user', content: '咖啡'.repeat(500) });
  const cut = archiveLookup(db, '咖啡', { max_chars: 50 })[0]!;
  assert.equal(cut.record_id, long.record_id);
  assert.equal([...cut.excerpt].length, 51);
});

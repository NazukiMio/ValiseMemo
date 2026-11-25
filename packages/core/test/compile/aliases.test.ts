// M-fix-20: invented Chinese examples for aliases shared with eligible open memories.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createItem } from '../../src/store/items.ts';
import { appendRecord } from '../../src/store/records.ts';
import { recall } from '../../src/retrieve/recall.ts';
import { freshStore } from '../helpers.ts';

test('a shared shop alias cannot expose a private memory, including when the open item is excluded', () => {
  const { db, session } = freshStore();
  const record = (content: string) => appendRecord(db, { session_id: session, role: 'user', source: 'user', content }).record_id;
  const open = createItem(db, { partition: 'user', kind: 'fact', gist: '青叶书店每周二休息', source_type: 'user_stated', visibility: 'open', evidence: [record('青叶书店每周二休息')] });
  const privateItem = createItem(db, { partition: 'user', kind: 'plan', gist: '用户准备悄悄送朋友一幅水彩画作为惊喜', source_type: 'user_stated', visibility: 'private', aliases: ['青叶书店'], evidence: [record('我准备悄悄送朋友一幅水彩画作为惊喜')] });
  const query = '青叶书店什么时候营业？';
  const ids = (exclude: string[] = []) => recall(db, { query, trigger: 'user_message', exclude }).entries.map((e) => e.item.item_id);
  assert.ok(ids().includes(open.item_id), 'the open shop is recallable');
  assert.ok(!ids().includes(privateItem.item_id), 'the shared alias does not recall the private item');
  assert.ok(!ids([open.item_id]).includes(privateItem.item_id), 'an excluded open profile item still gates the alias');
  const genuine = recall(db, { query: '那幅水彩画的惊喜准备得怎么样了？', trigger: 'user_message' }).entries.map((e) => e.item.item_id);
  assert.ok(genuine.includes(privateItem.item_id), 'the private substantive topic remains recallable');
});

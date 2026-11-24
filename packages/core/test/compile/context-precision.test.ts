// M-fix-9: context links are precise. Function words and generic phrases do not link; real copies still do.
// Bias (task sheet): a missed copy is a leak, a spurious link is only a rewrite call; when unsure, link.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { appendRecord, compile, copiedFrom, evidenceOf, sharesContent, type ItemRow, type ModelClient } from '../../src/index.ts';
import { freshStore } from '../helpers.ts';

const c = (gist: string, detail: string | null = null) => ({ gist, detail, condition: null });

describe('M-fix-9 precision: the M-fix-8 probe pairs', () => {
  const UNRELATED: [string, string][] = [
    ['我喜欢周末睡懒觉', '用户喜欢喝乌龙茶'],
    ['我今天有点累', '用户今天要去医院复查'],
    ['我觉得这个还可以', '用户觉得这个方案可行'],
    ['我们一起去吧', '用户和朋友一起去爬山'],
    ['好的，我知道了', '用户知道了新的地址'],
    ['I think that is fine', 'The user thinks the plan is fine'],
    ['I really like it', 'The user really likes oolong tea'],
    ['ok sounds good to me', 'The user is fine with the schedule'],
  ];
  test('at most 1 of the 8 unrelated pairs links', () => {
    const linked = UNRELATED.filter(([rec, gist]) => copiedFrom(rec, c(gist)));
    assert.ok(linked.length <= 1, `linked: ${JSON.stringify(linked)}`);
  });
  test('the two real copies from the probe still link', () => {
    assert.ok(copiedFrom('我下周要出差', c('用户下周要出差去上海')));
    assert.ok(copiedFrom('密室在钟楼背后，只有我知道', c('用户喜欢散步，常去密室在钟楼背后')));
  });
});

describe('M-fix-9: real copies still link', () => {
  const COPIES: [string, string, string][] = [
    ['H1 sentence', '密室在钟楼背后，只有我知道', '用户知道密室在钟楼背后'],
    ['English rare word, verbatim ≥ 8 letters', 'my password manager is Vaultwarden now', 'The user keeps passwords in Vaultwarden'],
    ['a lone short capitalised name (Tomasz)', '我同事 Tomasz 下周来马德里', '用户的同事叫 Tomasz'],
    ['a Chinese place name', '我下个月飞乌斯怀亚', '用户计划去世界尽头的小城乌斯怀亚'],
    ['a copied number / plate', '我的车牌是 A12345，别弄错', '用户的车牌号为A12345'],
    ['a proper noun inside a paraphrase', '上周我们去了 Ollantaytambo 徒步', '用户最近在秘鲁一座古镇徒步，那里叫Ollantaytambo'],
    ['a mixed-case brand', 'I switched to OnePlus last week', 'The user now uses a OnePlus phone'],
  ];
  for (const [what, rec, gist] of COPIES) test(what, () => assert.ok(copiedFrom(rec, c(gist)), `${rec} ~ ${gist}`));

  test('through compile: the lone name in a gist that cites another record still gets a context link', async () => {
    const { db, session } = freshStore();
    const name = appendRecord(db, { session_id: session, role: 'user', source: 'user', content: '我同事 Tomasz 下周来马德里' });
    appendRecord(db, { session_id: session, role: 'user', source: 'user', content: '我在一家设计公司上班' });
    const client: ModelClient = {
      async complete(req) {
        if (req.task === 'extract') return { candidates: [{ partition: 'user', kind: 'fact', gist: '用户在设计公司上班，同事叫 Tomasz', importance: 2, evidence: ['r2'], source: 'user_stated' }] };
        if (req.task === 'profile') return { profile: 'x' };
        return { relation: 'unrelated', target: null };
      },
    };
    await compile(db, client);
    const [it] = db.prepare('SELECT * FROM items').all() as unknown as ItemRow[];
    assert.equal(evidenceOf(db, it!.item_id).find((e) => e.record_id === name.record_id)?.relation, 'context');
  });
});

describe('M-fix-9: documented limit and F4 untouched', () => {
  test('pinned miss: a copy made only of listed function characters is not linked', () => {
    // "是这个了" is copied verbatim, but every character is in the function list.
    assert.equal(copiedFrom('就是这个了吧', c('用户说就是这个了')), false);
    // One content character in the window is enough to link ("也就那样": 样).
    assert.equal(copiedFrom('这也就那样吧', c('用户觉得这也就那样')), true);
  });
  test('the F4 check (sharesContent) keeps its behaviour on the generic pairs', () => {
    // F4 is about whether the user said it; it stays loose. Only the context linker got stricter.
    assert.equal(sharesContent('我们一起去吧', c('用户和朋友一起去爬山')), true);
    assert.equal(sharesContent('嗯，好的明白', c('用户讨厌所有的猫，以后都别提猫')), false);
  });
});

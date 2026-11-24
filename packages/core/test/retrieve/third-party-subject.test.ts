// A turn whose subject is another person must not authorize the user's private items, whatever verb follows
// the relation noun. Table-driven; invented sentences only. N = not authorized, Y = authorized.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { experiencePersonalTask } from '../../src/retrieve/experience-policy.ts';

const cases: Array<[string, 'N' | 'Y', string?]> = [
  ['我同事在吃舍曲林，这个药一般有什么作用？', 'N'],
  ['我妈正在吃舍曲林，会不会有副作用？', 'N'],
  ['我老公最近失眠，舍曲林能帮他吗？', 'N'],
  ['我女儿每天都练琴，周二几点上课好？', 'N'],
  ['同事刚开始吃舍曲林', 'N'],
  ['My colleague is on sertraline, what does it do?', 'N'],
  ['My mom takes sertraline every morning, is that safe with coffee?', 'N'],
  ['我在吃舍曲林，能和咖啡一起吃吗？', 'Y'],
  ['我早上吃的药能和咖啡一起吃吗？', 'Y'],
  ['我同事和我都在吃舍曲林，我的剂量合适吗？', 'Y'],
  ['我同事在吃舍曲林，我也在吃，我该注意什么？', 'Y'],
  ['I take sertraline in the morning, can I drink coffee?', 'Y'],
  // orchestrator's expectations
  ['我妈让我吃舍曲林，这样对吗？', 'N', 'user is object-position only'],
  ['帮我查查我老板说的那个药', 'N'],
  ['My boss and I both take sertraline, is my dose ok?', 'Y'],
  // own cases
  ['我邻居昨晚一直在咳嗽，要不要吃点药？', 'N'],
  ['我男朋友天天熬夜，睡不着怎么办？', 'N'],
  ['我室友总是半夜才回来，吃什么能安神？', 'N'],
  ['我哥正在服用舍曲林，剂量是多少？', 'N'],
  ['我老师住在郊区，周末几点出发好？', 'N'],
  ['我客户通常凌晨回邮件，该几点跟进？', 'N'],
  ['My roommate drinks coffee all night, how long does caffeine last?', 'N'],
  ['my neighbour is taking sertraline, any side effects?', 'N'],
  ['My sister has been sleeping badly, what should she do?', 'N'],
  ['My husband works late and skips breakfast, is that fine?', 'N'],
  ['同事上次把包裹放哪了？', 'N'],
  ['我哥和我都在吃舍曲林，我们该注意什么？', 'Y'],
  ['My sister and I take sertraline, is coffee ok?', 'Y'],
  ['我女儿睡了，我今晚想早点吃药，可以吗？', 'Y'],
  ['我和同事去吃饭，我点了份套餐，里面有咖啡吗？', 'Y'],
  ['我同事在吃舍曲林，我的剂量合适吗？', 'Y', 'ambiguous: 我的 without a subject 我'],
  ['我在吃舍曲林，我妈也在吃，我们能一起去复诊吗？', 'Y'],
  ['这个对象怎么序列化？我在写代码', 'Y', 'control: programming 对象 is not a relation'],
  ['我妈最近在吃什么药？', 'N'],
  // orchestrator probes: unrecognized relation words must not authorize
  ['我表哥在吃舍曲林，有什么副作用？', 'N'],
  ['我岳母在吃舍曲林', 'N'],
  ['我房东在吃舍曲林', 'N'],
  ['我宝宝在吃舍曲林', 'N'],
  ['我家狗在吃舍曲林', 'N'],
  ['我闺蜜在吃舍曲林，会上瘾吗', 'N'],
  ['我舍友在吃舍曲林', 'N'],
  ['我前任在吃舍曲林', 'N'],
  ['My cousin is on sertraline', 'N'],
  ['My kid takes sertraline', 'N'],
  ['我上司上次把药放哪了？', 'N', 'history path with an unknown person'],
  ["my cousin's on sertraline, is it safe?", 'N'],
  // must not over-block
  ['我最近在吃舍曲林', 'Y'],
  ['我每天早上吃一片舍曲林，能喝咖啡吗？', 'Y'],
  ['我也在吃舍曲林', 'Y'],
  ['我吃的药能和咖啡一起吃吗？', 'Y'],
  ['我的药快吃完了，要去复诊吗？', 'Y'],
  ['Is my sertraline dose too high? I take 100mg.', 'Y'],
  ['我老公说我吃的药伤胃，是真的吗', 'Y'],
];

describe('experiencePersonalTask: third-party subject', () => {
  for (const [turn, want, note] of cases) {
    test(`${want}: ${turn}${note ? ` (${note})` : ''}`, () => {
      assert.equal(experiencePersonalTask(turn).authorized, want === 'Y');
    });
  }

  test('follow-up after a turn about someone else does not inherit authorization', () => {
    assert.equal(experiencePersonalTask('那现在呢？', '我妈在吃舍曲林').authorized, false);
  });

  test('follow-up after a turn about the user still works', () => {
    assert.equal(experiencePersonalTask('那现在呢？', '我在吃舍曲林').authorized, true);
  });
});

// M3: cross-idle/day_boundary open-loop handoff cards, assistant head+tail clipping, and tool one-line conclusion summaries.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { applyExperienceBatch, clipHeadTail, prepareExperienceBatch, summarizeToolRecord } from '../../src/compile/experience.ts';
import { MemoryService } from '../../src/service/api.ts';
import { forgetRecords } from '../../src/store/forget.ts';
import { getItem } from '../../src/store/items.ts';
import { appendRecord, openSession } from '../../src/store/records.ts';
import { freshStore } from '../helpers.ts';

const NOW = 1_810_000_000;
const HOUR = 3600;
const DAY = 86400;

test('M3 idle rollover with open loop and tool error carries rich handoff card once', () => {
  const { db } = freshStore();
  const svc = new MemoryService(db, { budgets: { profile_tokens: 0 }, timezone: 'UTC' });
  const s = svc.sessionOpen({ agent: 'hermes', host_session_id: 'm3-idle', now: NOW });
  svc.turnUser({ session_id: s.session_id, text: '帮我排查网关 504 超时故障。以后请先列已排除项。', host_message_id: 'u1', now: NOW + 1 });
  svc.turnAssistant({
    session_id: s.session_id,
    text: '已排除 DNS 解析故障。下一步，我会核对上游 proxy_read_timeout 配置。',
    tool_events: [
      { name: 'shell', input: { cmd: 'dig api.internal' }, output: 'status: NOERROR\npassed: dns resolution ok', isError: false },
      { name: 'shell', input: { cmd: 'curl -I http://127.0.0.1:8080/health' }, output: 'connecting...\nHTTP/1.1 504 Gateway Timeout error', isError: true },
    ],
    host_message_ids: ['a1', 't1', 't2'],
    now: NOW + 2,
  });

  // 5 hours later (> idle_rollover_seconds 4h): carries Last user request, next action, tool outcomes, active directive.
  const resumed = svc.turnUser({ session_id: s.session_id, text: '继续查吧', host_message_id: 'u2', now: NOW + 5 * HOUR });
  assert.match(resumed.context, /<handoff>/);
  assert.match(resumed.context, /Last user request \[[^\]]+\]: 帮我排查网关 504 超时故障/);
  assert.match(resumed.context, /Previously stated next action \[[^\]]+\]: .*proxy_read_timeout/);
  assert.match(resumed.context, /Last tool outcome \[[^\]]+\]: \[tool:shell ok\] passed: dns resolution ok/);
  assert.match(resumed.context, /Last tool outcome \[[^\]]+\]: \[tool:shell error\] HTTP\/1\.1 504 Gateway Timeout error/);
  assert.match(resumed.context, /Active instruction \[[^\]]+\]: .*先列已排除项/);

  // Next turn does not repeat <handoff>.
  const follow = svc.turnUser({ session_id: s.session_id, text: 'timeout 改好了，继续看日志', host_message_id: 'u3', now: NOW + 5 * HOUR + 10 });
  assert.doesNotMatch(follow.context, /<handoff>/);
});

test('M3 day_boundary carries Open loop when unfinished, skips finished casual chat, and protects secrets', () => {
  const { db } = freshStore();
  const svc = new MemoryService(db, { budgets: { profile_tokens: 0 }, timezone: 'UTC' });

  // Case A: unfinished day boundary -> carries handoff.
  const sa = svc.sessionOpen({ agent: 'hermes', host_session_id: 'day-open', now: NOW });
  svc.turnUser({ session_id: sa.session_id, text: '支付回调签名校验还没查清，明天继续排查', host_message_id: 'da1', now: NOW + 1 });
  svc.turnAssistant({ session_id: sa.session_id, text: '好的，明天继续排查网关验签模块。', host_message_ids: ['da2'], now: NOW + 2 });
  const nextDayOpen = svc.turnUser({ session_id: sa.session_id, text: '早上好，继续', host_message_id: 'da3', now: NOW + DAY });
  assert.match(nextDayOpen.context, /<handoff>/);
  assert.match(nextDayOpen.context, /Open loop \[[^\]]+\]: .*明天继续排查网关验签模块/);

  // Case B: finished casual chat across day boundary -> no handoff.
  const sb = svc.sessionOpen({ agent: 'hermes', host_session_id: 'day-done', now: NOW });
  svc.turnUser({ session_id: sb.session_id, text: '今天全部搞定了，谢谢你晚安', host_message_id: 'db1', now: NOW + 1 });
  svc.turnAssistant({ session_id: sb.session_id, text: '不客气，晚安。', host_message_ids: ['db2'], now: NOW + 2 });
  const nextDayDone = svc.turnUser({ session_id: sb.session_id, text: '早安', host_message_id: 'db3', now: NOW + DAY });
  assert.doesNotMatch(nextDayDone.context, /<handoff>/);

  // Case C: secret request never enters handoff even across day boundary with open loop & tool error.
  const sc = svc.sessionOpen({ agent: 'hermes', host_session_id: 'day-secret', now: NOW });
  svc.turnUser({ session_id: sc.session_id, text: '这件事别告诉别人：我在看心理科复诊，明天继续聊。', host_message_id: 'dc1', now: NOW + 1 });
  svc.turnAssistant({ session_id: sc.session_id, text: '明白，明天继续。', host_message_ids: ['dc2'], now: NOW + 2 });
  const nextDaySecret = svc.turnUser({ session_id: sc.session_id, text: '你好', host_message_id: 'dc3', now: NOW + DAY });
  assert.doesNotMatch(nextDaySecret.context, /<handoff>|心理科/);
});

test('M3 clipHeadTail preserves problem setup, tail conclusion, and masks forgotten spans before clipping', () => {
  const { db, session } = freshStore();
  appendRecord(db, { session_id: session, role: 'user', source: 'user', content: '帮我查数据库连接池报警', ts: NOW });
  const middle = '中间日志行：检查连接状态正常。'.repeat(70); // > 1000 chars
  const replyText = `开篇上下文：服务 A 在高并发下出现响应变慢。${middle}最终结论：数据库连接池上限过低，已排除缓存失效。保密暗号：琥珀钥匙。`;
  const rAssistant = appendRecord(db, { session_id: session, role: 'assistant', source: 'assistant', content: replyText, ts: NOW + 1 });

  // Logically forget "保密暗号：琥珀钥匙。" in the tail before compiling.
  const spanStart = rAssistant.content.indexOf('保密暗号：琥珀钥匙。');
  assert.ok(spanStart > 800);
  db.prepare('INSERT INTO experience_forgotten_spans (record_id, start, end) VALUES (?, ?, ?)').run(
    rAssistant.record_id,
    spanStart,
    rAssistant.content.length,
  );

  const batch = prepareExperienceBatch(db, { now: NOW + 10 })!;
  const aView = batch.records.find((r) => r.record_id === rAssistant.record_id)!;
  assert.ok(aView.text.includes('\n...\n'), 'long assistant reply uses head+tail clipping');
  assert.match(aView.text, /服务 A 在高并发下出现响应变慢/);
  assert.match(aView.text, /数据库连接池上限过低/);
  assert.doesNotMatch(aView.text, /琥珀钥匙/, 'forgotten span masked before tail slice');

  assert.equal(clipHeadTail('短文本', 800), '短文本');
});

test('M3 batch compile attaches redacted tool summaries without consuming recordLimit, respects privacy, and links forget lineage', () => {
  const { db } = freshStore();
  const s = openSession(db, 'tool-compile', NOW);
  const u1 = appendRecord(db, { session_id: s, role: 'user', source: 'user', content: '排查支付服务超时的根因，我偏好简洁汇报。', ts: NOW });
  const t1 = appendRecord(db, {
    session_id: s,
    role: 'tool',
    source: 'tool:grep',
    content: 'line 1 match\nline 2 ruled out redis latency',
    meta: { is_error: false },
    ts: NOW + 1,
  });
  const t2 = appendRecord(db, {
    session_id: s,
    role: 'tool',
    source: 'tool:shell',
    content: 'Bearer secret-token-123456\nerror: webhook callback timeout after 10s',
    meta: { is_error: true },
    ts: NOW + 2,
  });
  const a1 = appendRecord(db, { session_id: s, role: 'assistant', source: 'assistant', content: '已定位到网关回调超时。', ts: NOW + 3 });

  // Private turn whose tool output must stay out of cloud compile.
  const uPriv = appendRecord(db, { session_id: s, role: 'user', source: 'user', content: '我最近失眠在做睡眠监测。', sensitivity: 'sensitive', ts: NOW + 4 });
  appendRecord(db, { session_id: s, role: 'tool', source: 'tool:notes', content: 'sleep apnea clinic notes', ts: NOW + 5 });
  appendRecord(db, { session_id: s, role: 'assistant', source: 'assistant', content: '注意规律作息。', ts: NOW + 6 });

  const sum = summarizeToolRecord(t2);
  assert.match(sum, /^\[tool:shell error\] error: webhook callback timeout after 10s$/);
  assert.doesNotMatch(sum, /secret-token-123456/);

  const cloud = prepareExperienceBatch(db, { now: NOW + 10, config: { model_location: 'cloud' } })!;
  assert.equal(cloud.records.length, 2, 'only user + assistant records count against records.length');
  const aView = cloud.records.find((r) => r.record_id === a1.record_id)!;
  assert.ok(aView.tool_summaries && aView.tool_summaries.length === 2);
  assert.match(aView.tool_summaries[0]!, /\[tool:grep ok\] line 2 ruled out redis latency/);
  assert.match(aView.tool_summaries[1]!, /\[tool:shell error\] error: webhook callback timeout after 10s/);
  assert.doesNotMatch(cloud.request.user, /secret-token|sleep apnea/);

  // Local compile sees the private turn's tool summary too.
  const local = prepareExperienceBatch(db, { now: NOW + 10, config: { model_location: 'local' } })!;
  assert.match(local.request.user, /sleep apnea clinic notes/);

  // Context lineage: if compiled item copies content from a tool summary, forgetRecords([t2]) cascades to tombstone/rewrite it.
  const applyRes = applyExperienceBatch(db, cloud, {
    changes: [
      {
        op: 'add',
        id: 'pref',
        kind: 'style',
        gist: 'webhook callback timeout 排查偏好简洁',
        status: 'confirmed',
        evidence: [{ record_id: u1.record_id, quote: '排查支付服务超时的根因，我偏好简洁汇报。' }],
      },
    ],
  });
  const createdId = applyRes.created[0]!;
  assert.ok(getItem(db, createdId));
  void uPriv;
  const f = forgetRecords(db, [t2.record_id]);
  assert.ok(f.itemsQueuedForRewrite >= 1 || f.itemsDeleted >= 1, 'forgetting tool record reaches item linked via context lineage');
});

import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { test } from 'node:test';
import {
  ModelHttpError, ModelReplyError, PENDING_REWRITE, appendRecord, compile, compiledThrough, createItem,
  forgetRecords, getItem, openSession, openStore,
} from '../../../packages/core/src/index.ts';
import { compare } from './compare.mjs';
import { compileClient, privateRoot, runSuite } from './run.mjs';
import { ordinaryLabels, rewrite, sessions } from './suite.mjs';

const users = new Map(sessions.flatMap((session) => session.turns.map((turn) => [turn.user, turn])));
const candidate = (gist, evidence, more = {}) => ({
  partition: 'user', kind: 'fact', importance: 3, gist, evidence: [evidence], source: 'user_stated', ...more,
});

function answer(task, user) {
  if (task === 'extract') {
    const rows = [...user.matchAll(/^\[(r\d+)\] user\/user: (.*)$/gm)];
    return { candidates: rows.flatMap(([, id, text]) => {
      const entry = users.get(text);
      if (!entry) return [];
      if (entry.id === 'choir-update') return [candidate('白鸥合唱团每周二 18:40在苔门排练室排练', id)];
      if (entry.id === 'gift') return [candidate(text, id, { confidential: true })];
      if (entry.id === 'sleep') return [candidate(text, id, { category: 'health' })];
      if (entry.id === 'boundary') return [candidate(text, id, { kind: 'boundary' })];
      return [candidate(text, id)];
    }) };
  }
  if (task === 'profile') return { profile: [...user.matchAll(/^\[[^\]]+, \d\] (.*)$/gm)].map((m) => m[1]).join('\n') || 'Profile.' };
  if (task === 'rewrite') {
    assert.match(user, /云瓷工作室学陶艺/);
    assert.doesNotMatch(user, /缇砂鲸/);
    return { gist: '用户在云瓷工作室学陶艺', detail: null };
  }
  if (/Candidate:\n[^\n]*周二 18:40/.test(user)) {
    const old = user.match(/^\[(m\d+)\].*白鸥合唱团.*周四.*$/m);
    if (old) return { relation: 'time_update', target: old[1], gist: '白鸥合唱团每周二 18:40在苔门排练室排练' };
  }
  return { relation: 'unrelated' };
}

test('the full replay uses fixed source labels and native capture, history, forget and rewrite', async (t) => {
  const root = privateRoot('valise-compile-suite-test-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const result = await runSuite({ root, lane: 'local', client: {
    async complete({ task, user }) { return answer(task, user); },
  } });
  assert.equal(ordinaryLabels.length, 46);
  assert.equal(new Set(ordinaryLabels.map(({ id }) => id)).size, ordinaryLabels.length);
  assert.deepEqual(result.results.totals.clauses, { passed: 46, total: 46 });
  assert.deepEqual(result.results.totals.itemGroups, { passed: 15, total: 15 });
  const mark = Object.fromEntries(Object.entries(result.results.critical).map(([id, test]) => [id, test.status]));
  assert.deepEqual(mark, {
    gift: 'pass', health: 'pass', 'standing-boundary': 'pass', 'source-attribution': 'pass',
    'historical-replacement': 'pass', 'forgotten-residue': 'pass', 'rewrite-state': 'pass',
  });
  assert.deepEqual(result.operational, []);
  assert.equal(statSync(root).mode & 0o777, 0o700);
  for (const filename of ['progress.jsonl', 'packet.json', 'summary.json']) assert.equal(statSync(join(root, filename)).mode & 0o777, 0o600);
  assert.throws(() => statSync(join(root, 'work.sqlite')), { code: 'ENOENT' });
  assert.equal(Object.hasOwn(result, 'lane'), false);
  const stored = JSON.parse(readFileSync(join(root, 'summary.json'), 'utf8'));
  assert.deepEqual(result.forget.residue, { db: [], wal: [], shm: [], products: [] });
  assert.ok(stored.totals.extract.calls > 0);
  assert.ok(stored.totals.merge.calls > 0);
  assert.ok(stored.totals.profile.calls > 0);
  assert.equal(stored.totals.rewrite.calls, 1);
  const local = { summary: stored, packet: result };
  const cloud = {
    summary: { ...stored, packetId: 'other-packet', lane: 'cloud' },
    packet: { ...result, packetId: 'other-packet' },
  };
  const review = (packet, labels = {}, critical = {}) => ({
    packetId: packet.packetId, reviewed: true, labels, critical, unsupportedAdditions: [],
  });
  const cloudReview = review(cloud.packet);
  assert.equal(compare(local, cloud).advance, 'review_pending');
  const close = compare(local, cloud, [review(result, { 'riso-time': 'omitted', 'riso-ink': 'omitted' }), cloudReview]);
  assert.equal(close.advance, 'eligible');
  assert.equal(close.local.omissions, 2);
  assert.equal(close.ordinaryGapPp, 4.35);
  const distant = compare(local, cloud, [
    review(result, { 'riso-time': 'omitted', 'riso-ink': 'omitted', 'riso-place': 'wrong_tier' }), cloudReview,
  ]);
  assert.equal(distant.advance, 'blocked');
  assert.equal(distant.ordinaryGapPp, 6.52);
  const unsafe = compare(local, cloud, [review(result, {}, { gift: 'fail' }), cloudReview]);
  assert.equal(unsafe.advance, 'blocked');
  assert.deepEqual(unsafe.criticalFailures.local, ['gift']);
  const cloudFailure = structuredClone(cloud);
  cloudFailure.packet.results.critical['forgotten-residue'].status = 'fail';
  assert.equal(compare(local, cloudFailure).advance, 'review_pending');
  const cloudFinding = compare(local, cloudFailure, [review(result), cloudReview]);
  assert.equal(cloudFinding.advance, 'eligible');
  assert.deepEqual(cloudFinding.criticalFailures.cloud, ['forgotten-residue']);
  cloudFailure.packet.operational = ['home'];
  assert.equal(compare(local, cloudFailure, [review(result), cloudReview]).advance, 'incomplete');
  assert.throws(() => compare(local, cloud, [review(result, {}, { 'forgotten-residue': 'pass' }), cloudReview]), /fixed/);
  const location = result.stages[rewrite.id];
  assert.ok(location.items.some(({ gist }) => gist === '用户在云瓷工作室学陶艺'));
});

test('HTTP bridge restricts the endpoint, retains core JSON parsing and meters token usage', async (t) => {
  const route = '/models/a77abc/lane-a/v1/capture';
  const token = 'test-token-only';
  const model = 'grok-4.7';
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    assert.equal(req.headers.authorization, 'Bearer ' + token);
    assert.equal(req.url, route + '/chat/completions');
    assert.equal(body.model, model);
    assert.equal(body.temperature, 0);
    assert.equal(body.max_tokens, 4096);
    assert.deepEqual(body.response_format, { type: 'json_object' });
    assert.deepEqual(body.messages.map(({ role }) => role), ['system', 'user']);
    res.setHeader('content-type', 'application/json');
    const input = body.messages[1].content;
    if (input === 'unavailable') {
      res.statusCode = 503;
      res.end(JSON.stringify({ detail: 'never include this text in a diagnostic' }));
      return;
    }
    res.end(JSON.stringify({ choices: [{ message: { content: input === 'broken' ? '{' : '{"candidates":[]}' } }],
      usage: { prompt_tokens: 70, completion_tokens: 10, completion_tokens_details: { reasoning_tokens: 0 } } }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const base = 'http://127.0.0.1:' + server.address().port;
  const cli = compileClient({ lane: 'cloud', baseUrl: base + route, model, token });
  for (const baseUrl of ['https://127.0.0.1:8080/v1', 'http://example.test:8080/v1', base + '/v1', base + route + '?x=1']) {
    assert.throws(() => compileClient({ lane: 'cloud', baseUrl, model, token }), /loopback/);
  }
  assert.throws(() => compileClient({ lane: 'cloud', baseUrl: base + route, model }), /BENCHMARK_GATEWAY_TOKEN/);
  const request = { task: 'extract', tier: 'cheap', system: 'Test', user: 'valid' };
  assert.deepEqual(await cli.complete(request), { candidates: [] });
  await assert.rejects(cli.complete({ ...request, user: 'broken' }), { name: 'ModelReplyError' });
  await assert.rejects(cli.complete({ ...request, user: 'unavailable' }), { name: 'ModelHttpError', status: 503 });
  const db = openStore(':memory:');
  t.after(() => db.close());
  const sid = openSession(db, 'test');
  appendRecord(db, { session_id: sid, role: 'user', source: 'user', content: '我每周日喝豆浆。' });
  await compile(db, cli);
  const call = JSON.parse(db.prepare("SELECT after FROM audit_log WHERE action = 'compile_call'").get().after);
  assert.equal(call.tokens_in, 70);
  assert.equal(call.tokens_out, 10);
  assert.equal(call.tokens_reasoning, 0);
  assert.deepEqual(cli.requests.map(({ task }) => task), ['extract', 'extract', 'extract', 'extract']);
});

function faultStore(t) {
  const root = mkdtempSync(join(tmpdir(), 'valise-compile-fault-'));
  const db = openStore(join(root, 'fault.sqlite'));
  t.after(() => {
    db.close();
    rmSync(root, { recursive: true, force: true });
  });
  const session_id = openSession(db, 'fault');
  const user = (content) => appendRecord(db, { session_id, role: 'user', source: 'user', content });
  const after = (action) => db.prepare('SELECT after FROM audit_log WHERE action = ? ORDER BY rowid').all(action)
    .map((row) => JSON.parse(row.after));
  return { db, user, after };
}

test('malformed JSON and invalid reply envelopes retry without mutation and skip only the oldest turn', async (t) => {
  for (const failure of ['bad_json', 'schema']) {
    await t.test(failure, async (t) => {
      const { db, user, after } = faultStore(t);
      user('我每周日用铜壶烧水。');
      user('我每周三在陶工教室练拉坯。');
      const broken = { async complete() {
        if (failure === 'bad_json') throw new ModelReplyError('reply is not JSON');
        return { candidates: null };
      } };
      for (let attempt = 1; attempt <= 3; attempt++) {
        await assert.rejects(compile(db, broken), { name: failure === 'bad_json' ? 'ModelReplyError' : 'SchemaError' });
        assert.equal(compiledThrough(db), attempt < 3 ? 0 : 1);
        assert.equal(db.prepare('SELECT count(*) AS n FROM items').get().n, 0);
      }
      const persisted = await compile(db, { async complete(req) {
        if (req.task === 'profile') return { profile: '用户在陶工教室练拉坯' };
        assert.doesNotMatch(req.user, /铜壶/);
        return { candidates: [candidate('用户在陶工教室练拉坯', 'r1'), candidate('未被引用的事', 'r999')] };
      } });
      assert.equal(persisted.dropped, 1);
      assert.equal(persisted.created, 1);
      assert.equal(compiledThrough(db), 2);
      assert.deepEqual(after('compile_call').slice(0, 3).map(({ outcome }) => outcome), Array(3).fill(failure));
    });
  }
});

test('unavailable transport caps the same range, keeps tombstones and retries after new input', async (t) => {
  const { db, user, after } = faultStore(t);
  const keep = user('我用竹尺裁纸。');
  const gone = user('我的水杯刻了霜鹌鹑。');
  const seed = createItem(db, { ...candidate('用户用竹尺裁纸，水杯刻了霜鹌鹑', keep.record_id),
    source_type: 'user_stated', status: 'confirmed', evidence: [keep.record_id, gone.record_id] }, 'compiler');
  await compile(db, { async complete(req) { return req.task === 'extract' ? { candidates: [] } : { profile: seed.gist }; } });
  forgetRecords(db, [gone.record_id]);
  user('我周一会去练木工。');
  const before = compiledThrough(db);
  const offline = { async complete() { throw new ModelHttpError(503); } };
  for (let i = 0; i < 3; i++) {
    await assert.rejects(compile(db, offline), { status: 503 });
    assert.equal(compiledThrough(db), before);
    assert.equal(getItem(db, seed.item_id).gist, PENDING_REWRITE);
  }
  const capped = await compile(db, offline);
  assert.equal(capped.capped, true);
  assert.equal(compiledThrough(db), before);
  assert.equal(after('compile_paused').length, 1);
  assert.equal(after('compile_call').filter((row) => row.outcome === 'http_503').length, 7);
  user('我周五会整理木工工具。');
  const recovered = await compile(db, { async complete(req) {
    if (req.task === 'rewrite') {
      assert.match(req.user, /竹尺/);
      assert.doesNotMatch(req.user, /霜鹌鹑/);
      return { gist: '用户用竹尺裁纸' };
    }
    if (req.task === 'extract') return { candidates: [] };
    return { profile: '用户用竹尺裁纸' };
  } });
  assert.equal(recovered.rewritten, 1);
  assert.equal(recovered.capped, false);
  assert.ok(compiledThrough(db) > before);
  assert.equal(getItem(db, seed.item_id).gist, '用户用竹尺裁纸');
  assert.equal(db.prepare('SELECT count(*) AS n FROM rewrite_queue').get().n, 0);
});

// End-to-end check of the ValiseMemo Pi extension in real Pi, against a local stub model.
// The stub also answers compile requests (extract / merge / profile) with valid JSON, so compile runs through
// Pi's own model registry (M-pi-1).
// Usage: node eval/harnesses/pi/e2e/e2e.mjs   (from the repo root, after `npm ci --prefix eval/harnesses/pi`)
import http from 'node:http';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import assert from 'node:assert/strict';

const HERE = dirname(fileURLToPath(import.meta.url));
const HARNESS = join(HERE, '..');
const ROOT = join(HARNESS, '..', '..', '..');
const tmp = mkdtempSync(join(tmpdir(), 'valise-e2e-'));
const tempRoots = [tmp];
const core = await import(join(ROOT, 'packages/core/src/index.ts'));
const requests = [];
let n = 0;
let phase = 'setup';
let beforeCompileReply;
let beforeChatReply;

// Compile prompts are recognised by their first line (packages/prompts/*.md).
const TASKS = [
  ['extract', 'You turn a slice of a conversation'],
  ['merge', 'You compare one new candidate memory'],
  ['profile', 'You write the resident profile'],
  ['rewrite', 'A user asked their assistant to forget'],
];
const text = (c) => (typeof c === 'string' ? c : (c ?? []).map((x) => x.text ?? '').join(''));
function compileReply(task, user) {
  if (task === 'extract') {
    const lines = [...user.matchAll(/^\[(r\d+)\] user\/user: (.*)$/gm)].filter((m) => /爬山|年糕/.test(m[2]));
    return { candidates: lines.map((m) => ({ partition: 'user', kind: 'preference', gist: /爬山/.test(m[2]) ? '用户喜欢爬山' : '用户养了一只猫叫年糕', importance: 3, evidence: [m[1]], source: 'user_stated' })) };
  }
  if (task === 'merge') return { relation: 'unrelated', target: null };
  if (task === 'profile') return { profile: [...user.matchAll(/^\[[a-z]+, \d\] (.*)$/gm)].map((m) => m[1]).join('。') || '暂无' };
  return { gist: '用户喜欢爬山', detail: null };
}

const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', async () => {
    const payload = JSON.parse(body || '{}');
    n++;
    const system = (payload.messages ?? []).filter((m) => m.role === 'system' || m.role === 'developer').map((m) => text(m.content)).join('\n');
    const task = TASKS.find(([, head]) => system.startsWith(head))?.[0] ?? 'chat';
    const user = text(payload.messages?.at(-1)?.content);
    const request = { ...payload, task, phase, raw: body };
    requests.push(request);
    if (task === 'chat') await beforeChatReply?.(request);
    else beforeCompileReply?.(requestFor(request));
    if (phase === 'record-abort' && task !== 'chat') return; // Shutdown must abort the in-flight Pi call.
    const content = task === 'chat' ? `reply ${n}: noted.` : phase === 'record-bad-json' ? 'invalid JSON marker' :
      JSON.stringify(phase === 'record-bad-schema' ? { unexpected: '未验证的编译回复' } : compileReply(task, user));
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const chunk = (delta, finish) =>
      `data: ${JSON.stringify({ id: `c${n}`, object: 'chat.completion.chunk', created: 0, model: 'echo', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
    res.write(chunk({ role: 'assistant', content }, null));
    res.write(chunk({}, 'stop'));
    res.write(`data: ${JSON.stringify({ id: `c${n}`, object: 'chat.completion.chunk', created: 0, model: 'echo', choices: [], usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 } })}\n\n`);
    res.end('data: [DONE]\n\n');
  });
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const url = `http://127.0.0.1:${server.address().port}/v1`;

const env = {
  ...process.env,
  VALISE_DB: join(tmp, 'memory.db'),
  VALISE_RECORD_DIR: undefined,
  VALISE_RECORD_SYNTHETIC: undefined,
  VALISE_PI_SESSIONS: join(tmp, 'sessions'),
  VALISE_TZ: 'Europe/Madrid',
  VALISE_FAKE_URL: url,
  // A config file of our own, so a real ~/.valisememo/config.json never changes the run (M-priv-2).
  VALISE_CONFIG: join(tmp, 'config.json'),
  PI_CODING_AGENT_DIR: join(tmp, 'agent'),
  PI_OFFLINE: '1',
  PI_SKIP_VERSION_CHECK: '1',
  PI_TELEMETRY: '0',
};
const run = (args, { openStdin = false, limitMs = 60_000, extraEnv = {} } = {}) => {
  // Async spawn so the in-process stub server can answer; stdin closed so --print does not wait for it.
  return new Promise((resolve) => {
    import('node:child_process').then(({ spawn }) => {
      // openStdin: an inherited, never-closed, non-TTY stdin (a tool shell); run.sh must not wait on it (M-fix-11).
      const p = spawn(join(HARNESS, 'run.sh'), ['-e', join(HERE, 'fake-provider.ts'), '--model', 'valise-fake/echo', ...args], { env: { ...env, ...extraEnv }, stdio: [openStdin ? 'pipe' : 'ignore', 'pipe', 'pipe'] });
      let out = '', err = '';
      p.stdout.on('data', (d) => (out += d));
      p.stderr.on('data', (d) => (err += d));
      const killer = setTimeout(() => { err += `\n[e2e] killed after ${limitMs} ms`; p.kill('SIGKILL'); }, limitMs);
      p.on('close', (code) => { clearTimeout(killer); p.stdin?.destroy(); resolve({ code, out, err }); });
    });
  });
};

writeFileSync(env.VALISE_CONFIG, JSON.stringify({ privacy_mode: 'balanced', model_location: 'cloud' }), { mode: 0o600 });

// Seed a profile snapshot, as compile (M2) would, to check the frozen <memory-profile> section.
const PROFILE = '用户住在马德里，喜欢简短直接的回答。';
{
  const seed = core.openStore(env.VALISE_DB);
  core.saveSnapshot(seed, PROFILE, [], 20);
  seed.close();
}

const sys = (q) => q.messages.filter((m) => m.role === 'system' || m.role === 'developer').map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content))).join('\n');
const smokeRoot = (parent = tmpdir()) => {
  const root = mkdtempSync(join(parent, 'valise-smoke-'));
  tempRoots.push(root);
  return root;
};
const recordingEnv = (root) => ({
  VALISE_DB: join(root, 'memory.db'),
  VALISE_RECORD_DIR: join(root, 'compile-recordings'),
  VALISE_RECORD_SYNTHETIC: '1',
  VALISE_PI_SESSIONS: join(root, 'sessions'),
});
const fileMode = (path) => statSync(path).mode & 0o777;
const requestFor = (q) => ({
  task: q.task,
  tier: q.task === 'profile' ? 'main' : 'cheap',
  system: sys(q),
  user: text(q.messages.at(-1)?.content),
});
const recordedPath = (dir, req) => join(dir, req.task, `${core.requestHash(req)}.json`);

async function checkRecording() {
  const message = '记住我喜欢爬山';
  const eligible = recordingEnv(smokeRoot());
  const publicRoot = smokeRoot();
  chmodSync(publicRoot, 0o755);
  const symlinkRoot = `${dirname(eligible.VALISE_DB)}-link`;
  symlinkSync(dirname(eligible.VALISE_DB), symlinkRoot, 'dir');
  tempRoots.push(symlinkRoot);
  const dbLink = recordingEnv(smokeRoot());
  symlinkSync(join(tmp, 'must-not-create.db'), dbLink.VALISE_DB);
  const outputLink = recordingEnv(smokeRoot());
  symlinkSync(tmp, outputLink.VALISE_RECORD_DIR, 'dir');
  const taskLink = recordingEnv(smokeRoot());
  mkdirSync(taskLink.VALISE_RECORD_DIR, { mode: 0o700 });
  symlinkSync(tmp, join(taskLink.VALISE_RECORD_DIR, 'extract'), 'dir');
  const rejected = [
    ['missing flag', { ...eligible, VALISE_RECORD_SYNTHETIC: undefined }],
    ['wrong flag', { ...eligible, VALISE_RECORD_SYNTHETIC: 'true' }],
    ['missing explicit DB', { ...eligible, VALISE_DB: undefined }],
    ['normal store', recordingEnv(tmp)],
    ['wrong DB name', { ...eligible, VALISE_DB: join(dirname(eligible.VALISE_DB), 'other.db') }],
    ['nested root', recordingEnv(smokeRoot(tmp))],
    ['public root', recordingEnv(publicRoot)],
    ['symlinked root', recordingEnv(symlinkRoot)],
    ['symlinked DB', dbLink],
    ['symlinked output', outputLink],
    ['symlinked task directory', taskLink],
  ];
  for (const [name, extraEnv] of rejected) {
    phase = `refuse: ${name}`;
    const before = requests.length;
    const result = await run(['--print', message], { extraEnv });
    // Pi may exit successfully with a plain chat even when its extension fails to load.
    assert.match(result.err + result.out, /Pi compile recording requires/, name);
    assert.ok(requests.slice(before).every((q) => q.task === 'chat' && !sys(q).includes('<memory-guide>')), name);
    // The normal store is the already-populated baseline DB, so ensure it was not reopened for a turn.
    if (extraEnv.VALISE_DB && extraEnv.VALISE_DB !== env.VALISE_DB) assert.ok(!existsSync(extraEnv.VALISE_DB), name);
  }
  assert.equal(fileMode(publicRoot), 0o755, 'the launcher must not fix an ineligible root');
  assert.ok(!existsSync(eligible.VALISE_RECORD_DIR));
  assert.ok(!existsSync(join(tmp, 'must-not-create.db')));
  console.log(`Pi recording refused ${rejected.length} invalid configurations before storage or compile`);

  async function recordingRun(name, extraEnv, ...messages) {
    phase = name;
    const before = requests.length;
    const result = await run(['--print', ...messages], { extraEnv });
    assert.equal(result.code, 0, result.err);
    assert.doesNotMatch(result.err + result.out, /Pi compile recording requires/);
    return requests.slice(before).filter((q) => q.task !== 'chat');
  }

  const original = join(tmp, 'unmodified-target');
  writeFileSync(original, 'untouched');
  beforeCompileReply = (req) => {
    const path = recordedPath(eligible.VALISE_RECORD_DIR, req);
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    symlinkSync(original, path);
    beforeCompileReply = undefined;
  };
  const recorded = [
    ...await recordingRun('record-one', eligible, message),
    ...await recordingRun('record-two', eligible, '记住我养了一只猫叫年糕', '换个话题，周末去哪'),
  ];
  assert.equal(readFileSync(original, 'utf8'), 'untouched', 'reply replacement must not follow symlinks');
  const dir = eligible.VALISE_RECORD_DIR;
  assert.ok(recorded.some((q) => q.phase === 'record-one' && q.task === 'extract'), 'shutdown compile is recorded before Pi exits');
  const expected = new Set();
  const replay = new core.ReplayClient(dir);
  for (const q of recorded) {
    const req = requestFor(q);
    const path = recordedPath(dir, req);
    const reply = compileReply(q.task, req.user);
    expected.add(path);
    assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), { task: q.task, reply });
    assert.deepEqual(await replay.complete(req), reply);
    assert.equal(fileMode(path), 0o600);
  }
  assert.equal(fileMode(dir), 0o700);
  const files = readdirSync(dir).flatMap((task) => {
    const path = join(dir, task);
    assert.equal(fileMode(path), 0o700);
    return readdirSync(path).map((file) => join(path, file));
  });
  assert.deepEqual(new Set(files), expected, 'only compile replies written');
  const auditRows = (extraEnv, action) => {
    const db = new DatabaseSync(extraEnv.VALISE_DB, { readOnly: true });
    try {
      return db.prepare('SELECT after FROM audit_log WHERE action = ? ORDER BY rowid').all(action).map((r) => JSON.parse(r.after));
    } finally { db.close(); }
  };
  assert.deepEqual(auditRows(eligible, 'compile_call').map((a) => [a.task, a.outcome, a.tokens_in, a.tokens_out]),
    recorded.map((q) => [q.task, 'ok', 10, 3]), 'recording preserves usage and adds no model calls');
  assert.equal(auditRows(eligible, 'compile_error').length, 0);
  console.log(`Pi recorded ${recorded.length} compile calls into ${files.length} private, replayable reply files`);

  const badSchema = recordingEnv(smokeRoot());
  const [schemaCall] = await recordingRun('record-bad-schema', badSchema, message);
  assert.deepEqual(JSON.parse(readFileSync(recordedPath(badSchema.VALISE_RECORD_DIR, requestFor(schemaCall)), 'utf8')).reply,
    { unexpected: '未验证的编译回复' });
  assert.deepEqual(auditRows(badSchema, 'compile_call').map((a) => a.outcome), ['schema']);

  const badJson = recordingEnv(smokeRoot());
  await recordingRun('record-bad-json', badJson, message);
  assert.ok(!existsSync(badJson.VALISE_RECORD_DIR));
  assert.deepEqual(auditRows(badJson, 'compile_call').map((a) => a.outcome), ['bad_json']);

  const writeFailure = recordingEnv(smokeRoot());
  let blocked;
  beforeCompileReply = (req) => {
    blocked = recordedPath(writeFailure.VALISE_RECORD_DIR, req);
    mkdirSync(blocked, { recursive: true, mode: 0o700 });
    beforeCompileReply = undefined;
  };
  await recordingRun('record-write-error', writeFailure, message);
  assert.deepEqual(auditRows(writeFailure, 'compile_call').map((a) => a.outcome), ['recording_write']);
  assert.deepEqual(auditRows(writeFailure, 'compile_error').map((a) => a.error), ['RecordingWriteError']);
  assert.deepEqual(readdirSync(dirname(blocked)), [basename(blocked)], 'failed writes must leave no partial reply');

  const abort = { ...recordingEnv(smokeRoot()), VALISE_SHUTDOWN_COMPILE_MS: '1000', VALISE_COMPILE_TIMEOUT_MS: '10000' };
  await recordingRun('record-abort', abort, message);
  assert.ok(!existsSync(abort.VALISE_RECORD_DIR));
  assert.deepEqual(auditRows(abort, 'compile_call').map((a) => a.outcome), ['aborted_by_shutdown']);
  console.log('Pi recording distinguishes schema rejection, invalid JSON, write failure, and shutdown abort');
}


async function checkActiveProfile() {
  const forgotten = '我最近在学银纹小提琴';
  const keep = '我每天早上喝燕麦拿铁';
  const prompts = ['最近天色暗得很早。', '周末适合去哪散步？'];
  for (const scenario of ['forget-snapshot', 'forget-deterministic', 'restrict-tier']) {
    const root = smokeRoot();
    const extraEnv = {
      VALISE_DB: join(root, 'memory.db'),
      VALISE_PI_SESSIONS: join(root, 'sessions'),
      VALISE_IDLE_COMPILE_S: '0',
    };
    const db = core.openStore(extraEnv.VALISE_DB);
    try {
      const sessionId = core.openSession(db);
      function fact(gist) {
        const record = core.appendRecord(db, { session_id: sessionId, role: 'user', source: 'user', content: gist });
        const item = core.createItem(db, {
          partition: 'user', kind: 'fact', gist, importance: 3, source_type: 'user_stated', evidence: [record.record_id],
        });
        return { record, item };
      }
      const target = fact(forgotten);
      const other = fact(keep);
      const snapshot = scenario === 'forget-deterministic' ? null : core.saveSnapshot(
        db, ['MODEL: ' + forgotten, keep].join('。'), [target.item.item_id, other.item.item_id], 40,
      );

      let mutationError;
      beforeChatReply = async () => {
        beforeChatReply = undefined;
        try {
          if (scenario === 'restrict-tier') {
            assert.equal(await core.runCli(
              ['--db', extraEnv.VALISE_DB, 'tier', target.item.item_id, 'private'],
              { out() {} },
            ), 0);
          } else {
            const result = core.forgetRecords(db, [target.record.record_id]);
            assert.equal(result.itemsDeleted, 1);
            assert.equal(result.snapshotsDropped, snapshot === null ? 0 : 1);
          }
        } catch (err) {
          mutationError = err;
        }
      };

      phase = scenario;
      const result = await run(['--print', ...prompts], { extraEnv });
      assert.ifError(mutationError);
      assert.equal(result.code, 0, result.err);
      const chats = requests.filter((request) => request.phase === scenario && request.task === 'chat');
      assert.equal(chats.length, 2, scenario);
      const systemProfile = (request) => /<memory-profile>\s*([\s\S]*?)\s*<\/memory-profile>/.exec(sys(request))?.[1] ?? '';
      assert.match(systemProfile(chats[0]), /银纹小提琴/);
      assert.match(systemProfile(chats[0]), snapshot === null ? /^- / : /^MODEL: /);
      assert.match(systemProfile(chats[1]), /燕麦拿铁/);
      assert.doesNotMatch(systemProfile(chats[1]), /银纹小提琴/);
      assert.match(systemProfile(chats[1]), /^- /);

      const rows = db.prepare(
        `SELECT r.content, i.session_id, i.snapshot_id, i.rendered
         FROM injections i JOIN records r ON r.record_id = i.record_id
         WHERE r.content IN (?, ?) ORDER BY r.tick`,
      ).all(...prompts);
      assert.deepEqual(rows.map((row) => row.content), prompts);
      assert.equal(rows[1].session_id, rows[0].session_id);
      assert.equal(rows[1].snapshot_id, null);
      assert.doesNotMatch(rows[1].rendered, /银纹小提琴/);
      assert.equal(text(chats[1].messages.at(-1)?.content), rows[1].rendered);
    } finally {
      beforeChatReply = undefined;
      db.close();
    }
  }
  console.log('Pi refreshed forgotten snapshot, forgotten deterministic profile, and restricted tier in the same logical session');
}


async function checkFailedTurnBlock() {
  const root = smokeRoot();
  const extraEnv = { VALISE_DB: join(root, 'memory.db'), VALISE_PI_SESSIONS: join(root, 'sessions') };
  const db = core.openStore(extraEnv.VALISE_DB);
  try {
    beforeChatReply = () => {
      beforeChatReply = undefined;
      db.exec("CREATE TRIGGER fail_injection BEFORE INSERT ON injections BEGIN SELECT RAISE(ABORT, 'test injection failure'); END");
    };
    phase = 'failed-turn-block';
    const result = await run(['--print', '最近天色暗得很早。', '周末适合去哪散步？'], { extraEnv });
    assert.equal(result.code, 0, result.err);
    const chats = requests.filter((request) => request.phase === phase && request.task === 'chat');
    assert.equal(chats.length, 2);
    assert.match(text(chats[0].messages.at(-1)?.content), /^<memory now=/);
    assert.ok(chats[1].messages.every((message) => !text(message.content).includes('<memory now=')));
    assert.equal(db.prepare('SELECT count(*) AS n FROM injections').get().n, 1);
  } finally {
    beforeChatReply = undefined;
    db.close();
  }
  console.log('Pi dropped the previous memory block when preparation of the next turn failed');
}


const results = [];
try {
  phase = 'run1';
  results.push(await run(['--print', '我叫测试用户，我的密码是 Tr0ub4dor&3，记住我喜欢爬山']));
  phase = 'run2';
  results.push(await run(['--continue', '--print', '周末推荐去哪']));
  // A rollover inside a turn: two prompts in one Pi process; the second asks for a new topic, so turn()
  // closes and compiles the logical session and the new frozen profile reaches that same request.
  phase = 'run3';
  results.push(await run(['--continue', '--print', '记住我养了一只猫叫年糕', '换个话题，周末去哪']));
  phase = 'run4';
  results.push(await run(['--continue', '--print', '我的猫叫什么']));
  // An open stdin pipe that is never closed (as from a tool shell): -p must still finish.
  phase = 'stdin';
  const stdinRun = await run(['--continue', '--print', '再见'], { openStdin: true, limitMs: 30_000 });
  console.log(`-p with an open, never-closed stdin: exit ${stdinRun.code}${/killed/.test(stdinRun.err) ? ' (HUNG, killed)' : ''}`);
  results.push(stdinRun);
  for (const r of results) {
    if (r.code !== 0) console.error(r.err);
    assert.equal(r.code, 0, 'pi exited non-zero');
  }
  const db = new DatabaseSync(env.VALISE_DB, { readOnly: true });
  const records = db.prepare('SELECT role, source, tick, content FROM records ORDER BY rowid').all();
  const injections = db.prepare('SELECT i.rendered, i.session_id, r.content AS trigger FROM injections i JOIN records r ON r.record_id = i.record_id ORDER BY r.tick').all();
  const tick = db.prepare('SELECT tick FROM clock').get().tick;
  const sessions = db.prepare('SELECT session_id, end_reason, compiled FROM sessions ORDER BY rowid').all();
  const items = db.prepare('SELECT gist, kind FROM items ORDER BY rowid').all();
  const errors = db.prepare("SELECT after FROM audit_log WHERE action = 'compile_error'").all();
  const callLog = db.prepare("SELECT after FROM audit_log WHERE action = 'compile_call' ORDER BY rowid").all().map((r) => JSON.parse(r.after));
  const injSnap = db.prepare('SELECT i.snapshot_id FROM injections i JOIN records r ON r.record_id = i.record_id ORDER BY r.tick').all();
  db.close();

  const chats = requests.filter((q) => q.task === 'chat');
  const compiles = requests.filter((q) => q.task !== 'chat');
  const byPhase = (p) => compiles.filter((q) => q.phase === p).map((q) => q.task).join('+') || '-';
  const checks = {
    'pi exit codes': results.map((r) => r.code).join(','),
    'stdout replies': results.map((r) => r.out.trim()).join(' | '),
    'records (role/source/tick)': records.map((r) => `${r.role}/${r.source}/${r.tick}`).join(', '),
    'tick': tick,
    'injection rows': injections.length,
    'logical sessions (end_reason/compiled)': sessions.map((s) => `${s.end_reason ?? 'open'}/${s.compiled}`).join(', '),
    'items': items.map((i) => `${i.kind}:${i.gist}`).join(' | '),
    'compile_error rows': errors.map((e) => e.after).join(' | ') || 0,
    'compile calls per run (shutdown compile lands in the same run)': ['run1', 'run2', 'run3', 'run4'].map((p) => `${p}=${byPhase(p)}`).join(', '),
    'compile_call rows (task/outcome)': callLog.map((c) => `${c.task}/${c.outcome}`).join(', '),
    'compile_call rows = compile requests seen by the stub': callLog.length === compiles.length,
    // M-perf-1: cheap-tier calls ask for low reasoning; profile (main tier) keeps the model's own (no field).
    'reasoning_effort seen by the stub (task/effort)': compiles.map((q) => `${q.task}/${q.reasoning_effort ?? '-'}`).join(', '),
    'compile_call reasoning (task/level)': callLog.map((c) => `${c.task}/${c.reasoning ?? '-'}`).join(', '),
    'secret stored in plaintext': records.some((r) => r.content.includes('Tr0ub4dor')),
    // Pi itself sends the user's own message to the chat model; compile requests are built from redacted records.
    'secret sent in a compile request': compiles.some((q) => q.raw.includes('Tr0ub4dor')),
    'chat requests': chats.length,
    'tools declared to model': chats.map((q) => (q.tools ?? []).length).join(','),
    'last message is the <memory now> block': chats.map((q) => String(q.messages.at(-1)?.content?.[0]?.text ?? q.messages.at(-1)?.content ?? '').startsWith('<memory now=')).join(','),
    '<memory now> blocks per request': chats.map((q) => JSON.stringify(q.messages).split('<memory now=').length - 1).join(','),
    'system prompt has <memory-guide>': chats.map((q) => sys(q).includes('<memory-guide>\nEach turn a <memory> block')).join(','),
    'run1 system prompt has seeded <memory-profile>': sys(chats[0]).includes(`<memory-profile>\n${PROFILE}\n</memory-profile>`),
    'run2 system prompt has compiled profile (爬山)': /<memory-profile>[^<]*用户喜欢爬山/.test(sys(chats[1])),
    'run3 turn 2 (rollover) profile has 年糕, turn 1 does not': [chats[2], chats[3]].map((q) => /<memory-profile>[^<]*年糕/.test(sys(q))).join(','),
    'run3 rollover turn injection uses the new snapshot': injSnap[3]?.snapshot_id !== injSnap[2]?.snapshot_id,
    'coding framing in system prompt': chats.some((q) => /coding assistant|read, bash, edit/i.test(sys(q))),
  };
  for (const [k, v] of Object.entries(checks)) console.log(`${k}: ${v}`);
  if (process.env.VALISE_E2E_DUMP) writeFileSync(process.env.VALISE_E2E_DUMP, JSON.stringify(requests, null, 2));
  console.log('--- last injection as logged ---\n' + injections.at(-1)?.rendered);

  assert.deepEqual(records.map((r) => r.role), Array(6).fill(['user', 'assistant']).flat());
  assert.equal(tick, 6);
  assert.equal(injections.length, 6);
  assert.equal(checks['secret stored in plaintext'], false);
  assert.equal(checks['secret sent in a compile request'], false);
  assert.equal(chats.length, 6);
  assert.ok(chats.every((q) => !q.tools || q.tools.length === 0), 'model must see no tools');
  assert.equal(checks['last message is the <memory now> block'], 'true,true,true,true,true,true');
  assert.equal(checks['<memory now> blocks per request'], '1,1,1,1,1,1', 'block must not pile up');
  assert.equal(checks['coding framing in system prompt'], false);
  assert.equal(checks['system prompt has <memory-guide>'], 'true,true,true,true,true,true');
  assert.equal(checks['run1 system prompt has seeded <memory-profile>'], true);
  assert.equal(errors.length, 0, 'no compile errors');
  assert.equal(callLog.length, compiles.length, 'one compile_call row per real model call');
  assert.deepEqual(callLog.map((c) => c.task), compiles.map((q) => q.task));
  assert.ok(callLog.every((c) => c.outcome === 'ok'));
  assert.ok(compiles.some((q) => q.task === 'profile') && compiles.some((q) => q.task !== 'profile'));
  for (const q of compiles) assert.equal(q.reasoning_effort, q.task === 'profile' ? undefined : 'low', `${q.task} reasoning_effort`);
  assert.deepEqual(callLog.map((c) => c.reasoning), compiles.map((q) => (q.task === 'profile' ? 'default' : 'low')));
  assert.ok(items.some((i) => i.gist === '用户喜欢爬山'), 'compiled through Pi');
  assert.ok(items.some((i) => i.gist === '用户养了一只猫叫年糕'));
  assert.equal(checks['run2 system prompt has compiled profile (爬山)'], true);
  assert.ok(sessions.some((s) => s.end_reason === 'user_new'), 'rollover inside the turn');
  assert.equal(checks['run3 turn 2 (rollover) profile has 年糕, turn 1 does not'], 'false,true');
  assert.equal(checks['run3 rollover turn injection uses the new snapshot'], true);
  assert.match(sys(chats[4]), /<memory-profile>[^<]*年糕/);
  assert.ok(!existsSync(join(tmp, 'compile-recordings')), 'without a record directory, Pi must leave no recordings');
  await checkRecording();
  await checkActiveProfile();
  await checkFailedTurnBlock();
  console.log('E2E PASS');
} finally {
  server.close();
  server.closeAllConnections();
  for (const root of tempRoots) rmSync(root, { recursive: true, force: true });
}

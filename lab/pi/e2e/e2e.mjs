// End-to-end check of the ValiseMemo Pi extension in real Pi, against a local stub model.
// The stub also answers compile requests (extract / merge / profile) with valid JSON, so compile runs through
// Pi's own model registry (M-pi-1).
// Usage: node lab/pi/e2e/e2e.mjs   (from the repo root, after `cd lab/pi && npm ci`)
import http from 'node:http';
import { mkdtempSync, rmSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import assert from 'node:assert/strict';

const HERE = dirname(fileURLToPath(import.meta.url));
const LAB = join(HERE, '..');
const ROOT = join(LAB, '..', '..');
const tmp = mkdtempSync(join(tmpdir(), 'valise-e2e-'));
const requests = [];
let n = 0;
let phase = 'setup';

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
  req.on('end', () => {
    const payload = JSON.parse(body || '{}');
    n++;
    const system = (payload.messages ?? []).filter((m) => m.role === 'system' || m.role === 'developer').map((m) => text(m.content)).join('\n');
    const task = TASKS.find(([, head]) => system.startsWith(head))?.[0] ?? 'chat';
    const user = text(payload.messages?.at(-1)?.content);
    requests.push({ ...payload, task, phase, raw: body });
    const content = task === 'chat' ? `reply ${n}: noted.` : JSON.stringify(compileReply(task, user));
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
const run = (args, { openStdin = false, limitMs = 60_000 } = {}) => {
  // Async spawn so the in-process stub server can answer; stdin closed so --print does not wait for it.
  return new Promise((resolve) => {
    import('node:child_process').then(({ spawn }) => {
      // openStdin: an inherited, never-closed, non-TTY stdin (a tool shell); run.sh must not wait on it (M-fix-11).
      const p = spawn(join(LAB, 'run.sh'), ['-e', join(HERE, 'fake-provider.ts'), '--model', 'valise-fake/echo', ...args], { env, stdio: [openStdin ? 'pipe' : 'ignore', 'pipe', 'pipe'] });
      let out = '', err = '';
      p.stdout.on('data', (d) => (out += d));
      p.stderr.on('data', (d) => (err += d));
      const killer = setTimeout(() => { err += `\n[e2e] killed after ${limitMs} ms`; p.kill('SIGKILL'); }, limitMs);
      p.on('close', (code) => { clearTimeout(killer); p.stdin?.destroy(); resolve({ code, out, err }); });
    });
  });
};

(await import('node:fs')).writeFileSync(env.VALISE_CONFIG, JSON.stringify({ privacy_mode: 'balanced', model_location: 'cloud' }), { mode: 0o600 });

// Seed a profile snapshot, as compile (M2) would, to check the frozen <memory-profile> section.
const PROFILE = '用户住在马德里，喜欢简短直接的回答。';
{
  const core = await import(join(ROOT, 'packages/core/src/index.ts'));
  const seed = core.openStore(env.VALISE_DB);
  core.saveSnapshot(seed, PROFILE, [], 20);
  seed.close();
}

const sys = (q) => q.messages.filter((m) => m.role === 'system' || m.role === 'developer').map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content))).join('\n');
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
  if (process.env.VALISE_E2E_DUMP) (await import('node:fs')).writeFileSync(process.env.VALISE_E2E_DUMP, JSON.stringify(requests, null, 2));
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
  console.log('E2E PASS');
} finally {
  server.close();
  rmSync(tmp, { recursive: true, force: true });
}

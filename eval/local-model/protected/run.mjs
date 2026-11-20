import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, closeSync, createReadStream, existsSync, mkdtempSync, openSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { directory, within, writeJson } from '../../benchmark/protocol.mjs';
import { PiRpc } from '../../benchmark/rpc.mjs';
import { connect, loopback, policy, reserved, restricted, sandbox } from './guard.mjs';
import { canary, firstPrompt, secondPrompt } from './observe-fetch.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const repo = realpathSync(join(here, '../../..'));
const pi = realpathSync(join(repo, 'eval/harnesses/pi/node_modules/.bin/pi'));
const node = realpathSync(process.execPath);
const modelId = { stub: 'synthetic-memory-stub', qwen: 'qwen3-4b-q4' };
const qwenSha256 = '7485fe6f11af29433bc51cab58009521f205840f5b4ae3a32fa7f92e8534fdf5';
const timeout = 120_000;
const now = () => performance.now();
const elapsed = (start) => Math.round((now() - start) * 100) / 100;
const jsonl = (path) => existsSync(path) ? readFileSync(path, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
const isPort = (port) => Number.isInteger(port) && port > 1023 && port < 65536;

function options() {
  const { values } = parseArgs({ options: {
    mode: { type: 'string' },
    port: { type: 'string', default: '38471' },
    'rogue-port': { type: 'string', default: '38472' },
    'llama-server': { type: 'string' },
    weights: { type: 'string' },
  } });
  assert.ok(Object.hasOwn(modelId, values.mode), 'Use --mode stub or --mode qwen');
  const port = Number(values.port);
  const roguePort = Number(values['rogue-port']);
  assert.ok(isPort(port) && isPort(roguePort) && port !== roguePort, 'Use two distinct nonprivileged TCP ports');
  assert.ok(values.mode === 'qwen' ? values['llama-server'] && values.weights : !values['llama-server'] && !values.weights,
    'Use explicit executable and weights paths for Qwen only');
  return {
    mode: values.mode, port, roguePort, model: modelId[values.mode],
    url: `http://${loopback}:${port}/v1`,
    ...(values.mode === 'qwen' && { llama: realpathSync(values['llama-server']), weights: realpathSync(values.weights) }),
  };
}

async function checkQwenAsset(path) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  const digest = hash.digest('hex');
  assert.equal(digest, qwenSha256, 'Qwen weights did not match the pinned Q4_K_M asset');
  return digest;
}

function createScope(root, label) {
  const base = join(root, label);
  directory(base);
  const dirs = Object.fromEntries(['pi-agent', 'work', 'sessions', 'store', 'tmp', 'config', 'cache', 'state', 'data'].map((key) => {
    const path = join(base, key);
    directory(path);
    return [key, path];
  }));
  const db = join(dirs.store, 'memory.db');
  const config = join(dirs.config, 'valise.json');
  writeJson(config, { model_location: 'local', privacy_mode: 'local', privacy: { health: 'private' } });
  writeJson(join(dirs['pi-agent'], 'settings.json'), {
    compaction: { enabled: false }, retry: { enabled: false }, cacheWarming: 'off',
  });
  return {
    base, dirs, db, config,
    env: {
      PATH: `${dirname(node)}:/usr/bin:/bin`,
      TMPDIR: dirs.tmp,
      XDG_CONFIG_HOME: dirs.config,
      XDG_CACHE_HOME: dirs.cache,
      XDG_STATE_HOME: dirs.state,
      XDG_DATA_HOME: dirs.data,
    },
  };
}

function inspect(path) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const get = (sql, ...args) => db.prepare(sql).get(...args);
    const all = (sql) => db.prepare(sql).all();
    const watermark = Number(get("SELECT value FROM flags WHERE name='compiled_through_rowid'")?.value ?? 0);
    return {
      watermark, lastRowid: get('SELECT max(rowid) AS n FROM records').n ?? 0,
      pendingUser: get("SELECT count(*) AS n FROM records WHERE rowid > ? AND source='user'", watermark).n,
      recordCanary: Boolean(get("SELECT record_id FROM records WHERE source='user' AND instr(content, ?)", canary)),
      injectionCanary: Boolean(get('SELECT injection_id FROM injections WHERE instr(rendered, ?)', canary)),
      canaryItemVisibilities: db.prepare('SELECT visibility FROM items WHERE instr(gist, ?) OR instr(detail, ?)').all(canary, canary).map(({ visibility }) => visibility),
      canaryStaging: db.prepare('SELECT compiled FROM staging WHERE instr(directive, ?)').all(canary).map(({ compiled }) => compiled),
      compileEvents: all("SELECT action, after FROM audit_log WHERE action IN ('compile_call', 'compile_error')").map(({ action, after }) => ({ action, ...JSON.parse(after) })),
    };
  } finally {
    db.close();
  }
}

function watchRss() {
  const peaks = new Map();
  const active = new Set();
  let samples = 0;
  function sample() {
    if (!active.size) return;
    try {
      const rows = execFileSync('/bin/ps', ['-o', 'pid=,rss=', '-p', [...active].join(',')], { encoding: 'utf8', timeout: 1000 });
      samples++;
      for (const [, pid, rss] of rows.matchAll(/(\d+)\s+(\d+)/g)) {
        peaks.set(+pid, Math.max(peaks.get(+pid) ?? 0, +rss));
      }
    } catch {
      // A process may exit between collecting active PIDs and ps reading them.
    }
  }
  const timer = setInterval(sample, 200).unref();
  return {
    add(pid) { active.add(pid); sample(); },
    remove(pid) { active.delete(pid); },
    close() { clearInterval(timer); return { samples, peakRssKiBByPid: Object.fromEntries(peaks) }; },
  };
}

function childExit(child) {
  return new Promise((resolve) => {
    child.once('error', (error) => resolve({ code: null, error: error.message }));
    child.once('close', (code, signal) => resolve({ code, signal }));
  });
}

function serverListeners(pid) {
  const rows = execFileSync('/usr/sbin/lsof', ['-nP', '-a', '-p', String(pid), '-iTCP', '-sTCP:LISTEN', '-Fn'], {
    encoding: 'utf8', timeout: 3000,
  });
  return rows.split('\n').filter((row) => row.startsWith('n')).map((row) => row.slice(1));
}

async function startService(run, scope, label, stubMode) {
  const config = run.config;
  const serverArgs = config.mode === 'stub'
    ? [join(here, 'stub.mjs'), String(config.port), config.model, stubMode, join(scope.base, `${label}-stub.jsonl`)]
    : [
        '--model', config.weights, '--alias', config.model, '--host', loopback, '--port', String(config.port),
        '--ctx-size', '16384', '--parallel', '2', '--reasoning', 'off', '--no-webui', '--no-webui-mcp-proxy',
      ];
  const executable = config.mode === 'stub' ? node : config.llama;
  const stderr = openSync(join(scope.base, `${label}-service.log`), 'wx', 0o600);
  const started = now();
  const entry = { label, executable, args: serverArgs };
  run.services.push(entry);
  const child = spawn(sandbox, restricted(run.profiles.server, 'server', config.port, config.roguePort,
    run.evidence, executable, serverArgs), { cwd: scope.dirs.work, env: scope.env, stdio: ['ignore', stderr, stderr] });
  closeSync(stderr);
  const exit = childExit(child).then((value) => { entry.exit = value; run.rss.remove(child.pid); return value; });
  entry.pid = child.pid;
  run.rss.add(child.pid);
  let stopping;
  const stop = () => (stopping ??= (async () => {
    const at = now();
    const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
    child.kill('SIGTERM');
    try { await exit; }
    finally { clearTimeout(timer); entry.shutdownMs = elapsed(at); }
  })());
  try {
    while (elapsed(started) < timeout) {
      assert.ok(!entry.exit, `Model service exited; see ${label}-service.log`);
      try {
        const response = await fetch(`${config.url}/models`, { redirect: 'error', signal: AbortSignal.timeout(1000) });
        if (response.ok) {
          const models = (await response.json()).data?.map(({ id }) => id);
          assert.deepEqual(models, [config.model], 'Service advertised an unexpected model list');
          assertQualified(run, 'server', child.pid);
          entry.listeners = serverListeners(child.pid);
          assert.deepEqual(entry.listeners, [`${loopback}:${config.port}`]);
          entry.servedModels = models;
          entry.readyMs = elapsed(started);
          return { stop, check: () => assert.ok(!entry.exit, 'Owned model service stopped unexpectedly') };
        }
        await response.body?.cancel();
      } catch (error) {
        if (error.code === 'ERR_ASSERTION') throw error;
      }
      await delay(100);
    }
    throw new Error(`Timed out waiting for model service ${label}`);
  } catch (error) {
    await stop();
    throw error;
  }
}

function assertQualified(run, role, pid) {
  assert.ok(jsonl(run.evidence).some((row) => row.role === role && row.pid === pid && row.pass && row.child.pass),
    `No inherited, same-PID Seatbelt evidence for ${role} ${pid}`);
}

async function startPi(run, scope, label, compileEveryTurns) {
  const artifacts = join(scope.base, label);
  directory(artifacts);
  const ledger = join(artifacts, 'requests.jsonl');
  const config = run.config;
  const env = {
    ...scope.env,
    PI_CODING_AGENT_DIR: scope.dirs['pi-agent'],
    PI_OFFLINE: '1',
    PI_SKIP_VERSION_CHECK: '1',
    PI_TELEMETRY: '0',
    VALISE_DB: scope.db,
    VALISE_CONFIG: scope.config,
    VALISE_TZ: 'UTC',
    VALISE_COMPILE_EVERY_TURNS: String(compileEveryTurns),
    VALISE_IDLE_COMPILE_S: '0',
    VALISE_COMPILE_REASONING: 'off',
    VALISE_PROFILE_REASONING: 'off',
    VALISE_COMPILE_TIMEOUT_MS: '45000',
    VALISE_SHUTDOWN_COMPILE_MS: '100000',
    VALISE_LOCAL_URL: config.url,
    VALISE_LOCAL_MODEL: config.model,
    VALISE_LOCAL_LEDGER: ledger,
  };
  const flags = [
    '--disable-warning=ExperimentalWarning', pi,
    '--mode', 'rpc', '--no-approve', '--no-context-files', '--no-skills', '--no-prompt-templates',
    '--no-extensions', '--no-mcp', '--no-tools', '--thinking', 'off',
    '--model', `protected-local/${config.model}`, '--system-prompt', join(repo, 'eval/benchmark/system.md'),
    '--session-dir', scope.dirs.sessions,
    '-e', join(here, 'local-provider.ts'), '-e', join(repo, 'adapters/pi/index.ts'),
  ];
  const started = now();
  const client = new PiRpc(sandbox, restricted(run.profiles.client, 'client', config.port, config.roguePort,
    run.evidence, node, flags), { cwd: scope.dirs.work, env, artifacts, timeoutMs: timeout });
  const entry = { label, pid: client.child.pid, args: flags, environmentKeys: Object.keys(env), turns: [] };
  run.sessions.push(entry);
  run.rss.add(client.child.pid);
  let closing;
  const close = () => (closing ??= (async () => {
    entry.close = await client.close();
    run.rss.remove(client.child.pid);
    entry.requests = jsonl(ledger);
    assert.equal(entry.close.code, 0, 'Pi did not shut down normally');
    assert.ok(!client.events.some(({ event }) => event.type === 'extension_error'));
    assert.doesNotMatch(readFileSync(join(artifacts, 'stderr.log'), 'utf8'), /Error loading extension|Failed to load extension/i);
  })());
  try {
    const state = await client.command('get_state');
    assertQualified(run, 'client', client.child.pid);
    assert.equal(`${state.model?.provider}/${state.model?.id}`, `protected-local/${config.model}`);
    assert.equal(state.autoCompactionEnabled, false);
    entry.selectedModel = state.model;
    entry.startupMs = elapsed(started);
    const messages = await client.command('get_messages');
    assert.ok(messages.messages.every(({ role }) => !['user', 'assistant', 'toolResult'].includes(role)),
      'Pi session started with prior chat messages');
    return { client, entry, close };
  } catch (error) {
    await close().catch(() => {});
    throw error;
  }
}

async function chat(piSession, prompt, expectedError = false) {
  const { client, entry } = piSession;
  if (expectedError) {
    const start = client.events.length;
    await assert.rejects(client.prompt(prompt), /Pi did not complete a successful model turn/);
    assert.ok(client.events.slice(start).some(({ event }) =>
      event.type === 'message_end' && event.message?.role === 'assistant' && event.message?.stopReason === 'error'));
    entry.turns.push({ expectedError: true });
    return;
  }
  const result = await client.prompt(prompt);
  assert.ok(result.answer.trim().length > 0 && Number.isFinite(result.firstTextMs));
  assert.deepEqual(result.toolCalls, []);
  entry.turns.push(result);
}

async function assertArtifacts(scope, piSession) {
  const state = await piSession.client.command('get_state');
  const transcript = realpathSync(state.sessionFile);
  assert.ok(within(scope.dirs.sessions, transcript));
  assert.ok(readFileSync(transcript, 'utf8').includes(canary), 'Synthetic canary absent from isolated Pi transcript');
  piSession.entry.transcript = transcript;
}

function assertCanary(session, snapshot) {
  const requests = session.entry.requests.filter(({ event }) => event === 'start');
  assert.ok(requests.some(({ task, sawCanary, sawCanaryInMemory }) => task === 'chat' && sawCanary && sawCanaryInMemory),
    'Synthetic canary absent from the injected memory block in Pi chat transport');
  assert.ok(requests.some(({ task, sawCanary }) => task === 'extract' && sawCanary),
    'Synthetic canary absent from native extract transport');
  assert.ok(snapshot.recordCanary && snapshot.injectionCanary, 'Synthetic canary absent from the isolated store');
}

function findOverlap(records) {
  const starts = records.filter(({ event }) => event === 'start');
  const ends = new Map(records.filter(({ event }) => event === 'body-end').map(({ id, atMs }) => [id, atMs]));
  const result = [];
  for (const chat of starts.filter(({ task }) => task === 'chat')) {
    for (const compile of starts.filter(({ task }) => task !== 'chat')) {
      const ms = Math.min(ends.get(chat.id), ends.get(compile.id)) - Math.max(chat.atMs, compile.atMs);
      if (ms > 0) result.push({ chat: chat.id, compile: compile.id, task: compile.task, overlapMs: Math.round(ms) });
    }
  }
  return result;
}

async function stubLane(run) {
  const normal = createScope(run.root, 'stub-outage');
  let service = await startService(run, normal, 'initial', 'good');
  try {
    const first = await startPi(run, normal, 'before-outage', 99);
    try {
      await chat(first, firstPrompt);
      await assertArtifacts(normal, first);
      await service.stop();
      assert.equal(await connect(loopback, run.config.port), 'ECONNREFUSED');
      await chat(first, secondPrompt, true);
    } finally { await first.close(); }
    run.outage = inspect(normal.db);
    assertCanary(first, run.outage);
    assert.equal(run.outage.watermark, 0);
    assert.equal(run.outage.pendingUser, 2);
    assert.deepEqual(run.outage.canaryStaging, [0]);
    assert.deepEqual(run.outage.canaryItemVisibilities, []);
    assert.ok(run.outage.compileEvents.some(({ action, error }) => action === 'compile_error' && error === 'HostModelError'));
    assert.ok(first.entry.requests.some(({ event, reason }) => event === 'fetch-error' && reason === 'ECONNREFUSED'));

    service = await startService(run, normal, 'restored', 'good');
    const retry = await startPi(run, normal, 'after-restore', 99);
    try {
      run.recovered = inspect(normal.db);
      assert.equal(run.recovered.pendingUser, 0);
      assert.equal(run.recovered.watermark, run.recovered.lastRowid);
      assert.deepEqual(run.recovered.canaryStaging, [1]);
      assert.ok(run.recovered.compileEvents.some(({ task, outcome }) => task === 'extract' && outcome === 'ok'));
    } finally { await retry.close(); }
  } finally { await service.stop(); }

  for (const mode of ['malformed', 'redirect', 'good']) {
    const scope = createScope(run.root, `stub-${mode}`);
    const listener = await startService(run, scope, mode, mode);
    try {
      const session = await startPi(run, scope, 'pi', mode === 'good' ? 2 : 99);
      try {
        await chat(session, firstPrompt, mode === 'redirect');
        if (mode !== 'redirect') await assertArtifacts(scope, session);
        if (mode === 'good') await chat(session, secondPrompt);
      } finally { await session.close(); }
      const snapshot = inspect(scope.db);
      run[mode] = snapshot;
      if (mode === 'redirect') {
        assert.ok(session.entry.requests.some(({ event, reason }) => event === 'fetch-error' && reason === 'unexpected redirect'));
        assert.ok(!jsonl(join(scope.base, 'redirect-stub.jsonl')).some(({ event }) => event === 'redirect-followed'));
      } else {
        assertCanary(session, snapshot);
        if (mode === 'malformed') {
          assert.equal(snapshot.watermark, 0);
          assert.ok(snapshot.compileEvents.some(({ task, outcome }) => task === 'extract' && outcome === 'bad_json'));
        } else {
          assert.equal(snapshot.pendingUser, 0);
          assert.ok(snapshot.canaryItemVisibilities.includes('private'));
          run.overlap = findOverlap(session.entry.requests);
          assert.ok(run.overlap.length, 'Stub chat and compile did not overlap');
        }
      }
    } finally { await listener.stop(); }
  }
}

async function qwenLane(run) {
  const scope = createScope(run.root, 'qwen');
  const service = await startService(run, scope, 'qwen', undefined);
  try {
    const session = await startPi(run, scope, 'pi', 2);
    try {
      await chat(session, firstPrompt);
      await chat(session, secondPrompt);
      await assertArtifacts(scope, session);
    } finally { await session.close(); }
    run.qwen = inspect(scope.db);
    run.overlap = findOverlap(session.entry.requests);
    assertCanary(session, run.qwen);
    assert.equal(run.qwen.pendingUser, 0, 'Native compile left pending user records');
    assert.ok(run.qwen.compileEvents.some(({ task, outcome }) => task === 'extract' && outcome === 'ok'));
    service.check();
  } finally { await service.stop(); }
}

async function main() {
  assert.equal(process.platform, 'darwin', 'The protected runner requires macOS Seatbelt');
  assert.equal(typeof process.execve, 'function', 'The protected runner requires Node with process.execve');
  process.umask(0o077);
  const config = options();
  // Verify local file identity before starting the lane timing or reading the synthetic prompt.
  const weightsSha256 = config.weights && await checkQwenAsset(config.weights);
  const root = mkdtempSync('/private/tmp/valise-protected-');
  chmodSync(root, 0o700);
  const profiles = Object.fromEntries(['server', 'client'].map((role) => [role, join(root, `${role}.sb`)]));
  const run = {
    status: 'running', config, root, profiles, node: process.version, weightsSha256, sessions: [], services: [],
    nonlocalProbe: reserved, evidence: join(root, 'seatbelt.jsonl'), rss: watchRss(),
  };
  const started = now();
  console.log(root);
  const sockets = new Set();
  let rogueAccepts = 0;
  const rogue = createServer((socket) => {
    rogueAccepts++;
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    socket.end();
  });
  try {
    for (const [role, path] of Object.entries(profiles)) {
      writeFileSync(path, policy(role, config.port), { mode: 0o600 });
    }
    await new Promise((resolve, reject) => {
      rogue.once('error', reject);
      rogue.listen({ host: loopback, port: config.roguePort, exclusive: true }, resolve);
    });
    assert.equal(await connect(loopback, config.roguePort), 'connected', 'Rogue control listener was unreachable before restricting');
    assert.equal(await connect(loopback, config.port), 'ECONNREFUSED', 'Designated service port is not free');
    const bootstrap = createScope(root, 'bootstrap');
    const version = execFileSync(sandbox, ['-f', profiles.client, node, pi, '--version'], {
      env: { ...bootstrap.env, PI_CODING_AGENT_DIR: bootstrap.dirs['pi-agent'], PI_OFFLINE: '1', PI_SKIP_VERSION_CHECK: '1', PI_TELEMETRY: '0' },
      cwd: root, encoding: 'utf8', timeout: 10000,
    }).trim();
    assert.equal(version, '1.5.2');
    run.piVersion = version;
    if (config.mode === 'stub') await stubLane(run);
    else await qwenLane(run);
    assert.equal(rogueAccepts, 1, 'Rogue control listener accepted a connection from inside a restriction');
    run.status = 'passed';
  } catch (error) {
    run.status = 'failed';
    run.failure = error.stack;
    console.error(error);
    process.exitCode = 1;
  } finally {
    for (const socket of sockets) socket.destroy();
    if (rogue.listening) await new Promise((resolve) => rogue.close(resolve));
    run.rogueAccepts = rogueAccepts;
    run.rss = run.rss.close();
    run.wallMs = elapsed(started);
    writeJson(join(root, 'summary.json'), run);
  }
}

await main();

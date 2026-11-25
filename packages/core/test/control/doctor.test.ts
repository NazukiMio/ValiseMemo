// BETA-1: `valise doctor`. No network, no model; the daemon check starts a throwaway daemon on a temp store.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { checkDaemon, checkHermesProfile, checkNode, doctorExitCode, formatDoctor, hermesBlock, runDoctor } from '../../src/control/doctor.ts';
import { runCli } from '../../src/control/cli.ts';
import { openStore, setFlag } from '../../src/store/db.ts';

const SECRET = 'sk-doctor-test-secret-value';
const tmp = () => mkdtempSync(join(tmpdir(), 'doctor-test-'));

test('node check: fails below 24 with a fix, passes on this Node', () => {
  assert.equal(checkNode('22.5.0').status, 'fail');
  assert.match(checkNode('22.5.0').fix!, /24/);
  assert.equal(checkNode('24.0.0').status, 'pass');
  assert.equal(checkNode().status, 'pass');
});

test('config: a set key variable passes and is named, never printed; an unset one fails with a fix', async () => {
  const dir = tmp();
  try {
    writeFileSync(join(dir, 'valise.json'), JSON.stringify({ compile: { base_url: 'https://compile.example.test/v1', model: 'm', api_key_env: 'DOCTOR_TEST_KEY' } }));
    const store = join(dir, 'memory.db');
    const ok = await runDoctor({ store, env: { DOCTOR_TEST_KEY: SECRET }, skipDaemon: true });
    const text = formatDoctor(ok);
    assert.doesNotMatch(text, new RegExp(SECRET));
    assert.match(text, /key variable DOCTOR_TEST_KEY is set/);
    assert.match(text, /cues on/);
    assert.equal(doctorExitCode(ok), 0);
    const bad = await runDoctor({ store, env: {}, skipDaemon: true });
    assert.equal(doctorExitCode(bad), 1);
    assert.match(formatDoctor(bad), /DOCTOR_TEST_KEY is not set[^\n]*\n\s+fix: export DOCTOR_TEST_KEY/);
    writeFileSync(join(dir, 'valise.json'), JSON.stringify({ compile: { base_url: 'https://compile.example.test/v1', model: 'm', api_key_env: 'DOCTOR_TEST_KEY', cues: false } }));
    assert.match(formatDoctor(await runDoctor({ store, env: { DOCTOR_TEST_KEY: SECRET }, skipDaemon: true })), /cues off/);
    writeFileSync(join(dir, 'valise.json'), '{ "compile": { "cues": "yes" } }');
    const broken = await runDoctor({ store, env: {}, skipDaemon: true });
    assert.equal(doctorExitCode(broken), 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('embedding: a missing sidecar python fails with the pip hint; no embedding is a skip', async () => {
  const dir = tmp();
  try {
    const store = join(dir, 'memory.db');
    writeFileSync(join(dir, 'valise.json'), JSON.stringify({ embedding: { sidecar: { python: join(dir, 'no-python') } } }));
    const r = await runDoctor({ store, env: {}, skipDaemon: true });
    const c = r.find((x) => x.name === 'embedding sidecar')!;
    assert.equal(c.status, 'fail');
    assert.match(c.fix!, /requirements\.txt/);
    assert.equal(r.find((x) => x.name === 'sqlite-vec')!.status, 'skip');
    writeFileSync(join(dir, 'valise.json'), '{}');
    assert.equal((await runDoctor({ store, env: {}, skipDaemon: true })).find((x) => x.name === 'vectors')!.status, 'skip');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('daemon: a throwaway daemon starts and stops, and the real CLI prints it', async () => {
  const c = await checkDaemon();
  assert.equal(c.status, 'pass', c.detail);
  let text = '';
  const code = await runCli(['doctor'], { out: (t) => { text += t; }, err: () => {}, env: {} });
  assert.equal(code, 0, text);
  assert.match(text, /PASS\s+daemon/);
});

test('hermes block parser reads only the valisememo: keys', () => {
  const y = `context:\n  engine: valisememo\nvalisememo:\n  # c\n  mode: shadow\n  telegram:\n    chat_id: "123"\n    user_id: "456"\n  cli: true\n  # store: /x\nother:\n  mode: active\n`;
  assert.deepEqual(hermesBlock(y), { mode: 'shadow', chat_id: '123', user_id: '456', cli: 'true' });
});

test('hermes profile: mode, bound entries and the shadow hold are reported; a broken profile fails', async () => {
  const dir = tmp();
  try {
    const plugin = join(dir, 'plugin'); mkdirSync(plugin); writeFileSync(join(plugin, 'plugin.yaml'), 'name: valisememo\n');
    const profile = join(dir, 'profile'); mkdirSync(join(profile, 'plugins'), { recursive: true }); mkdirSync(join(profile, 'valisememo'));
    symlinkSync(plugin, join(profile, 'plugins', 'valisememo'), 'dir');
    writeFileSync(join(profile, 'config.yaml'), 'valisememo:\n  mode: shadow\n  telegram:\n    chat_id: "1"\n    user_id: "2"\n  cli: true\n');
    const before = await checkHermesProfile(profile);
    assert.equal(before.find((c) => c.name === 'hermes store')!.status, 'warn');
    const db = openStore(join(profile, 'valisememo', 'memory.db'));
    setFlag(db, 'host_entries:hermes', JSON.stringify(['cli', 'telegram:1:2']));
    setFlag(db, 'host_mode:hermes', 'shadow');
    db.close();
    const after = await checkHermesProfile(profile);
    assert.match(after.find((c) => c.name === 'hermes entries')!.detail, /cli, telegram:1:2/);
    assert.match(after.find((c) => c.name === 'hermes mode')!.detail, /shadow/);
    assert.match(after.find((c) => c.name === 'shadow hold')!.detail, /nothing reaches the compile route/);
    writeFileSync(join(profile, 'config.yaml'), 'valisememo:\n  mode: sometimes\n  cli: false\n');
    const broken = await checkHermesProfile(profile);
    assert.equal(broken.find((c) => c.name === 'hermes config')!.status, 'fail');
    assert.equal((await checkHermesProfile(join(dir, 'nope')))[0]!.status, 'fail');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

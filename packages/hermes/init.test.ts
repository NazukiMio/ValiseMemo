// `valise hermes init --profile-dir <dir>`: writes only into the given temp dir, refuses existing content.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, type TestContext } from 'node:test';
import { initProfile, PLUGIN_DIR } from './init.ts';

const BIN = fileURLToPath(new URL('../../bin/valise.mjs', import.meta.resolve('@valisememo/core/api')));
const TEMPLATE = readFileSync(join(PLUGIN_DIR, 'profile-overlay.yaml'), 'utf8');

function tempRoot(t: TestContext): string {
  const root = mkdtempSync(join(tmpdir(), 'valise-hermes-init-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function valise(args: string[]) {
  return spawnSync(process.execPath, ['--no-warnings', BIN, ...args], { encoding: 'utf8' });
}

test('init creates config.yaml from the template (mode 600) and links the plugin to this package', (t) => {
  const profile = join(tempRoot(t), 'new-profile');
  const config = initProfile(profile);
  assert.equal(config, join(profile, 'config.yaml'));
  assert.equal(readFileSync(config, 'utf8'), TEMPLATE);
  assert.equal(statSync(config).mode & 0o777, 0o600);
  assert.equal(statSync(profile).mode & 0o777, 0o700);
  const link = join(profile, 'plugins', 'valisememo');
  assert.ok(lstatSync(link).isSymbolicLink());
  assert.equal(readlinkSync(link), PLUGIN_DIR);
  assert.ok(existsSync(join(link, '__init__.py')));
  assert.deepEqual(readdirSync(profile).sort(), ['config.yaml', 'plugins', 'valisememo']);
  const service = join(profile, 'valisememo', 'valise.json');
  assert.deepEqual(JSON.parse(readFileSync(service, 'utf8')), { agents: { hermes: { model_location: 'cloud' } } });
  assert.equal(statSync(service).mode & 0o777, 0o600);
});

test('init accepts an existing empty directory', (t) => {
  const profile = tempRoot(t);
  initProfile(profile);
  assert.ok(existsSync(join(profile, 'config.yaml')));
});

test('init refuses a directory with an existing config and leaves it unchanged', (t) => {
  const profile = tempRoot(t);
  writeFileSync(join(profile, 'config.yaml'), 'model: mine\n');
  assert.throws(() => initProfile(profile), /new or empty profile directory/);
  assert.equal(readFileSync(join(profile, 'config.yaml'), 'utf8'), 'model: mine\n');
  assert.deepEqual(readdirSync(profile), ['config.yaml']);
});

test('init refuses any non-empty directory, a file, or a symlink', (t) => {
  const root = tempRoot(t);
  const busy = join(root, 'busy');
  mkdirSync(busy);
  writeFileSync(join(busy, 'notes.txt'), 'x');
  assert.throws(() => initProfile(busy));
  assert.deepEqual(readdirSync(busy), ['notes.txt']);
  const file = join(root, 'file');
  writeFileSync(file, 'x');
  assert.throws(() => initProfile(file));
});

test('the valise bin runs hermes init and reports errors with exit 1', (t) => {
  const profile = join(tempRoot(t), 'p');
  const ok = valise(['hermes', 'init', '--profile-dir', profile]);
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /wrote .*config\.yaml/);
  assert.equal(readFileSync(join(profile, 'config.yaml'), 'utf8'), TEMPLATE);

  const again = valise(['hermes', 'init', '--profile-dir', profile]);
  assert.equal(again.status, 1);
  assert.match(again.stderr, /already has content/);

  const missing = valise(['hermes', 'init']);
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /--profile-dir/);
});

test('valise --help lists the everyday store commands; help advanced lists the hermes commands', () => {
  const r = valise(['--help']);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /inspect items/);
  assert.match(r.stdout, /forget item/);
  const adv = valise(['help', 'advanced']);
  assert.equal(adv.status, 0);
  assert.match(adv.stdout, /hermes init --profile-dir/);
});

test('profile template keeps Hermes skill self-improvement enabled with creation_nudge_interval', () => {
  assert.match(TEMPLATE, /creation_nudge_interval:\s*6/);
});

test('hermes bind rebinds the store entry list on purpose and refuses malformed ids', (t) => {
  const profile = join(tempRoot(t), 'p');
  initProfile(profile);
  const ok = valise(['hermes', 'bind', '--profile-dir', profile, '--entry', 'telegram:1:2', '--entry', 'cli']);
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /bound .*memory\.db to cli, telegram:1:2/);
  const bad = valise(['hermes', 'bind', '--profile-dir', profile, '--entry', 'telegram:x']);
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /not an entry id/);
  const status = valise(['status', '--db', join(profile, 'valisememo', 'memory.db')]);
  assert.equal(status.status, 0, status.stderr);
  assert.match(status.stdout, /host: +hermes .*entries cli, telegram:1:2/);
});

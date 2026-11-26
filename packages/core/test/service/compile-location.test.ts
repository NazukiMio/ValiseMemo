// C4: a compile route counts as local only when the user registers exactly that route; any change voids it; keyless
// local routes work. Invented content only.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runCli } from '../../src/control/cli.ts';
import { runDoctor, formatDoctor } from '../../src/control/doctor.ts';
import { openStore } from '../../src/store/db.ts';

function temp(t: { after(fn: () => void): void }) {
  const dir = mkdtempSync(join(tmpdir(), 'valise-loc-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = join(dir, 'memory.db');
  openStore(store).close();
  return { dir, store };
}

async function cli(args: string[], o: { confirm?: boolean; answers?: string[]; env?: Record<string, string> } = {}) {
  const r = { code: -1, out: '', err: '' };
  const answers = [...(o.answers ?? [])];
  r.code = await runCli(args, {
    out: (x) => void (r.out += x), err: (x) => void (r.err += x),
    confirm: async (p) => { r.out += p; return o.confirm ?? false; },
    ask: async (p) => { r.out += p; return answers.shift() ?? ''; },
    env: o.env ?? {},
  });
  return r;
}

test('model local: refused without a yes; registered with one (audited); any route change voids it; cloud clears it', async (t) => {
  const { dir, store } = temp(t);
  const cfg = (model: string) => writeFileSync(join(dir, 'valise.json'), JSON.stringify({ compile: { base_url: 'http://127.0.0.1:11434/v1', model } }));
  cfg('qwen');
  assert.match((await cli(['--db', store, 'model'])).out, /key none \(keyless\)[\s\S]*location:\s+cloud \(default/);
  assert.match((await cli(['--db', store, 'status'])).out, /key variable none \(keyless\)\s+location cloud/);

  const no = await cli(['--db', store, 'model', 'local'], { confirm: false });
  assert.equal(no.code, 1);
  assert.match(no.out, /not if this address is a\s+gateway or proxy to a cloud provider/);
  assert.match(no.out, /Not registered/);

  const yes = await cli(['--db', store, 'model', 'local'], { confirm: true });
  assert.equal(yes.code, 0, yes.err);
  assert.match((await cli(['--db', store, 'status'])).out, /location local \(registered\)/);
  assert.match((await cli(['--db', store, 'privacy', 'show'])).out, /you registered it as local/);
  const db = openStore(store);
  assert.ok(db.prepare("SELECT 1 FROM audit_log WHERE action = 'compile_location_set'").get());
  db.close();

  cfg('qwen-bigger');
  assert.match((await cli(['--db', store, 'status'])).out, /location cloud \(local registration void: the route changed\)/);
  assert.match((await cli(['--db', store, 'model'])).out, /different endpoint, model or key variable/);

  cfg('qwen');
  assert.match((await cli(['--db', store, 'status'])).out, /location local \(registered\)/);
  assert.equal((await cli(['--db', store, 'model', 'cloud'])).code, 0);
  assert.match((await cli(['--db', store, 'status'])).out, /location cloud\n/);
});

test('setup: an endpoint brings one more question, whether it runs on a machine you control; yes registers it', async (t) => {
  const { store } = temp(t);
  const r = await cli(['--db', store, 'setup'], { answers: ['', 'http://127.0.0.1:11434/v1', 'qwen', '', 'y'] });
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /Enter for none/);
  assert.match(r.out, /registered as local/);
  assert.match((await cli(['--db', store, 'status'])).out, /key variable none \(keyless\)\s+location local \(registered\)/);
});

test('doctor: a keyless route passes as cloud until registered; a missing key variable fails with an export fix', async (t) => {
  const { dir, store } = temp(t);
  writeFileSync(join(dir, 'valise.json'), JSON.stringify({ compile: { base_url: 'http://127.0.0.1:11434/v1', model: 'qwen' } }));
  const ok = formatDoctor(await runDoctor({ store, env: {}, skipDaemon: true } as never));
  assert.match(ok, /PASS\s+compile route\s+cloud route, no key \(keyless\)/);
  writeFileSync(join(dir, 'valise.json'), JSON.stringify({ compile: { base_url: 'https://compile.example.test/v1', model: 'm', api_key_env: 'LOC_TEST_KEY' } }));
  const bad = formatDoctor(await runDoctor({ store, env: {}, skipDaemon: true } as never));
  assert.match(bad, /FAIL\s+compile route\s+the key variable LOC_TEST_KEY is not set here[^\n]*\n\s+fix: export LOC_TEST_KEY/);
});

test('C4 regression: a new endpoint never inherits the old key variable; the same endpoint keeps it unless "-"', async (t) => {
  const { dir, store } = temp(t);
  const cfgPath = join(dir, 'valise.json');
  writeFileSync(cfgPath, JSON.stringify({ compile: { base_url: 'https://compile.example.test/v1', model: 'm', api_key_env: 'OLD_KEY' } }));
  const moved = await cli(['--db', store, 'setup'], { answers: ['', 'http://127.0.0.1:11434/v1', 'qwen', '', 'n'], env: { OLD_KEY: 'k' } });
  assert.equal(moved.code, 0, moved.err);
  assert.match(moved.out, /Enter for none/);
  assert.equal(JSON.parse(readFileSync(cfgPath, 'utf8')).compile.api_key_env, undefined);
  writeFileSync(cfgPath, JSON.stringify({ compile: { base_url: 'https://compile.example.test/v1', model: 'm', api_key_env: 'OLD_KEY' } }));
  const same = await cli(['--db', store, 'setup'], { answers: ['', 'https://compile.example.test/v1', 'm', '', 'n'] });
  assert.match(same.out, /Enter keeps OLD_KEY, - for none/);
  assert.equal(JSON.parse(readFileSync(cfgPath, 'utf8')).compile.api_key_env, 'OLD_KEY');
  await cli(['--db', store, 'setup'], { answers: ['', 'https://compile.example.test/v1', 'm', '-', 'n'] });
  assert.equal(JSON.parse(readFileSync(cfgPath, 'utf8')).compile.api_key_env, undefined);
});

test('C4 regression: privacy show names the compile model even when this shell lacks the key (the service reads it)', async (t) => {
  const { dir, store } = temp(t);
  writeFileSync(join(dir, 'valise.json'), JSON.stringify({ compile: { base_url: 'https://compile.example.test/v1', model: 'm', api_key_env: 'SVC_KEY' } }));
  const r = await cli(['--db', store, 'privacy', 'show'], { env: {} });
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /where memories go: [^\n]*and the compile model/);
  assert.doesNotMatch((await cli(['--db', store, 'privacy', 'explain'], { env: {} })).out, /no compile model/);
});

// M-priv-2: the user controls privacy: `tier`, `approve`, `privacy show`, the config file, inspect filters
// (docs/06 §6.2). Invented content.

import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { runCli } from '../../src/control/cli.ts';
import { loadEffectiveConfig } from '../../src/control/config-file.ts';
import { ConfigError } from '../../src/retrieve/config.ts';
import { type Db } from '../../src/store/db.ts';
import { saveSnapshot } from '../../src/store/injections.ts';
import { createItem, getItem, updateItem } from '../../src/store/items.ts';
import { appendRecord } from '../../src/store/records.ts';
import { freshStore } from '../helpers.ts';

const MIRA = '用户的姐妹 Mira 住在 Hobart，在海洋研究所上班';
const PILL = '用户在吃一种控制焦虑的药';

function seed() {
  const s = freshStore();
  const r1 = appendRecord(s.db, { session_id: s.session, role: 'user', source: 'user', content: 'My sister Mira lives in Hobart' });
  const mira = createItem(s.db, { partition: 'relation', kind: 'fact', gist: MIRA, source_type: 'user_stated', visibility: 'private', evidence: [r1.record_id] });
  const r2 = appendRecord(s.db, { session_id: s.session, role: 'user', source: 'user', content: '我在吃一种控制焦虑的药' });
  const pill = createItem(s.db, { partition: 'user', kind: 'fact', gist: PILL, source_type: 'user_stated', status: 'candidate', visibility: 'private', evidence: [r2.record_id] });
  const r3 = appendRecord(s.db, { session_id: s.session, role: 'user', source: 'user', content: '我对花粉过敏' });
  const other = createItem(s.db, { partition: 'user', kind: 'fact', gist: '用户对花粉过敏', source_type: 'user_stated', status: 'candidate', evidence: [r3.record_id] });
  const r4 = appendRecord(s.db, { session_id: s.session, role: 'user', source: 'user', content: '我喝燕麦拿铁' });
  const latte = createItem(s.db, { partition: 'user', kind: 'preference', gist: '用户只喝燕麦拿铁', source_type: 'user_stated', importance: 3, evidence: [r4.record_id] });
  saveSnapshot(s.db, '用户只喝燕麦拿铁。', [latte.item_id], 10);
  s.db.close();
  return { ...s, mira: mira.item_id, pill: pill.item_id, other: other.item_id, latte: latte.item_id };
}

interface Run { code: number; out: string; err: string }
async function cli(path: string | undefined, args: string[], env: Record<string, string | undefined> = {}, answer = false): Promise<Run> {
  const r: Run = { code: -1, out: '', err: '' };
  r.code = await runCli(path ? ['--db', path, ...args] : args, {
    out: (t) => void (r.out += t),
    err: (t) => void (r.err += t),
    confirm: async () => answer,
    env: { VALISE_CONFIG: join(tmpdir(), 'valise-no-such-config.json'), ...env },
  });
  return r;
}
const open = (path: string) => new DatabaseSync(path);
const row = (path: string, id: string) => open(path).prepare('SELECT status, source_type, visibility FROM items WHERE item_id = ?').get(id) as Record<string, string>;
const auditText = (path: string) => JSON.stringify(open(path).prepare('SELECT * FROM audit_log').all());
const dirty = (path: string) => (open(path).prepare("SELECT value FROM flags WHERE name = 'profile_dirty'").get() as { value: string } | undefined)?.value === '1';

describe('M-priv-2 valise tier', () => {
  test('the user opens a private item and closes it again; audit rows hold no gist; the profile is marked for a rebuild', async () => {
    const s = seed();
    const up = await cli(s.path, ['tier', s.mira, 'open']);
    assert.equal(up.code, 0, up.err);
    assert.match(up.out, new RegExp(`${s.mira}: private -> open`));
    assert.equal(row(s.path, s.mira).visibility, 'open');
    assert.ok(dirty(s.path), 'profile_dirty set, so the next session renders Mira at once');
    assert.equal((await cli(s.path, ['tier', s.mira, 'sealed'])).code, 0);
    assert.equal(row(s.path, s.mira).visibility, 'sealed');
    const audits = open(s.path).prepare("SELECT actor, before, after FROM audit_log WHERE target = ? AND action = 'update'").all(s.mira) as { actor: string; before: string; after: string }[];
    assert.deepEqual(audits.map((a) => [a.actor, JSON.parse(a.before).visibility, JSON.parse(a.after).visibility]), [['user', 'private', 'open'], ['user', 'open', 'sealed']]);
    assert.ok(!auditText(s.path).includes('Hobart'), 'no gist text in the audit table');
  });

  test('--dry-run writes nothing; same value is a no-op; unknown id exits 2; bad tier is a usage error', async () => {
    const s = seed();
    const dry = await cli(s.path, ['tier', s.mira, 'open', '--dry-run']);
    assert.equal(dry.code, 0);
    assert.match(dry.out, /dry run/i);
    assert.equal(row(s.path, s.mira).visibility, 'private');
    const same = await cli(s.path, ['tier', s.mira, 'private']);
    assert.equal(same.code, 0);
    assert.match(same.out, /unchanged/);
    const none = await cli(s.path, ['tier', 'it_nope', 'open']);
    assert.equal(none.code, 2);
    assert.match(none.err + none.out, /no such item: it_nope/);
    const bad = await cli(s.path, ['tier', s.mira, 'public']);
    assert.equal(bad.code, 1);
    assert.match(bad.err, /open, private or sealed/);
  });

  test('the compiler still cannot lower visibility (N6 unchanged)', () => {
    const { db, session } = freshStore();
    const r = appendRecord(db, { session_id: session, role: 'user', source: 'user', content: 'x' });
    const it = createItem(db, { partition: 'user', kind: 'fact', gist: 'x', source_type: 'user_stated', visibility: 'private', evidence: [r.record_id] });
    assert.throws(() => updateItem(db, it.item_id, 1, { visibility: 'open' }, 'compiler'), /visibility/);
  });
});

describe('M-priv-2 valise approve', () => {
  test('approves one candidate: confirmed + user_confirmed, visibility kept, nothing else touched, no gist in audit', async () => {
    const s = seed();
    const r = await cli(s.path, ['approve', s.pill]);
    assert.equal(r.code, 0, r.err);
    assert.deepEqual({ ...row(s.path, s.pill) }, { status: 'confirmed', source_type: 'user_confirmed', visibility: 'private' });
    assert.deepEqual({ ...row(s.path, s.other) }, { status: 'candidate', source_type: 'user_stated', visibility: 'open' });
    const a = open(s.path).prepare("SELECT actor, before, after FROM audit_log WHERE target = ? AND action = 'approve'").get(s.pill) as { actor: string; before: string; after: string };
    assert.equal(a.actor, 'user');
    assert.deepEqual(JSON.parse(a.before), { status: 'candidate', source_type: 'user_stated', visibility: 'private' });
    assert.deepEqual(JSON.parse(a.after), { status: 'confirmed', source_type: 'user_confirmed', visibility: 'private' });
    assert.ok(!auditText(s.path).includes('焦虑'));
    assert.ok(dirty(s.path));
  });

  test('--tier sets visibility on approval; a non-candidate is refused with exit 2; unknown id exit 2', async () => {
    const s = seed();
    assert.equal((await cli(s.path, ['approve', s.pill, '--tier', 'open'])).code, 0);
    assert.equal(row(s.path, s.pill).visibility, 'open');
    const again = await cli(s.path, ['approve', s.pill]);
    assert.equal(again.code, 2);
    assert.match(again.err + again.out, /not pending: status confirmed/);
    assert.equal((await cli(s.path, ['approve', 'it_nope'])).code, 2);
  });

  test('--all-pending lists first; without --yes it asks (no → aborted, nothing changed); with --yes it approves only candidates', async () => {
    const s = seed();
    const no = await cli(s.path, ['approve', '--all-pending'], {}, false);
    assert.equal(no.code, 1);
    assert.match(no.out, new RegExp(`${s.pill}[\\s\\S]*${s.other}`));
    assert.match(no.out, /Aborted/);
    assert.equal(row(s.path, s.pill).status, 'candidate');
    const yes = await cli(s.path, ['approve', '--all-pending', '--yes']);
    assert.equal(yes.code, 0);
    assert.equal(row(s.path, s.pill).status, 'confirmed');
    assert.equal(row(s.path, s.other).status, 'confirmed');
    assert.deepEqual({ ...row(s.path, s.mira) }, { status: 'confirmed', source_type: 'user_stated', visibility: 'private' }, 'non-candidates untouched');
    assert.equal((await cli(s.path, ['approve', '--all-pending', '--yes'])).code, 2, 'nothing pending');
  });

  test('forget after tier and approve leaves 0 bytes of the gist', async () => {
    const s = seed();
    await cli(s.path, ['tier', s.mira, 'open']);
    await cli(s.path, ['approve', s.pill]);
    const recs = open(s.path).prepare('SELECT record_id FROM item_evidence WHERE item_id IN (?, ?)').all(s.mira, s.pill) as { record_id: string }[];
    assert.equal((await cli(s.path, ['forget', 'record', ...recs.map((r) => r.record_id), '--yes'])).code, 0);
    let hits = 0;
    for (const f of [s.path, `${s.path}-wal`, `${s.path}-shm`]) if (existsSync(f)) for (const m of ['Hobart', '焦虑']) hits += readFileSync(f).includes(Buffer.from(m)) ? 1 : 0;
    assert.equal(hits, 0);
  });
});

describe('M-priv-2 config file and precedence', () => {
  const dir = mkdtempSync(join(tmpdir(), 'valise-cfg-'));
  after(() => rmSync(dir, { recursive: true, force: true }));
  const file = (name: string, body: unknown, mode = 0o600) => {
    const p = join(dir, name);
    writeFileSync(p, typeof body === 'string' ? body : JSON.stringify(body));
    chmodSync(p, mode);
    return p;
  };

  test('defaults when no file and no env', () => {
    const r = loadEffectiveConfig({ VALISE_CONFIG: join(dir, 'missing.json') });
    assert.equal(r.config.privacy_mode, 'balanced');
    assert.equal(r.config.model_location, 'cloud');
    assert.equal(r.sources.privacy_mode, 'default');
    assert.equal(r.sources.privacy.health, 'preset');
    assert.equal(r.fileExists, false);
  });

  test('file over default, env over file, per key and per category', () => {
    const p = file('a.json', { privacy_mode: 'local', model_location: 'local', privacy: { health: 'private', money: 'ask' } });
    const f = loadEffectiveConfig({ VALISE_CONFIG: p });
    assert.deepEqual([f.config.privacy_mode, f.sources.privacy_mode], ['local', 'file']);
    assert.deepEqual([f.config.privacy.health, f.sources.privacy.health], ['private', 'file']);
    assert.equal(f.sources.privacy.trauma, 'preset');
    const e = loadEffectiveConfig({ VALISE_CONFIG: p, VALISE_PRIVACY_MODE: 'strict', VALISE_PRIVACY: 'health=open' });
    assert.deepEqual([e.config.privacy_mode, e.sources.privacy_mode], ['strict', 'env']);
    assert.deepEqual([e.config.model_location, e.sources.model_location], ['local', 'file']);
    assert.deepEqual([e.config.privacy.health, e.sources.privacy.health], ['open', 'env']);
    assert.deepEqual([e.config.privacy.money, e.sources.privacy.money], ['ask', 'file']);
  });

  test('invalid values, unknown keys and bad JSON fail loudly, naming the file', () => {
    assert.throws(() => loadEffectiveConfig({ VALISE_CONFIG: file('b.json', { privacy_mode: 'paranoid' }) }), (e: Error) => e instanceof ConfigError && /b\.json/.test(e.message));
    assert.throws(() => loadEffectiveConfig({ VALISE_CONFIG: file('c.json', { privacy: { health: 'secret' } }) }), ConfigError);
    assert.throws(() => loadEffectiveConfig({ VALISE_CONFIG: file('d.json', { timezone: 'UTC' }) }), /unknown key "timezone"/);
    assert.throws(() => loadEffectiveConfig({ VALISE_CONFIG: file('e.json', '{ privacy_mode: local') }), /not valid JSON/);
    assert.throws(() => loadEffectiveConfig({ VALISE_CONFIG: join(dir, 'missing.json'), VALISE_MODEL_LOCATION: 'edge' }), ConfigError);
  });

  test('privacy environment entries reject extra equals without exposing their values', async () => {
    const path = join(dir, 'missing.json');
    const env = { VALISE_CONFIG: path, VALISE_PRIVACY: 'health=open=private' };
    const valid = loadEffectiveConfig({ VALISE_CONFIG: path, VALISE_PRIVACY: ' , health = open , , money = private, ' });
    assert.equal(valid.levels.health, 'open');
    assert.equal(valid.levels.money, 'private');
    assert.throws(() => loadEffectiveConfig(env), ConfigError);
    const result = await cli(undefined, ['privacy', 'show'], env);
    assert.equal(result.code, 1);
    assert.match(result.err, /VALISE_PRIVACY/);
    assert.doesNotMatch(result.out + result.err, /health|open|private/);
  });

  test('a file readable by others is a warning, not an error', () => {
    const r = loadEffectiveConfig({ VALISE_CONFIG: file('f.json', { privacy_mode: 'local' }, 0o644) });
    assert.equal(r.config.privacy_mode, 'local');
    assert.match(r.warnings.join('\n'), /0644.*0600/);
  });

  test('valise privacy show prints effective values with their origin', async () => {
    const p = file('g.json', { privacy: { health: 'open' } });
    const r = await cli(undefined, ['privacy', 'show'], { VALISE_CONFIG: p, VALISE_MODEL_LOCATION: 'local' });
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /privacy_mode\s+balanced\s+\(default\)/);
    assert.match(r.out, /model_location\s+local\s+\(env\)/);
    assert.match(r.out, /health\s+open\s+\(file\)/);
    assert.match(r.out, /money\s+private\s+\(preset balanced\)/);
    assert.ok(r.out.includes(p));
    const bad = await cli(undefined, ['privacy', 'show'], { VALISE_CONFIG: file('h.json', { privacy_mode: 'x' }) });
    assert.equal(bad.code, 1);
    assert.match(bad.err, /privacy_mode/);
  });
});

describe('M-priv-2 inspect', () => {
  test('inspect items --visibility filters; summary lines mark non-open items', async () => {
    const s = seed();
    const priv = await cli(s.path, ['inspect', 'items', '--visibility', 'private']);
    assert.equal(priv.code, 0);
    assert.ok(priv.out.includes(s.mira) && priv.out.includes(s.pill) && !priv.out.includes(s.latte));
    assert.match(priv.out, /\[[^\]]*private/);
    const bad = await cli(s.path, ['inspect', 'items', '--visibility', 'public']);
    assert.equal(bad.code, 1);
  });

  test('inspect profile notes the private items that are not in it', async () => {
    const s = seed();
    const r = await cli(s.path, ['inspect', 'profile']);
    assert.equal(r.code, 0);
    assert.match(r.out, /2 private items are not in the profile; they are recalled on matching topics/);
  });
});

void getItem;
export type { Db };

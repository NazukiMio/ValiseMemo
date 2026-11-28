// MIGRATE-1: an invented old-agent history through pack → dry run → import (stub compile route, real in-process
// daemon) → intake review → verify. 0 real model calls; every name, number and address below is invented.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import { prepareExperienceBatch } from '../../src/compile/experience.ts';
import { runCli } from '../../src/control/cli.ts';
import { matchEntry } from '../../src/migrate/intake.ts';
import { importPlan, MigrateFormatError, packMigration, parseExport, planImport } from '../../src/migrate/migrate.ts';
import { MemoryService } from '../../src/service/api.ts';
import { callService } from '../../src/service/client.ts';
import { startDaemon } from '../../src/service/daemon.ts';
import { openStore, type Db } from '../../src/store/db.ts';
import { forgetRecords } from '../../src/store/forget.ts';
import { appendRecord, openSession } from '../../src/store/records.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitFor(cond: () => boolean, ms = 8000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await sleep(25);
  }
}

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'valise-migrate-'));
  after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const EMAIL = 'lin.qiao@example.org';
const PHONE = '+34 612 345 678';
const lines = (rows: object[]) => rows.map((r) => JSON.stringify(r)).join('\n') + '\n';

/** An invented raw dump: two human sessions, one cron session, a memory file and two failures. */
function rawDump(dir: string) {
  const messages = join(dir, 'raw-messages.jsonl');
  writeFileSync(messages, lines([
    { session_id: 's1', ts: '2026-10-02T20:00:00+02:00', role: 'user', content: `我养了一只叫团子的仓鼠，有事发邮件到 ${EMAIL}` },
    { session_id: 's1', ts: '2026-10-02T20:00:30+02:00', role: 'assistant', content: '团子听起来很可爱。' },
    { session_id: 's1', ts: '2026-10-02T20:01:00+02:00', role: 'tool', tool_name: 'calendar', content: 'no events' },
    { session_id: 'c9', ts: '2026-10-03T07:00:00+02:00', role: 'user', content: '[cron] daily digest', cron: true, task: 'daily digest', ok: true },
    { session_id: 's2', ts: '2026-10-05T09:00:00+02:00', role: 'user', content: `我改成每周四晚上去攀岩了，电话是 ${PHONE}` },
    { session_id: 's2', ts: '2026-10-05T09:00:20+02:00', role: 'assistant', content: '记下了，每周四晚上攀岩。' },
    { session_id: 's2', ts: '2026-10-05T09:01:00+02:00', role: 'user', content: '体检报告说我血压有点高', sensitive: true },
  ]));
  const mem = join(dir, 'mem');
  mkdirSync(mem);
  writeFileSync(join(mem, 'MEMORY.md'), [
    '# Memory', '',
    '- M01 用户每周三晚上去攀岩',
    '- M02 用户养了一只叫团子的仓鼠',
    '- M03 用户喜欢喝燕麦拿铁',
  ].join('\n'));
  const failures = join(dir, 'raw-failures.jsonl');
  writeFileSync(failures, lines([
    { date: '2026-10-06', failure_type: 'stale', memory_ref: 'M01', what_happened: '用户改到周四后我仍按周三提醒', evidence: 's2 2026-10-05', user_reaction: '纠正了一次', root_cause_guess: '没有更新 M01' },
    { date: '2026-10-07', failure_type: 'wrong_place', what_happened: '把工具报错经验写进了关于用户的记忆', uncertain: true },
  ]));
  return { messages, memory: mem, failures };
}

function packDir(): string {
  const dir = tempDir();
  const raw = rawDump(dir);
  packMigration({ agent: 'hermes', messages: raw.messages, memory: [raw.memory], failures: raw.failures, out: join(dir, 'export'), now: new Date('2026-11-25T10:00:00Z') });
  return join(dir, 'export');
}

describe('migrate/v1 pack and parse', () => {
  test('pack writes the layout, redacts by fixed rules, keeps cron as metadata only', () => {
    const out = packDir();
    const manifest = JSON.parse(readFileSync(join(out, 'manifest.json'), 'utf8'));
    assert.equal(manifest.format, 'migrate/v1');
    assert.deepEqual(manifest.counts, { sessions: 2, messages: 6, cron_sessions: 1, memory_files: 1, failures: 2 });
    assert.equal(manifest.redaction.rules, 'valise-migrate-v1');
    assert.equal(manifest.redaction.hits.email, 1);
    assert.equal(manifest.redaction.hits.phone, 1);
    assert.deepEqual(manifest.cron_sessions, [{ session_id: 'c9', started_at: '2026-10-03T07:00:00+02:00', task: 'daily digest', ok: true }]);
    const all = readdirSync(out, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => join(e.parentPath, e.name));
    assert.equal(all.length, 5);
    for (const f of all) {
      const text = readFileSync(f, 'utf8');
      assert.ok(!text.includes(EMAIL) && !text.includes('612 345 678'), `${f} holds an unredacted value`);
      assert.ok(!text.includes('daily digest') || f.endsWith('manifest.json'), 'cron content only as metadata');
    }
    const memManifest = JSON.parse(readFileSync(join(out, 'memory', 'manifest.json'), 'utf8'));
    assert.equal(memManifest[0].path, 'MEMORY.md');
    assert.match(memManifest[0].mtime, /Z$/);
  });

  test('bad input is refused before anything is written, and the error names the line but not the content', () => {
    const out = packDir();
    const conv = join(out, 'conversations.jsonl');
    const original = readFileSync(conv, 'utf8');
    for (const [bad, why] of [
      [{ session_id: 's', ts: '2026-10-02 20:00:00', role: 'user', content: '秘密内容甲' }, /zone/],
      [{ session_id: 's', ts: '2026-10-02T20:00:00Z', role: 'system', content: '秘密内容甲' }, /role/],
    ] as const) {
      writeFileSync(conv, original + JSON.stringify(bad) + '\n');
      assert.throws(() => parseExport(out), (e: Error) => e instanceof MigrateFormatError && why.test(e.message) && /conversations\.jsonl:7/.test(e.message) && !e.message.includes('秘密'));
    }
    writeFileSync(conv, original + '{not json\n');
    assert.throws(() => parseExport(out), /conversations\.jsonl:7: not valid JSON/);
    writeFileSync(conv, original);
    writeFileSync(join(out, 'memory', 'manifest.json'), JSON.stringify([{ path: '../manifest.json', mtime: '2026-10-01T00:00:00Z', bytes: 1 }]));
    assert.throws(() => parseExport(out), /stay inside memory/);
  });
});

describe('import: refusals, idempotency, strict privacy', () => {
  test('a store in daily use is refused unless after-use; re-import adds nothing; a forgotten line never returns', () => {
    const out = packDir();
    const dir = tempDir();
    const db = openStore(join(dir, 'memory.db'));
    after(() => db.close());
    const s = openSession(db, 'live-host');
    appendRecord(db, { session_id: s, role: 'user', source: 'user', content: '今天天气不错' });
    const plan = planImport(parseExport(out));
    assert.throws(() => importPlan(db, plan), { name: 'MigrateRefused' });
    const first = importPlan(db, plan, { afterUse: true });
    assert.deepEqual([first.sessions, first.records, first.intake], [2, { user: 3, assistant: 2, tool: 1 }, { memory: 3, failure: 2 }]);
    const count = () => (db.prepare('SELECT count(*) n FROM records').get() as { n: number }).n;
    const before = count();
    const again = importPlan(db, plan, { afterUse: true });
    assert.deepEqual([again.sessions, again.records, again.intake, again.skipped], [0, { user: 0, assistant: 0, tool: 0 }, { memory: 0, failure: 0 }, 11]);
    assert.equal(count(), before);
    const hamster = db.prepare("SELECT record_id FROM records WHERE content LIKE '%团子的仓鼠%' AND source = 'user'").get() as { record_id: string };
    forgetRecords(db, [hamster.record_id]);
    importPlan(db, plan, { afterUse: true });
    assert.equal(db.prepare("SELECT 1 FROM records WHERE content LIKE '%团子的仓鼠，有事%'").get(), undefined, 'the forgotten line is not imported again');
    const migrated = db.prepare("SELECT end_reason, count(*) n FROM sessions WHERE host_session_id LIKE 'migrate:%' GROUP BY end_reason").all() as { end_reason: string; n: number }[];
    assert.deepEqual(migrated.map((r) => r.end_reason), ['migrated']);
  });

  test('records keep the original time in meta and are redacted again on the way in', () => {
    const out = packDir();
    // An agent that skipped redaction: the importer redacts anyway.
    const conv = join(out, 'conversations.jsonl');
    writeFileSync(conv, readFileSync(conv, 'utf8') + JSON.stringify({ session_id: 's3', ts: '2026-10-09T08:00:00Z', role: 'user', content: '新邮箱 qiao.second@example.net，IP 192.168.7.21' }) + '\n');
    const db = openStore(':memory:');
    importPlan(db, planImport(parseExport(out)));
    const row = db.prepare("SELECT content, ts, meta FROM records WHERE content LIKE '新邮箱%'").get() as { content: string; ts: number; meta: string };
    assert.equal(row.content, '新邮箱 [REDACTED:email]，IP [REDACTED:ip]');
    assert.equal(row.ts, Date.parse('2026-10-09T08:00:00Z') / 1000);
    const meta = JSON.parse(row.meta);
    assert.deepEqual([meta.migrate.ts, meta.migrate.session, meta.migrate_redactions], ['2026-10-09T08:00:00Z', 's3', { email: 1, ip: 1 }]);
    db.close();
  });

  test('strict privacy with a cloud model holds the sensitive migrated record, as for live turns', () => {
    const db = openStore(':memory:');
    importPlan(db, planImport(parseExport(packDir())));
    const cloud = prepareExperienceBatch(db, { config: { privacy_mode: 'strict', model_location: 'cloud' } })!;
    assert.doesNotMatch(cloud.request.user, /血压/);
    assert.match(cloud.request.user, /团子/);
    const local = prepareExperienceBatch(db, { config: { privacy_mode: 'strict', model_location: 'local' } })!;
    assert.match(local.request.user, /血压/);
    assert.doesNotMatch(cloud.request.user + local.request.user, /燕麦拿铁|工具报错/, 'intake carriers never reach the compile request');
    db.close();
  });
});

describe('conflicts-only matching (COVERED_SHARE 0.5 plus the value guard)', () => {
  const item = (gist: string) => ({ item_id: 'it_1', gist, detail: null, condition: null });
  test('covered: the item says the same (paraphrase allowed)', () => {
    assert.equal(matchEntry('用户养了一只叫团子的仓鼠', [item('用户养了一只叫团子的仓鼠')]).match, 'covered');
    assert.equal(matchEntry('M03 the user likes oat milk lattes', [item('The user likes oat milk lattes in the morning')]).match, 'covered');
  });
  test('conflict: same topic, a different value (周三 vs 周四) or under half the keys', () => {
    assert.equal(matchEntry('M01 用户每周三晚上去攀岩', [item('用户每周四晚上去攀岩')]).match, 'conflict');
    assert.equal(matchEntry('the user runs 5 km on Saturdays', [item('the user runs 10 km on Saturdays')]).match, 'conflict');
    assert.equal(matchEntry('用户喜欢喝燕麦拿铁，周末去咖啡馆看书写作', [item('用户喜欢喝燕麦拿铁')]).match, 'conflict');
  });
  test('absent: no item shares two content keys', () => {
    assert.equal(matchEntry('用户的猫叫豆包', [item('用户每周四晚上去攀岩')]).match, 'absent');
    assert.equal(matchEntry('M09 the user is learning Portuguese', []).match, 'absent');
  });
});

describe('end to end through the daemon (stub compile route)', () => {
  test('dry-run estimate = real calls; confirm token; intake never injected before accept; accept, reject, verify', async (t) => {
    const out = packDir();
    const dir = tempDir();
    const store = join(dir, 'memory.db');
    writeFileSync(join(dir, 'valise.json'), JSON.stringify({ compile: { base_url: 'https://compile.example.test/v1', model: 'stub', api_key_env: 'MIGRATE_TEST_KEY', delay_seconds: 0, cues: false } }));
    const calls: string[] = [];
    const compiledIds: string[][] = [];
    const fetchImpl = (async (_u: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init!.body)) as { messages: { content: string }[] };
      const system = body.messages[0]!.content;
      calls.push(system.startsWith('Compile durable personal memory') ? 'compile' : system.startsWith('Below is a numbered list') ? 'cue' : 'other');
      let reply: unknown = { changes: [] };
      if (calls.at(-1) === 'compile') {
        const { records } = JSON.parse(body.messages[1]!.content) as { records: { record_id: string; source: string; text: string }[] };
        compiledIds.push(records.map((r) => r.record_id));
        const changes = [];
        for (const r of records.filter((x) => x.source === 'user')) {
          if (r.text.includes('团子')) changes.push({ op: 'add', id: 'h', kind: 'fact', gist: '用户养了一只叫团子的仓鼠', status: 'confirmed', evidence: [{ record_id: r.record_id, quote: '我养了一只叫团子的仓鼠' }] });
          if (r.text.includes('周四')) changes.push({ op: 'add', id: 'c', kind: 'plan', gist: '用户每周四晚上去攀岩', status: 'confirmed', evidence: [{ record_id: r.record_id, quote: '我改成每周四晚上去攀岩了' }] });
        }
        reply = { changes };
      }
      return new Response(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(reply) } }] }));
    }) as typeof fetch;
    const d = (await startDaemon({ store, env: { MIGRATE_TEST_KEY: 'sk-test' }, fetchImpl, idleExitSeconds: 60 }))!;
    t.after(() => d.close());
    let text = '';
    const io = { out: (s: string) => void (text += s), err: (s: string) => void (text += s), confirm: async () => false, env: { MIGRATE_TEST_KEY: 'sk-test' } };
    const cli = async (...args: string[]) => {
      text = '';
      const code = await runCli(['--db', store, ...args], io);
      return { code, text };
    };

    const dry = await cli('migrate', 'import', out, '--dry-run');
    assert.equal(dry.code, 0, dry.text);
    assert.match(dry.text, /records: user 3, assistant 2, tool 1/);
    assert.match(dry.text, /intake entries: memory 3, failures 2/);
    assert.match(dry.text, /email 1/);
    assert.ok(!dry.text.includes('团子') && !dry.text.includes(EMAIL), 'the dry run prints counts only');
    const estimate = Number(/estimated calls: compile (\d+)/.exec(dry.text)![1]);
    const token = /confirm token: (\w+)/.exec(dry.text)![1]!;
    assert.equal(calls.length, 0, 'no call before the import');
    assert.equal((d.service.db.prepare('SELECT count(*) n FROM records').get() as { n: number }).n, 0, 'the dry run wrote nothing');

    assert.equal((await cli('migrate', 'import', out)).code, 1, 'no token: refused');
    assert.equal((await cli('migrate', 'import', out, '--confirm', 'wrong')).code, 1, 'wrong token: refused');
    const real = await cli('migrate', 'import', out, '--confirm', token);
    assert.equal(real.code, 0, real.text);
    await waitFor(() => !d.driver.busy && calls.length > 0 && (d.service.db.prepare("SELECT count(*) n FROM items").get() as { n: number }).n >= 2);
    await sleep(100);
    assert.equal(calls.filter((c) => c === 'compile').length, estimate, 'the dry-run estimate equals the real compile calls');
    assert.equal(calls.filter((c) => c !== 'compile').length, 0, 'cues off, no use pass for migrated turns');

    const db = d.service.db;
    // Intake: never in a turn's context or memory search before accept.
    const s = d.service.sessionOpen({ agent: 'claude-code', host_session_id: 'after-migrate' });
    const turn = d.service.turnUser({ session_id: s.session_id, text: '我平时喜欢喝什么咖啡？燕麦拿铁？' });
    assert.doesNotMatch(s.context + turn.context, /燕麦拿铁/);
    const search = await callService<{ text?: string }>(store, 'mcp.search', { agent: 'claude-code', query: '燕麦拿铁' }, { spawn: false });
    assert.doesNotMatch(JSON.stringify(search), /燕麦拿铁/);

    const list = await cli('intake', 'list', '--conflicts-only');
    assert.equal(list.code, 0);
    const ids = (needle: string) => /^(in_\w+)/m.exec(list.text.split('\n').filter((l, i, a) => a[i + 1]?.includes(needle) || l.includes(needle)).join('\n'))?.[1];
    assert.doesNotMatch(list.text, /团子/, 'M02 is covered by the compiled item and hidden');
    assert.match(list.text, /conflict \(item \w+\)[^\n]*\n\s+- M01/, 'M01 (周三) conflicts with the compiled 周四 item');
    assert.match(list.text, /absent[^\n]*\n\s+- M03/);
    assert.match(list.text, /failure[^\n]*\n\s+用户改到周四后/);
    const latte = ids('M03')!;
    const failure = ids('用户改到周四后')!;
    const m01 = ids('M01')!;

    assert.equal((await cli('intake', 'accept', failure)).code, 1, 'a failure needs --gist');
    const accepted = await cli('intake', 'accept', latte, '--kind', 'preference');
    assert.equal(accepted.code, 0, accepted.text);
    const itemId = /item (it_\w+)/.exec(accepted.text)![1]!;
    const it = db.prepare('SELECT source_type, status, kind, gist FROM items WHERE item_id = ?').get(itemId) as { source_type: string; status: string; kind: string; gist: string };
    assert.deepEqual([it.source_type, it.status, it.kind], ['user_confirmed', 'confirmed', 'preference']);
    assert.match(it.gist, /燕麦拿铁/);
    const fixed = await cli('intake', 'accept', failure, '--gist', '用户每周四晚上去攀岩，不是周三');
    assert.equal(fixed.code, 0, fixed.text);
    const itemsBefore = (db.prepare('SELECT count(*) n FROM items').get() as { n: number }).n;
    assert.equal((await cli('intake', 'reject', m01)).code, 0);
    assert.equal((db.prepare('SELECT count(*) n FROM items').get() as { n: number }).n, itemsBefore, 'reject writes no item');
    assert.equal((await cli('intake', 'reject', m01)).code, 1, 'already rejected');
    const auditRows = db.prepare("SELECT action, after FROM audit_log WHERE action IN ('intake_accept', 'intake_reject', 'migrate_import')").all() as { action: string; after: string | null }[];
    assert.deepEqual(auditRows.map((r) => r.action).sort(), ['intake_accept', 'intake_accept', 'intake_reject', 'migrate_import']);
    assert.ok(!JSON.stringify(auditRows).match(/燕麦|周四|团子/), 'audit rows hold ids and counts only');
    // Accepted: now recallable.
    const s2 = d.service.sessionOpen({ agent: 'claude-code', host_session_id: 'after-accept' });
    const turn2 = d.service.turnUser({ session_id: s2.session_id, text: '我平时喜欢喝什么咖啡？燕麦拿铁？' });
    assert.match(s2.context + turn2.context, /燕麦拿铁/);

    const verify = await cli('migrate', 'verify');
    assert.equal(verify.code, 0);
    assert.match(verify.text, /records user 3, assistant 2, tool 1/);
    assert.match(verify.text, /compile: 6\/6 migrated records compiled/);
    assert.match(verify.text, /migrate:hermes:memory: accepted 1, proposed 1, rejected 1/);
    assert.match(verify.text, /email 1/);
    assert.match(verify.text, /start Hermes with the new profile; the old profile stays as it was/);
    assert.doesNotMatch(verify.text, /团子|燕麦/);

    // Re-import: idempotent, and no new calls.
    const n = calls.length;
    const dry2 = await cli('migrate', 'import', out, '--dry-run', '--after-use');
    assert.match(dry2.text, /already imported \(skipped\): 11/);
    assert.match(dry2.text, /estimated calls: compile 0/);
    const token2 = /confirm token: (\w+)/.exec(dry2.text)![1]!;
    assert.equal((await cli('migrate', 'import', out, '--confirm', token2, '--after-use')).code, 0);
    await sleep(200);
    // Later calls only compile the live test turns above, never a migrated record again.
    const migratedIds = new Set((db.prepare("SELECT r.record_id FROM records r JOIN sessions s USING (session_id) WHERE s.host_session_id LIKE 'migrate:%'").all() as { record_id: string }[]).map((r) => r.record_id));
    assert.ok(compiledIds.slice(estimate).flat().every((id) => !migratedIds.has(id)), 'a re-import compiles nothing migrated');
    assert.ok(calls.length - n <= 1);
  });

  test('migrate.max_calls lets an import run without a token when the estimate fits', async () => {
    const out = packDir();
    const dir = tempDir();
    const store = join(dir, 'memory.db');
    writeFileSync(join(dir, 'valise.json'), JSON.stringify({ migrate: { max_calls: 0 } }));
    let text = '';
    const io = { out: (s: string) => void (text += s), err: (s: string) => void (text += s), confirm: async () => false, env: {} };
    // No compile route: 0 estimated calls; the cap 0 covers it.
    assert.equal(await runCli(['--db', store, 'migrate', 'import', out], io), 0, text);
    assert.match(text, /Compile is not configured/);
    const db: Db = openStore(store);
    assert.equal((db.prepare("SELECT count(*) n FROM records WHERE source = 'user'").get() as { n: number }).n, 3);
    db.close();
  });

  test('intra-batch duplicate messages succeed in dry-run and import; dry-run on nonexistent path creates no DB file', async () => {
    const dir = tempDir();
    const messages = join(dir, 'dup-messages.jsonl');
    const dup = { session_id: 's1', ts: '2026-10-02T20:00:00+02:00', role: 'user', content: '我每天早上喝黑咖啡' };
    writeFileSync(messages, lines([
      dup,
      dup,
      { session_id: 's1', ts: '2026-10-02T20:00:30+02:00', role: 'assistant', content: '记下了，每天早上黑咖啡。' },
    ]));
    const out = join(dir, 'export');
    packMigration({ agent: 'hermes', messages, out, now: new Date('2026-11-25T10:00:00Z') });
    const missingStore = join(dir, 'new-store', 'memory.db');
    let text = '';
    const io = { out: (s: string) => void (text += s), err: (s: string) => void (text += s), confirm: async () => false, env: {} };
    const dryCode = await runCli(['--db', missingStore, 'migrate', 'import', out, '--dry-run'], io);
    assert.equal(dryCode, 0, text);
    assert.equal(existsSync(missingStore), false, 'dry-run must not create DB file on nonexistent path');
    assert.match(text, /records: user 1, assistant 1, tool 0/);
    assert.match(text, /already imported \(skipped\): 1/);
    const token = /confirm token: (\w+)/.exec(text)![1]!;

    mkdirSync(join(dir, 'new-store'), { recursive: true });
    text = '';
    const impCode = await runCli(['--db', missingStore, 'migrate', 'import', out, '--confirm', token], io);
    assert.equal(impCode, 0, text);
    assert.match(text, /records user 1, assistant 1, tool 0; skipped 1/);
    const db = openStore(missingStore);
    assert.equal((db.prepare("SELECT count(*) n FROM records WHERE source = 'user'").get() as { n: number }).n, 1);
    db.close();
  });
});

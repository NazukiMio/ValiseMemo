import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { buildAuditSnapshot, renderDashboardHtml, startDashboardServer } from '../../src/control/dashboard.ts';
import { runCli } from '../../src/control/cli.ts';
import { audit } from '../../src/store/audit.ts';
import { openStore, setFlag } from '../../src/store/db.ts';
import { logInjection, type InjectedItem } from '../../src/store/injections.ts';
import { createItem } from '../../src/store/items.ts';
import { upsertPerson, personSubject } from '../../src/store/people.ts';
import { appendRecord, openSession } from '../../src/store/records.ts';

const NOW = Math.floor(Date.now() / 1000);

function temp(t: { after(fn: () => void | Promise<void>): void }) {
  const dir = mkdtempSync(join(tmpdir(), 'valise-dash-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { dir, store: join(dir, 'memory.db') };
}

function seedFixtureStore(dir: string, store: string) {
  writeFileSync(
    join(dir, 'valise.json'),
    JSON.stringify({
      preset: 'warm',
      compile: {
        base_url: 'https://api.example.test/v1',
        model: 'gpt-test',
        api_key_env: 'TEST_AUDIT_KEY',
        use_route: { reasoning_effort: 'high' },
      },
      embedding: { preset: 'jina-v5-small', endpoint: 'http://127.0.0.1:18123/v1/embeddings' },
    }),
  );

  const db = openStore(store);
  try {
    const sess = openSession(db, 'claude-code', NOW - 300);
    const rec = appendRecord(db, {
      session_id: sess,
      role: 'user',
      source: 'user',
      content: '我对花生严重过敏，回复请直接给出步骤',
      ts: NOW - 200,
    });

    const boundary = createItem(db, {
      partition: 'user',
      kind: 'boundary',
      gist: '回复请直接给出可执行步骤，不要长篇大论',
      source_type: 'user_stated',
      status: 'confirmed',
      importance: 4,
      visibility: 'open',
      evidence: [rec.record_id],
    });

    const openFact = createItem(db, {
      partition: 'user',
      kind: 'fact',
      gist: '日常主力电脑是 MacBook Pro',
      source_type: 'user_stated',
      status: 'confirmed',
      importance: 2,
      visibility: 'open',
      evidence: [rec.record_id],
    });

    const privHealth = createItem(db, {
      partition: 'user',
      kind: 'fact',
      category: 'health',
      gist: '对花生严重过敏，外出就餐必须避开坚果油',
      source_type: 'user_stated',
      status: 'confirmed',
      importance: 4,
      visibility: 'private',
      evidence: [rec.record_id],
    });

    const sealedSecret = createItem(db, {
      partition: 'user',
      kind: 'fact',
      gist: '绝密门禁密码是 998877',
      source_type: 'user_stated',
      status: 'confirmed',
      importance: 3,
      visibility: 'sealed',
      evidence: [rec.record_id],
    });

    const lockedItem = createItem(
      db,
      {
        partition: 'user',
        kind: 'directive',
        gist: '始终使用中文注释写设计文档',
        source_type: 'user_stated',
        status: 'confirmed',
        importance: 3,
        visibility: 'open',
        locked: true,
        evidence: [rec.record_id],
      },
      'user',
    );
    db.prepare(`INSERT INTO rewrite_queue (item_id, reason, queued_ts) VALUES (?, 'forget_locked', ?)`).run(lockedItem.item_id, NOW - 50);

    const person = upsertPerson(db, {
      name: '林雾',
      relation: '姐姐',
      aliases: ['姐'],
      session_id: sess,
      now: NOW - 150,
    });
    const relItem = createItem(db, {
      partition: 'relation',
      kind: 'fact',
      subject: personSubject(person.person_id),
      gist: '姐姐下周三从上海来出差',
      source_type: 'user_stated',
      status: 'confirmed',
      importance: 3,
      visibility: 'open',
      evidence: [rec.record_id],
    });

    logInjection(db, {
      session_id: sess,
      record_id: rec.record_id,
      token_estimate: 120,
      items: [
        {
          item_id: openFact.item_id,
          score: 0.842,
          trigger: 'user_message',
          gate: 'open:relevance',
          channels: ['semantic', 'lexical'],
          parts: { importance: 0.25, evidence: 0.1, use: 0, recency: 0.2, relevance: 0.842 },
        } as InjectedItem,
      ],
      staging_ids: [],
      rendered:
        '<memory-profile>\nConstraints:\n- 回复请直接给出可执行步骤，不要长篇大论\n\nPrivate care (confirmed, always shown):\n- 对花生严重过敏，外出就餐必须避开坚果油\n</memory-profile>\n' +
        '<memory-private>\n- 对花生严重过敏，外出就餐必须避开坚果油\n</memory-private>',
    });

    audit(db, 'compiler', 'compile_usage', 'compile', undefined, { model: 'gpt-test', usage: { total_tokens: 1200 } });
    audit(db, 'compiler', 'cue_pass', 'compile', undefined, { calls: 2, usage: { total_tokens: 300 } });
    audit(db, 'compiler', 'use_pass', 'compile', undefined, { calls: 1, usage: { total_tokens: 150 } });
    audit(db, 'compiler', 'experience_batch', 'compile', undefined, {
      from_rowid: 0,
      to_rowid: 1,
      location: 'cloud',
      records: 2,
      created: 3,
      superseded: 1,
      rewritten: 0,
      fallbacks: { change_dropped: 2, profile_id_dropped: 1, supersede_to_add: 0 },
    });

    setFlag(db, 'host_mode:claude-code', 'active');
    return { boundary, openFact, privHealth, sealedSecret, lockedItem, person, relItem };
  } finally {
    db.close();
  }
}

test('buildAuditSnapshot aggregates config, tokens, batches, resident slots, people, traces, and hides secrets & sealed items', (t) => {
  const { dir, store } = temp(t);
  const seeded = seedFixtureStore(dir, store);
  const env = { TEST_AUDIT_KEY: 'sk-super-secret-do-not-leak' };

  const db = openStore(store);
  let snapDefault;
  let snapOwner;
  try {
    snapDefault = buildAuditSnapshot(db, store, { env, now: NOW });
    snapOwner = buildAuditSnapshot(db, store, { env, now: NOW, includePrivate: true });
  } finally {
    db.close();
  }

  // Secret value NEVER leaks anywhere
  const serializedDefault = JSON.stringify(snapDefault);
  const serializedOwner = JSON.stringify(snapOwner);
  assert.doesNotMatch(serializedDefault, /sk-super-secret-do-not-leak/);
  assert.doesNotMatch(serializedOwner, /sk-super-secret-do-not-leak/);
  assert.equal(snapDefault.overview.compile.api_key_env, 'TEST_AUDIT_KEY');
  assert.equal(snapDefault.overview.compile.api_key_set, true);
  assert.deepEqual(snapDefault.overview.compile.high_reasoning_passes, ['use']);
  assert.equal(snapDefault.overview.compile.tiers.compile.reasoning_effort, 'medium');
  assert.equal(snapDefault.overview.compile.tiers.cue.reasoning_effort, 'none');
  assert.equal(snapDefault.overview.compile.tiers.use.reasoning_effort, 'high');

  // Token ledger & batches
  assert.deepEqual(snapDefault.tokens, {
    compile: { calls: 1, tokens: 1200 },
    cue: { calls: 2, tokens: 300 },
    use: { calls: 1, tokens: 150 },
    total_calls: 4,
    total_tokens: 1650,
  });
  assert.equal(snapDefault.batches.summary.change_dropped, 2);
  assert.equal(snapDefault.batches.summary.profile_id_dropped, 1);

  // Resident Constraints + Care + People
  assert.equal(snapDefault.resident.has_constraints, true);
  assert.match(snapDefault.resident.profile, /Constraints:/);
  assert.equal(snapDefault.care.enabled, true);
  assert.equal(snapDefault.care.selected, 1);
  assert.equal(snapDefault.people.length, 1);
  assert.equal(snapDefault.people[0]!.display_name, '林雾');
  assert.equal(snapDefault.people[0]!.items[0]!.item_id, seeded.relItem.item_id);
  assert.equal(snapDefault.injections.length, 1);
  assert.equal(snapDefault.injections[0]!.items[0]!.trigger, 'user_message');
  assert.equal(snapDefault.queue.length, 1);
  assert.equal(snapDefault.queue[0]!.reason, 'forget_locked');

  // Privacy masking: default masks private & sealed; includePrivate shows private but STILL masks sealed
  assert.doesNotMatch(serializedDefault, /对花生严重过敏/);
  assert.doesNotMatch(serializedDefault, /绝密门禁密码/);
  assert.match(serializedOwner, /对花生严重过敏/);
  assert.doesNotMatch(serializedOwner, /绝密门禁密码/);
  assert.equal(snapOwner.items.find((i) => i.item_id === seeded.sealedSecret.item_id)?.redacted, true);
});

test('renderDashboardHtml escapes XSS payloads cleanly while preserving Chinese memory content', (t) => {
  const { dir, store } = temp(t);
  seedFixtureStore(dir, store);
  const db = openStore(store);
  try {
    const sess = openSession(db, 'claude-code', NOW - 10);
    const rec = appendRecord(db, { session_id: sess, role: 'user', source: 'user', content: 'xss', ts: NOW - 10 });
    createItem(db, {
      partition: 'user',
      kind: 'fact',
      gist: '</script><img src=x onerror=alert(1)> 中文测试记录',
      source_type: 'user_stated',
      status: 'confirmed',
      importance: 2,
      visibility: 'open',
      evidence: [rec.record_id],
    });
    const snap = buildAuditSnapshot(db, store, { now: NOW });
    const html = renderDashboardHtml(snap);
    assert.ok(html.startsWith('<!doctype html>'));
    assert.doesNotMatch(html, /<\/script><img/i);
    assert.ok(html.includes('\\u003c/script\\u003e\\u003cimg'));
    assert.ok(html.includes('中文测试记录'));
  } finally {
    db.close();
  }
});

test('startDashboardServer enforces loopback, token auth, security headers, and live refresh', async (t) => {
  const { dir, store } = temp(t);
  seedFixtureStore(dir, store);

  const srv = await startDashboardServer(store, { port: 0, env: { TEST_AUDIT_KEY: 'sk-never-send' } });
  t.after(() => srv.close());
  assert.match(srv.url, /^http:\/\/127\.0\.0\.1:\d+\/\?token=/);

  const base = `http://127.0.0.1:${srv.port}`;

  // Reject unauthenticated / wrong token / non-GET
  const noTok = await fetch(`${base}/api/snapshot`);
  assert.equal(noTok.status, 403);
  const wrongTok = await fetch(`${base}/?token=wrong-token`);
  assert.equal(wrongTok.status, 403);
  const postReq = await fetch(`${base}/api/snapshot?token=${srv.token}`, { method: 'POST' });
  assert.equal(postReq.status, 405);

  // Authorized HTML response
  const htmlRes = await fetch(srv.url);
  assert.equal(htmlRes.status, 200);
  assert.match(htmlRes.headers.get('content-type') ?? '', /text\/html/);
  assert.equal(htmlRes.headers.get('cache-control'), 'no-store');
  assert.equal(htmlRes.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(htmlRes.headers.get('x-frame-options'), 'DENY');
  assert.match(htmlRes.headers.get('content-security-policy') ?? '', /default-src 'none'/);
  const htmlBody = await htmlRes.text();
  assert.doesNotMatch(htmlBody, /sk-never-send/);
  assert.doesNotMatch(htmlBody, /绝密门禁密码/);

  // Authorized JSON snapshot + live refresh after DB mutation
  const jsonRes1 = await fetch(`${base}/api/snapshot`, { headers: { 'x-valise-token': srv.token } });
  assert.equal(jsonRes1.status, 200);
  const snap1 = (await jsonRes1.json()) as { overview: { counts: { items_active: number } } };

  const db = openStore(store);
  try {
    const s = openSession(db, 'claude-code', NOW);
    const r = appendRecord(db, { session_id: s, role: 'user', source: 'user', content: '新添一条实时记忆', ts: NOW });
    createItem(db, {
      partition: 'user',
      kind: 'fact',
      gist: '实时刷新测试条目的内容',
      source_type: 'user_stated',
      status: 'confirmed',
      importance: 2,
      evidence: [r.record_id],
    });
  } finally {
    db.close();
  }

  const jsonRes2 = await fetch(`${base}/api/snapshot`, { headers: { 'x-valise-token': srv.token } });
  const snap2 = (await jsonRes2.json()) as { overview: { counts: { items_active: number } }; items: { gist: string }[] };
  assert.equal(snap2.overview.counts.items_active, snap1.overview.counts.items_active + 1);
  assert.ok(snap2.items.some((i) => i.gist === '实时刷新测试条目的内容'));
});

test('valise inspect report CLI outputs JSON/HTML and respects --help command limit', async (t) => {
  const { dir, store } = temp(t);
  seedFixtureStore(dir, store);
  const outHtml = join(dir, 'audit-report.html');

  const jsonBuf = { code: -1, out: '', err: '' };
  jsonBuf.code = await runCli(['--db', store, 'inspect', 'report', '--json'], {
    out: (s) => void (jsonBuf.out += s),
    err: (s) => void (jsonBuf.err += s),
    confirm: async () => false,
    env: { TEST_AUDIT_KEY: 'sk-cli-secret' },
  });
  assert.equal(jsonBuf.code, 0, jsonBuf.err);
  const parsed = JSON.parse(jsonBuf.out) as { schema: string; overview: { preset: { name: string } } };
  assert.equal(parsed.schema, 'valise.audit.v1');
  assert.equal(parsed.overview.preset.name, 'warm');
  assert.doesNotMatch(jsonBuf.out, /sk-cli-secret/);

  const fileBuf = { code: -1, out: '', err: '' };
  fileBuf.code = await runCli(['--db', store, 'inspect', 'report', '--out', outHtml], {
    out: (s) => void (fileBuf.out += s),
    err: (s) => void (fileBuf.err += s),
    confirm: async () => false,
    env: {},
  });
  assert.equal(fileBuf.code, 0, fileBuf.err);
  assert.equal(statSync(outHtml).mode & 0o777, 0o600);
  const saved = readFileSync(outHtml, 'utf8');
  assert.ok(saved.startsWith('<!doctype html>'));
  assert.ok(saved.includes('回复请直接给出可执行步骤'));
  assert.doesNotMatch(saved, /绝密门禁密码/);

  const advBuf = { code: -1, out: '', err: '' };
  advBuf.code = await runCli(['help', 'advanced'], {
    out: (s) => void (advBuf.out += s),
    err: (s) => void (advBuf.err += s),
    confirm: async () => false,
    env: {},
  });
  assert.equal(advBuf.code, 0);
  assert.ok(advBuf.out.includes('inspect report'));
  assert.ok(advBuf.out.includes('inspect web'));
});

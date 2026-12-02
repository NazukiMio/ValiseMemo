import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runCli } from '../../src/control/cli.ts';
import { startConsoleServer } from '../../src/control/console-server.ts';
import { openStore } from '../../src/store/db.ts';
import { createItem } from '../../src/store/items.ts';
import { appendRecord, openSession } from '../../src/store/records.ts';

const NOW = Math.floor(Date.now() / 1000);

function temp(t: { after(fn: () => void | Promise<void>): void }) {
  const dir = mkdtempSync(join(tmpdir(), 'valise-console-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { dir, store: join(dir, 'memory.db') };
}

function seedStore(dir: string, store: string) {
  writeFileSync(
    join(dir, 'valise.json'),
    JSON.stringify({
      preset: 'warm',
      timezone: 'Asia/Shanghai',
      compile: {
        base_url: 'https://api.example.test/v1',
        model: 'gpt-test',
        api_key_env: 'TEST_CONSOLE_KEY',
      },
    }),
  );
  writeFileSync(
    join(dir, 'hook-timing.ndjson'),
    [
      JSON.stringify({ ts: NOW - 30, event: 'SessionStart', ms: 42, ok: true, chars: 120 }),
      JSON.stringify({ ts: NOW - 20, event: 'UserPromptSubmit', ms: 85, ok: true, chars: 240 }),
    ].join('\n') + '\n',
  );

  const db = openStore(store);
  try {
    const sess = openSession(db, 'claude-code', NOW - 300);
    const rec = appendRecord(db, {
      session_id: sess,
      role: 'user',
      source: 'user',
      content: '我对花生严重过敏，下周三去协和医院复诊',
      ts: NOW - 200,
    });
    const echo = appendRecord(db, {
      session_id: sess,
      role: 'assistant',
      source: 'assistant',
      content: '好的，记住你对花生过敏，下周三记得复诊。',
      ts: NOW - 199,
    });
    const mem = createItem(db, {
      partition: 'user',
      kind: 'fact',
      gist: '对花生严重过敏',
      source_type: 'user_stated',
      status: 'confirmed',
      importance: 4,
      visibility: 'private',
      category: 'health',
      evidence: [rec.record_id],
    });
    const cand = createItem(db, {
      partition: 'user',
      kind: 'preference',
      gist: '喜欢乌龙茶不要糖',
      source_type: 'assistant_inferred',
      status: 'candidate',
      importance: 2,
      visibility: 'open',
      evidence: [rec.record_id],
    });
    const xss = createItem(db, {
      partition: 'user',
      kind: 'fact',
      gist: '</script><img src=x onerror=alert(1)> 中文摘要',
      source_type: 'user_stated',
      status: 'confirmed',
      importance: 2,
      visibility: 'open',
      evidence: [rec.record_id],
    });
    const agenda = createItem(db, {
      partition: 'user',
      kind: 'event',
      gist: '去协和医院复诊',
      source_type: 'user_stated',
      status: 'confirmed',
      importance: 3,
      visibility: 'open',
      tier: 'agenda',
      occurs_from_ts: NOW + 86400 * 3,
      occurs_to_ts: NOW + 86400 * 3,
      occurs_precision: 'day',
      evidence: [rec.record_id],
    });
    return { rec, echo, mem, cand, xss, agenda };
  } finally {
    db.close();
  }
}

function rawHttp(port: number, path: string, method: string, headers: Record<string, string>, body?: string): Promise<{ status: number; text: string }> {
  return new Promise((resolveReq, rejectReq) => {
    const req = httpRequest({ hostname: '127.0.0.1', port, path, method, headers }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { text += c; });
      res.on('end', () => resolveReq({ status: res.statusCode ?? 0, text }));
    });
    req.on('error', rejectReq);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

test('console server enforces token, header-only API auth, Host/Origin/Sec-Fetch-Site, CSP, body limits, and XSS escaping', async (t) => {
  const { dir, store } = temp(t);
  seedStore(dir, store);
  const srv = await startConsoleServer(store, {
    port: 0,
    env: { TEST_CONSOLE_KEY: 'sk-super-secret-console-value' },
    skipDaemon: true,
  });
  t.after(() => srv.close());
  const base = `http://127.0.0.1:${srv.port}`;

  // Bare GET / returns zero-data shell (for F5 reload via sessionStorage) with zero store/secrets; bad token returns 403
  const shellRes = await fetch(`${base}/`);
  assert.equal(shellRes.status, 200);
  const shellHtml = await shellRes.text();
  assert.doesNotMatch(shellHtml, /memory\.db/);
  assert.doesNotMatch(shellHtml, /sk-super-secret-console-value/);
  assert.doesNotMatch(shellHtml, /中文摘要/);
  assert.doesNotMatch(shellHtml, /对花生严重过敏/);
  assert.equal((await fetch(`${base}/?token=bad`)).status, 403);
  assert.equal((await fetch(`${base}/api/state`)).status, 403);
  // Query-string token must NOT authorize /api/* routes
  assert.equal((await fetch(`${base}/api/state?token=${srv.token}`)).status, 403);
  assert.equal(
    (await fetch(`${base}/api/config?token=${srv.token}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ preset: 'careful' }),
    })).status,
    403,
  );

  // Foreign Host, Origin, Sec-Fetch-Site
  const badHost = await rawHttp(srv.port, '/api/state', 'GET', { Host: 'evil.example', 'X-Valise-Token': srv.token });
  assert.equal(badHost.status, 403);
  const badOrigin = await rawHttp(
    srv.port,
    '/api/config',
    'PATCH',
    { Host: `127.0.0.1:${srv.port}`, Origin: 'https://evil.example', 'Sec-Fetch-Site': 'same-origin', 'X-Valise-Token': srv.token, 'Content-Type': 'application/json' },
    '{"preset":"careful"}',
  );
  assert.equal(badOrigin.status, 403);
  const badFetchSite = await rawHttp(
    srv.port,
    '/api/config',
    'PATCH',
    { Host: `127.0.0.1:${srv.port}`, 'Sec-Fetch-Site': 'cross-site', 'X-Valise-Token': srv.token, 'Content-Type': 'application/json' },
    '{"preset":"careful"}',
  );
  assert.equal(badFetchSite.status, 403);

  // Non-JSON Content-Type & >128KB payload
  const nonJson = await fetch(`${base}/api/config`, {
    method: 'PATCH',
    headers: { 'x-valise-token': srv.token, 'content-type': 'text/plain' },
    body: '{"preset":"careful"}',
  });
  assert.equal(nonJson.status, 415);
  const big = await fetch(`${base}/api/config`, {
    method: 'PATCH',
    headers: { 'x-valise-token': srv.token, 'content-type': 'application/json' },
    body: JSON.stringify({ timezone: 'A'.repeat(140_000) }),
  });
  assert.equal(big.status, 413);

  // Authorized HTML response checks CSP, XSS escaping, and zero secret leaks
  const htmlRes = await fetch(srv.url);
  assert.equal(htmlRes.status, 200);
  assert.match(htmlRes.headers.get('content-security-policy') ?? '', /default-src 'none'/);
  assert.equal(htmlRes.headers.get('x-frame-options'), 'DENY');
  const html = await htmlRes.text();
  assert.doesNotMatch(html, /sk-super-secret-console-value/);
  assert.doesNotMatch(html, /<\/script><img/i);
  assert.ok(html.includes('\\u003c/script\\u003e\\u003cimg'));
  assert.ok(html.includes('中文摘要'));
  assert.doesNotMatch(html, /对花生严重过敏/); // masked when include_private is off
});

test('console config updates validate API key names, switch presets, toggle embedding/rerank/timeline, and persist 0600', async (t) => {
  const { dir, store } = temp(t);
  seedStore(dir, store);
  const srv = await startConsoleServer(store, {
    port: 0,
    env: { TEST_CONSOLE_KEY: 'sk-super-secret-console-value' },
    skipDaemon: true,
  });
  t.after(() => srv.close());
  const base = `http://127.0.0.1:${srv.port}`;
  const hdrs = { 'x-valise-token': srv.token, 'content-type': 'application/json' };

  // Reject pasting actual API keys (including underscore/uppercase shapes) into compile.api_key_env
  for (const fakeKey of [
    'sk-looks-like-a-key!',
    ['hf', '_AbCdEfGhIjKlMnOpQrStUvWxYz123456'].join(''),
    ['gho', '_AbCdEfGhIjKlMnOpQrStUvWxYz123456'].join(''),
    ['AKIA', 'IOSFODNN7EXAMPLE'].join(''),
    ['sk_live_', 'AbCdEf1234567890'].join(''),
  ]) {
    const badKey = await fetch(`${base}/api/config`, {
      method: 'PATCH',
      headers: hdrs,
      body: JSON.stringify({ compile: { enabled: true, base_url: 'https://api.example.test/v1', model: 'gpt-test', api_key_env: fakeKey } }),
    });
    assert.equal(badKey.status, 400, `expected 400 for ${fakeKey}`);
    const badKeyJson = (await badKey.json()) as { field: string; error: string };
    assert.equal(badKeyJson.field, 'compile.api_key_env');
    assert.match(badKeyJson.error, /variable NAME/i);
  }
  assert.doesNotMatch(readFileSync(join(dir, 'valise.json'), 'utf8'), /sk-looks|AKIAIOSFODNN7|AbCdEfGhIjKl/);

  // Update preset, enable timeline (compile.agenda), embedding, and rerank
  const pyBin = process.execPath; // absolute path for sidecar validation test
  const patchRes = await fetch(`${base}/api/config`, {
    method: 'PATCH',
    headers: hdrs,
    body: JSON.stringify({
      preset: 'careful',
      clear_preset_overrides: true,
      compile: { agenda: true },
      embedding: { enabled: true, preset: 'qwen3-0.6b', mode: 'endpoint', endpoint: 'http://127.0.0.1:18081/v1/embeddings' },
      rerank: { enabled: true, preset: 'bge-reranker-v2-m3', mode: 'sidecar', python: pyBin, device: 'cpu', dtype: 'fp32', top_k: 15 },
    }),
  });
  assert.equal(patchRes.status, 200);
  const patchData = (await patchRes.json()) as { ok: boolean; config: { preset: string; compile: { agenda: boolean }; embedding: { enabled: boolean; preset: string }; rerank: { enabled: boolean; top_k: number } } };
  assert.equal(patchData.ok, true);
  assert.equal(patchData.config.preset, 'careful');
  assert.equal(patchData.config.compile.agenda, true);
  assert.equal(patchData.config.embedding.enabled, true);
  assert.equal(patchData.config.embedding.preset, 'qwen3-0.6b');
  assert.equal(patchData.config.rerank.enabled, true);
  assert.equal(patchData.config.rerank.top_k, 15);
  assert.equal(statSync(join(dir, 'valise.json')).mode & 0o777, 0o600);

  // Model location registration local -> cloud
  const localNoConfirm = await fetch(`${base}/api/config/model-location`, {
    method: 'POST',
    headers: hdrs,
    body: JSON.stringify({ location: 'local', confirmed: false }),
  });
  assert.equal(localNoConfirm.status, 400);
  const localOk = await fetch(`${base}/api/config/model-location`, {
    method: 'POST',
    headers: hdrs,
    body: JSON.stringify({ location: 'local', confirmed: true }),
  });
  assert.equal(localOk.status, 200);
  assert.equal(((await localOk.json()) as { location: string }).location, 'local');

  const cloudOk = await fetch(`${base}/api/config/model-location`, {
    method: 'POST',
    headers: hdrs,
    body: JSON.stringify({ location: 'cloud', confirmed: true }),
  });
  assert.equal(cloudOk.status, 200);
  assert.equal(((await cloudOk.json()) as { location: string }).location, 'cloud');

  // Turn embedding, rerank, and compile off cleanly without leaving redundant reasoning_effort/aux keys
  const offRes = await fetch(`${base}/api/config`, {
    method: 'PATCH',
    headers: hdrs,
    body: JSON.stringify({
      compile: { enabled: false, reasoning_effort: 'medium', aux: { reasoning_effort: 'none' } },
      embedding: { enabled: false },
      rerank: { enabled: false },
    }),
  });
  assert.equal(offRes.status, 200);
  const offJson = (await offRes.json()) as { config: { embedding: { enabled: boolean }; rerank: { enabled: boolean }; compile: { configured: boolean } } };
  assert.equal(offJson.config.embedding.enabled, false);
  assert.equal(offJson.config.rerank.enabled, false);
  assert.equal(offJson.config.compile.configured, false);
  const savedCfg = JSON.parse(readFileSync(join(dir, 'valise.json'), 'utf8')) as { compile?: Record<string, unknown> };
  assert.equal(savedCfg.compile?.reasoning_effort, undefined);
  assert.equal(savedCfg.compile?.aux, undefined);
});

test('console supports Chinese memory & agenda edit, approve, notebook forget/restore, 2-step permanent delete, and schedule.md writes', async (t) => {
  const { dir, store } = temp(t);
  const seeded = seedStore(dir, store);
  const srv = await startConsoleServer(store, { port: 0, includePrivate: true, skipDaemon: true });
  t.after(() => srv.close());
  const base = `http://127.0.0.1:${srv.port}`;
  const hdrs = { 'x-valise-token': srv.token, 'content-type': 'application/json' };

  // State includes private items when requested and hook timing stats
  const stRes = await fetch(`${base}/api/state?include_private=1`, { headers: { 'x-valise-token': srv.token } });
  assert.equal(stRes.status, 200);
  const st = (await stRes.json()) as {
    hosts: { claude_code: { timing: { total: number; ok_count: number; p95_ms: number } } };
    snapshot: { items: { item_id: string; gist: string }[] };
  };
  assert.equal(st.hosts.claude_code.timing.total, 2);
  assert.equal(st.hosts.claude_code.timing.ok_count, 2);
  assert.equal(st.hosts.claude_code.timing.p95_ms, 85);
  assert.ok(st.snapshot.items.some((i) => i.gist === '对花生严重过敏'));

  // Reject out-of-range importance (schema is 1..4) with 400
  const badImp = await fetch(`${base}/api/memories/${seeded.mem.item_id}`, {
    method: 'PATCH',
    headers: hdrs,
    body: JSON.stringify({ importance: 5 }),
  });
  assert.equal(badImp.status, 400);

  // Edit memory item + agenda dates
  const editMem = await fetch(`${base}/api/memories/${seeded.mem.item_id}`, {
    method: 'PATCH',
    headers: hdrs,
    body: JSON.stringify({ gist: '对花生和腰果严重过敏', importance: 4, locked: true }),
  });
  assert.equal(editMem.status, 200, await editMem.clone().text());
  // Agenda dates cannot be cleared to NULL
  const badAgendaClear = await fetch(`${base}/api/memories/${seeded.agenda.item_id}`, {
    method: 'PATCH',
    headers: hdrs,
    body: JSON.stringify({ occurs_from_date: null }),
  });
  assert.equal(badAgendaClear.status, 400);

  const editAg = await fetch(`${base}/api/memories/${seeded.agenda.item_id}`, {
    method: 'PATCH',
    headers: hdrs,
    body: JSON.stringify({ gist: '去协和医院复诊（带病历）', occurs_from_date: '2026-12-10', occurs_to_date: '2026-12-10', occurs_precision: 'day' }),
  });
  assert.equal(editAg.status, 200, await editAg.clone().text());

  // Approve candidate
  const appRes = await fetch(`${base}/api/memories/${seeded.cand.item_id}/approve`, {
    method: 'POST',
    headers: hdrs,
    body: JSON.stringify({}),
  });
  assert.equal(appRes.status, 200);

  // Forget to notebook -> verify -> restore
  const fgtRes = await fetch(`${base}/api/memories/${seeded.cand.item_id}/forget`, { method: 'POST', headers: hdrs, body: '{}' });
  assert.equal(fgtRes.status, 200);
  const stAfterForget = await (await fetch(`${base}/api/state`, { headers: { 'x-valise-token': srv.token } })).json() as { notebook: { item_id: string }[] };
  assert.ok(stAfterForget.notebook.some((n) => n.item_id === seeded.cand.item_id));

  const rstRes = await fetch(`${base}/api/notebook/${seeded.cand.item_id}/restore`, { method: 'POST', headers: hdrs, body: '{}' });
  assert.equal(rstRes.status, 200);

  // 2-step permanent delete: reject missing token, issue preview, confirm once, reject replay
  const noTokDel = await fetch(`${base}/api/memories/${seeded.cand.item_id}/delete-confirm`, {
    method: 'POST',
    headers: hdrs,
    body: JSON.stringify({ confirm_token: 'invalid' }),
  });
  assert.equal(noTokDel.status, 400);

  const prevRes = await fetch(`${base}/api/memories/${seeded.cand.item_id}/delete-preview`, { method: 'POST', headers: hdrs, body: '{}' });
  assert.equal(prevRes.status, 200);
  const prev = (await prevRes.json()) as { confirm_token: string; preview: { deleted: { item_id: string }[] } };
  assert.ok(prev.preview.deleted.some((d) => d.item_id === seeded.cand.item_id));

  // Wrong item target with same token must fail
  const mismatch = await fetch(`${base}/api/memories/${seeded.mem.item_id}/delete-confirm`, {
    method: 'POST',
    headers: hdrs,
    body: JSON.stringify({ confirm_token: prev.confirm_token }),
  });
  assert.equal(mismatch.status, 400);

  const confRes = await fetch(`${base}/api/memories/${seeded.cand.item_id}/delete-confirm`, {
    method: 'POST',
    headers: hdrs,
    body: JSON.stringify({ confirm_token: prev.confirm_token }),
  });
  assert.equal(confRes.status, 200);

  // Replay with same token fails (either 400 token invalid or 400 consumed)
  const replay = await fetch(`${base}/api/memories/${seeded.cand.item_id}/delete-confirm`, {
    method: 'POST',
    headers: hdrs,
    body: JSON.stringify({ confirm_token: prev.confirm_token }),
  });
  assert.equal(replay.status, 400);

  // Add, update, and delete schedule.md entries
  const addEv = await fetch(`${base}/api/schedule`, {
    method: 'POST',
    headers: hdrs,
    body: JSON.stringify({ type: 'dated_event', title: '牙医复诊', date: '2026-12-20', time: '14:30' }),
  });
  assert.equal(addEv.status, 200);
  const addRec = await fetch(`${base}/api/schedule`, {
    method: 'POST',
    headers: hdrs,
    body: JSON.stringify({ type: 'recurring', title: '陶艺课', day: 'Thu', time: '19:00' }),
  });
  assert.equal(addRec.status, 200);
  const stSched = await (await fetch(`${base}/api/state`, { headers: { 'x-valise-token': srv.token } })).json() as {
    schedule: { events: { id: string; title: string; time: string }[]; recurring: { id: string; title: string; time: string }[] };
  };
  const evRow = stSched.schedule.events.find((e) => e.title === '牙医复诊');
  const recRow = stSched.schedule.recurring.find((r) => r.title === '陶艺课');
  assert.ok(evRow && recRow);

  const updEv = await fetch(`${base}/api/schedule`, {
    method: 'PATCH',
    headers: hdrs,
    body: JSON.stringify({ type: 'dated_event', id: evRow.id, title: '牙医复诊改期', date: '2026-12-21', time: '15:00' }),
  });
  assert.equal(updEv.status, 200);
  const updRec = await fetch(`${base}/api/schedule`, {
    method: 'PATCH',
    headers: hdrs,
    body: JSON.stringify({ type: 'recurring', id: recRow.id, original_from: '', title: '陶艺课', day: 'Fri', time: '19:30' }),
  });
  assert.equal(updRec.status, 200);

  const delEv = await fetch(`${base}/api/schedule`, {
    method: 'DELETE',
    headers: hdrs,
    body: JSON.stringify({ type: 'dated_event', id: evRow.id }),
  });
  assert.equal(delEv.status, 200);
  const delRec = await fetch(`${base}/api/schedule`, {
    method: 'DELETE',
    headers: hdrs,
    body: JSON.stringify({ type: 'recurring', id: recRow.id, from: '' }),
  });
  assert.equal(delRec.status, 200);
  const stAfterDel = await (await fetch(`${base}/api/state`, { headers: { 'x-valise-token': srv.token } })).json() as {
    schedule: { events: unknown[]; recurring: unknown[] };
  };
  assert.equal(stAfterDel.schedule.events.length, 0);
  assert.equal(stAfterDel.schedule.recurring.length, 0);
});

test('console server-side search & agenda listing remain complete past 250 memories without private search oracle leak', async (t) => {
  const { dir, store } = temp(t);
  const seeded = seedStore(dir, store);
  const db = openStore(store);
  try {
    for (let i = 0; i < 260; i++) {
      createItem(db, {
        partition: 'user',
        kind: 'fact',
        gist: `普通填充记忆条目 ${i}`,
        source_type: 'user_stated',
        status: 'confirmed',
        importance: 1,
        visibility: 'open',
        evidence: [seeded.rec.record_id],
      });
    }
  } finally {
    db.close();
  }
  const srv = await startConsoleServer(store, { port: 0, includePrivate: false, skipDaemon: true });
  t.after(() => srv.close());
  const base = `http://127.0.0.1:${srv.port}`;

  const st = await (await fetch(`${base}/api/state`, { headers: { 'x-valise-token': srv.token } })).json() as {
    agenda_items: { total: number; items: { item_id: string }[] };
    memory_items: { total: number; has_more: boolean };
  };
  assert.equal(st.agenda_items.total, 1);
  assert.equal(st.agenda_items.items[0]!.item_id, seeded.agenda.item_id);
  assert.ok(st.memory_items.total > 250);
  assert.equal(st.memory_items.has_more, true);

  // When include_private=0, searching for a private keyword must NOT leak existence of private items
  const privHidden = await (await fetch(`${base}/api/memories?tier=memory&q=${encodeURIComponent('花生')}&include_private=0`, {
    headers: { 'x-valise-token': srv.token },
  })).json() as { total: number };
  assert.equal(privHidden.total, 0);

  // When include_private=1, server-side search finds the old private item past 250 items
  const privShown = await (await fetch(`${base}/api/memories?tier=memory&q=${encodeURIComponent('花生')}&include_private=1`, {
    headers: { 'x-valise-token': srv.token },
  })).json() as { total: number; items: { item_id: string }[] };
  assert.equal(privShown.total, 1);
  assert.equal(privShown.items[0]!.item_id, seeded.mem.item_id);
});

test('console initializes, inspects, updates, and binds isolated Hermes profiles and rejects arbitrary directories', async (t) => {
  const { dir, store } = temp(t);
  seedStore(dir, store);
  const srv = await startConsoleServer(store, { port: 0, skipDaemon: true });
  t.after(() => srv.close());
  const base = `http://127.0.0.1:${srv.port}`;
  const hdrs = { 'x-valise-token': srv.token, 'content-type': 'application/json' };

  const hermesDir = join(dir, 'hermes-trial');
  const initRes = await fetch(`${base}/api/hosts/hermes/init`, {
    method: 'POST',
    headers: hdrs,
    body: JSON.stringify({ profile_dir: hermesDir }),
  });
  assert.equal(initRes.status, 200);

  // Arbitrary directory without valisememo config/plugin is rejected
  const arbitraryDir = join(dir, 'not-hermes');
  mkdirSync(arbitraryDir);
  const badUpd = await fetch(`${base}/api/hosts/hermes/update`, {
    method: 'POST',
    headers: hdrs,
    body: JSON.stringify({ profile_dir: arbitraryDir, mode: 'active' }),
  });
  assert.equal(badUpd.status, 400);

  // Reject multiline YAML injection on cli field
  const badCli = await fetch(`${base}/api/hosts/hermes/update`, {
    method: 'POST',
    headers: hdrs,
    body: JSON.stringify({ profile_dir: hermesDir, cli: 'true\n  store: /tmp/evil-hijack.db' }),
  });
  assert.equal(badCli.status, 400);
  assert.doesNotMatch(readFileSync(join(hermesDir, 'config.yaml'), 'utf8'), /evil-hijack/);

  const updRes = await fetch(`${base}/api/hosts/hermes/update`, {
    method: 'POST',
    headers: hdrs,
    body: JSON.stringify({
      profile_dir: hermesDir,
      mode: 'active',
      cli: true,
      telegram_chat_id: '123456',
      telegram_user_id: '789012',
      rebind: true,
    }),
  });
  assert.equal(updRes.status, 200);
  const updData = (await updRes.json()) as { block: { mode: string; chat_id: string; user_id: string }; entries: string[] };
  assert.equal(updData.block.mode, 'active');
  assert.equal(updData.block.chat_id, '123456');
  assert.equal(updData.block.user_id, '789012');
  assert.deepEqual(updData.entries, ['cli', 'telegram:123456:789012']);

  const inspRes = await fetch(`${base}/api/hosts/hermes/inspect`, {
    method: 'POST',
    headers: hdrs,
    body: JSON.stringify({ profile_dir: hermesDir }),
  });
  assert.equal(inspRes.status, 200);
  const insp = (await inspRes.json()) as { block: { mode: string } };
  assert.equal(insp.block.mode, 'active');
});

test('valise --help keeps at most 8 everyday commands and mentions ui', async () => {
  let out = '';
  let err = '';
  const code = await runCli(['--help'], {
    out: (s) => void (out += s),
    err: (s) => void (err += s),
    confirm: async () => false,
    env: {},
  });
  assert.equal(code, 0, err);
  const everyday = out.split('Everyday:')[1]!.split('More commands')[0]!.split('\n').filter((l) => /^  \S/.test(l));
  assert.ok(everyday.length <= 8);
  assert.match(out, /\bui\b/);
});

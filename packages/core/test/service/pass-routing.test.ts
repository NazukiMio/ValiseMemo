// P0-1: default two-tier routing (compile=medium, cue/use=none), fine-grained per-pass overrides, high-reasoning warnings, and token ledger.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runCli } from '../../src/control/cli.ts';
import { formatDoctor, runDoctor } from '../../src/control/doctor.ts';
import { BatchDriver, highReasoningPasses, resolvePassRoutes } from '../../src/service/batch-compile.ts';
import { loadServiceConfig } from '../../src/service/config.ts';
import { appendRecord, openSession } from '../../src/store/records.ts';
import { freshStore } from '../helpers.ts';

const ENV = {
  MAIN_KEY: 'sk-main-test-key',
  AUX_KEY: 'sk-aux-test-key',
};

const BASE = {
  base_url: 'https://compile.example.test/v1',
  model: 'main-model',
  api_key_env: 'MAIN_KEY',
  delay_seconds: 0,
};

test('P0-1 resolvePassRoutes defaults to two-tier (compile=medium, cue/use=none) without leaking high effort', () => {
  const def = resolvePassRoutes(BASE, ENV);
  assert.equal(def.compile?.model, 'main-model');
  assert.equal(def.compile?.reasoning_effort, undefined); // batchRequestBody defaults to 'medium'
  assert.equal(def.cue?.model, 'main-model');
  assert.equal(def.cue?.reasoning_effort, null); // 'none' omits reasoning_effort
  assert.equal(def.use?.model, 'main-model');
  assert.equal(def.use?.reasoning_effort, null);
  assert.deepEqual(highReasoningPasses(BASE), []);

  // Explicitly setting compile.reasoning_effort='high' never leaks into cue or use.
  const hi = resolvePassRoutes({ ...BASE, reasoning_effort: 'high' }, ENV);
  assert.equal(hi.compile?.reasoning_effort, 'high');
  assert.equal(hi.cue?.reasoning_effort, null);
  assert.equal(hi.use?.reasoning_effort, null);
  assert.deepEqual(highReasoningPasses({ ...BASE, reasoning_effort: 'high' }), ['compile']);
});

test('P0-1 fine-grained aux, cue_route, use_route overrides and cross-endpoint key isolation', () => {
  const cfg = {
    ...BASE,
    aux: { model: 'aux-fast', base_url: 'https://aux.example.test/v1', api_key_env: 'AUX_KEY', reasoning_effort: 'low' as const },
    use_route: { model: 'use-nano', reasoning_effort: 'none' as const },
    cue_reasoning_effort: 'none' as const,
  };
  const routes = resolvePassRoutes(cfg, ENV);
  assert.equal(routes.compile?.model, 'main-model');
  assert.equal(routes.cue?.model, 'aux-fast');
  assert.equal(routes.cue?.base_url, 'https://aux.example.test/v1');
  assert.equal(routes.cue?.key, 'sk-aux-test-key');
  assert.equal(routes.cue?.reasoning_effort, null); // cue_reasoning_effort wins over aux
  assert.equal(routes.use?.model, 'use-nano');
  assert.equal(routes.use?.base_url, 'https://aux.example.test/v1');
  assert.equal(routes.use?.reasoning_effort, null);

  // Cross-endpoint override without api_key_env never inherits MAIN_KEY.
  const keylessLoop = resolvePassRoutes({
    ...BASE,
    aux: { base_url: 'http://127.0.0.1:11434/v1', model: 'qwen2.5:3b' },
  }, ENV);
  assert.equal(keylessLoop.cue?.key, '');
  assert.equal(keylessLoop.cue?.base_url, 'http://127.0.0.1:11434/v1');

  const dir = mkdtempSync(join(tmpdir(), 'valise-pass-cfg-'));
  try {
    const store = join(dir, 'memory.db');
    writeFileSync(join(dir, 'valise.json'), JSON.stringify({ compile: cfg }));
    const loaded = loadServiceConfig(store);
    assert.equal(loaded.compile?.aux?.model, 'aux-fast');
    writeFileSync(join(dir, 'valise.json'), JSON.stringify({ compile: { ...BASE, aux: { bogus: 1 } } }));
    assert.throws(() => loadServiceConfig(store), /compile\.aux\.bogus: unknown key/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P0-1 BatchDriver sends two-tier requests by default, supports split aux routes, and records token ledger', async () => {
  const { db, dir, path } = freshStore();
  const now = Math.floor(Date.now() / 1000) - 600;
  const s = openSession(db, 'p01', now);
  const r1 = appendRecord(db, { session_id: s, role: 'user', source: 'user', content: '我喜欢每天早上喝无糖黑咖啡。', ts: now });
  appendRecord(db, { session_id: s, role: 'assistant', source: 'assistant', content: '好的，记住你早上喝无糖黑咖啡。', ts: now + 1 });

  const calls: { url: string; model: string; effort: unknown }[] = [];
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as { model: string; reasoning_effort?: string; messages: { content: string }[] };
    calls.push({ url: String(url), model: body.model, effort: body.reasoning_effort ?? null });
    const sys = body.messages[0]!.content;
    if (sys.includes('Compile durable personal memory')) {
      return new Response(JSON.stringify({
        choices: [{
          finish_reason: 'stop',
          message: {
            content: JSON.stringify({
              changes: [{
                op: 'add', id: 'c1', kind: 'preference', gist: '每天早上喝无糖黑咖啡', status: 'confirmed',
                evidence: [{ record_id: r1.record_id, quote: '每天早上喝无糖黑咖啡' }],
              }],
            }),
          },
        }],
        usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 },
      }), { status: 200 });
    }
    if (sys.includes('"applies when" cues')) {
      return new Response(JSON.stringify({
        choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ items: [{ n: 1, cues: ['早晨点什么咖啡好'] }] }) } }],
        usage: { prompt_tokens: 40, completion_tokens: 20, total_tokens: 60 },
      }), { status: 200 });
    }
    return new Response(JSON.stringify({
      choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ turns: [] }) } }],
      usage: { prompt_tokens: 30, completion_tokens: 10, total_tokens: 40 },
    }), { status: 200 });
  }) as typeof fetch;

  const compileCfg = {
    ...BASE,
    aux: { base_url: 'https://aux.example.test/v1', model: 'aux-fast', api_key_env: 'AUX_KEY' },
  };
  const routes = resolvePassRoutes(compileCfg, ENV);
  const driver = new BatchDriver(db, {
    route: routes.compile,
    cueRoute: routes.cue,
    useRoute: routes.use,
    retrieveConfig: {},
    minTurns: 1,
    cues: true,
    use: true,
    fetchImpl,
  });
  await driver.runNow();

  assert.equal(calls.length, 2); // compile + cue (no use turns in raw session without v2_turns, which is fine)
  assert.deepEqual(calls[0], { url: 'https://compile.example.test/v1/chat/completions', model: 'main-model', effort: 'medium' });
  assert.deepEqual(calls[1], { url: 'https://aux.example.test/v1/chat/completions', model: 'aux-fast', effort: null });

  writeFileSync(join(dir, 'valise.json'), JSON.stringify({ compile: { ...compileCfg, reasoning_effort: 'high' } }));
  db.close();

  // status prints tiers, token ledger, and high-reasoning warning; doctor warns on high reasoning.
  let out = '';
  const code = await runCli(['--db', path, 'status'], { out: (t) => { out += t; }, err: () => {}, env: ENV });
  assert.equal(code, 0);
  assert.match(out, /tiers:\s+compile main-model\(high\)\s+cue aux-fast\(none\)\s+use aux-fast\(none\)/);
  assert.match(out, /WARNING:\s+reasoning_effort=high on compile significantly increases latency and token usage/);
  assert.match(out, /tokens:\s+compile 1c\/150t\s+cue 1c\/60t/);

  const doc = formatDoctor(await runDoctor({ store: path, env: ENV, skipDaemon: true }));
  assert.match(doc, /WARN\s+reasoning effort.*significantly increases latency and token usage/);
});

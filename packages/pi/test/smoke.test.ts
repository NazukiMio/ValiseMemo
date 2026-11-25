// Pi smoke on the daemon (RETIRE-1, 0 model calls): a fake Pi ExtensionAPI drives the real index.ts handlers against
// a real valised (in-process, on its socket) whose compile route is a scripted fetch. Session 1 states a fact and
// shuts down; the daemon compiles it in the background; session 2 gets it back. Nothing touches a Pi install.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { startDaemon } from '@valisememo/core/daemon';

// Pi supplies @earendil-works/pi-tui at run time; the test resolves it to a stand-in.
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === '@earendil-works/pi-tui') return { url: pathToFileURL(join(import.meta.dirname, 'stub-pi-tui.mjs')).href, shortCircuit: true };
    return next(specifier, context);
  },
});
const { default: valisememo, AGENT } = await import('../index.ts');

type Handler = (event: any, ctx?: any) => Promise<any>;

function fakePi() {
  const handlers = new Map<string, Handler>();
  const entries: { type: string; data: any }[] = [];
  const commands = new Map<string, { handler: (args: string, ctx: any) => Promise<unknown> }>();
  const api = {
    on: (name: string, fn: Handler) => void handlers.set(name, fn),
    registerEntryRenderer: () => {},
    registerCommand: (name: string, c: { handler: (args: string, ctx: any) => Promise<unknown> }) => void commands.set(name, c),
    appendEntry: (type: string, data: any) => void entries.push({ type, data }),
  };
  const emit = (name: string, event: any, ctx?: any) => handlers.get(name)!(event, ctx);
  return { api, emit, entries, commands };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitFor(cond: () => boolean, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await sleep(25);
  }
}

test('Pi on the daemon: a fact from session 1 comes back in session 2; /memory shows the injection', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'valise-pi-'));
  const store = join(dir, 'memory.db');
  writeFileSync(join(dir, 'valise.json'), JSON.stringify({
    compile: { base_url: 'https://compile.example.test/v1', model: 'stub', api_key_env: 'PI_SMOKE_KEY', delay_seconds: 0 },
  }));
  let compileCalls = 0;
  const fetchImpl = (async (_u: unknown, init?: RequestInit) => {
    compileCalls++;
    const data = JSON.parse(JSON.parse(String(init!.body)).messages[1].content) as { records: { record_id: string; source: string; text: string }[] };
    const u = data.records.find((r) => r.source === 'user' && r.text.includes('团子'));
    const changes = u ? [{ op: 'add', id: 'c1', kind: 'fact', gist: '用户养了一只叫团子的仓鼠', status: 'confirmed', evidence: [{ record_id: u.record_id, quote: '我养了一只叫团子的仓鼠' }] }] : [];
    return new Response(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ changes }) } }] }));
  }) as typeof fetch;
  const d = (await startDaemon({ store, env: { PI_SMOKE_KEY: 'sk-stub' }, fetchImpl, idleExitSeconds: 60 }))!;
  t.after(async () => {
    await d.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const items = () => (d.service.db.prepare('SELECT count(*) n FROM items').get() as { n: number }).n;
  const warnings: string[] = [];
  const pi = fakePi();
  valisememo(pi.api as never, { env: { VALISE_STORE: store }, warn: (m) => void warnings.push(m) });
  const ctx = (id: string) => ({ sessionManager: { getSessionId: () => id }, ui: { notify: (m: string) => warnings.push(m) } });

  // Session 1: the user states a fact; Pi shuts down.
  await pi.emit('session_start', {}, ctx('pi-1'));
  const first = { messageType: 'user', prompt: '我养了一只叫团子的仓鼠，它很爱吃葵花籽。', systemPromptOptions: { sections: {} as Record<string, string> } };
  await pi.emit('before_agent_start', first, ctx('pi-1'));
  await pi.emit('agent_end', { messages: [{ role: 'assistant', content: [{ type: 'text', text: '团子听起来很可爱。' }] }] }, ctx('pi-1'));
  await pi.emit('session_shutdown', {}, ctx('pi-1'));
  const recorded = d.service.db.prepare(`SELECT r.role, v.agent FROM records r JOIN v2_sessions v USING (session_id) ORDER BY r.rowid`).all() as { role: string; agent: string }[];
  assert.deepEqual(recorded.map((r) => [r.role, r.agent]), [['user', AGENT], ['assistant', AGENT]]);
  await waitFor(() => items() === 1);

  // Session 2: the fact is in the profile section and recalled on a matching turn.
  await pi.emit('session_start', {}, ctx('pi-2'));
  const second = { messageType: 'user', prompt: '我的仓鼠叫什么名字来着？', systemPromptOptions: { sections: {} as Record<string, string> } };
  await pi.emit('before_agent_start', second, ctx('pi-2'));
  assert.match(second.systemPromptOptions.sections.valisememo ?? '', /团子/);
  assert.match(second.systemPromptOptions.sections.valisememo ?? '', /<memory-guide>/);
  const sent = await pi.emit('context', { messages: [{ role: 'user', content: second.prompt }] });
  const block = sent?.messages.at(-1);
  if (block) assert.equal(block.customType, 'valisememo-memory');

  // /memory last: the viewer reads the daemon's injection log for this host session.
  await pi.commands.get('memory')!.handler('last', ctx('pi-2'));
  assert.equal(pi.entries.length, 1);
  assert.equal(pi.entries[0]!.data.trigger, second.prompt);
  await pi.emit('session_shutdown', {}, ctx('pi-2'));
  assert.deepEqual(warnings, []);
  assert.ok(compileCalls >= 1);
});

test('a missing daemon costs the turn its memory, never the turn', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'valise-pi-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const warnings: string[] = [];
  const pi = fakePi();
  // A store path whose directory cannot hold a socket: connect and spawn both fail fast.
  valisememo(pi.api as never, { env: { VALISE_STORE: join(dir, 'missing', 'x'.repeat(120), 'memory.db') }, warn: (m) => void warnings.push(m) });
  const ctx = { sessionManager: { getSessionId: () => 'pi-x' } };
  await pi.emit('session_start', {}, ctx);
  const ev = { messageType: 'user', prompt: '你好', systemPromptOptions: { sections: {} as Record<string, string> } };
  await pi.emit('before_agent_start', ev, ctx);
  assert.deepEqual(ev.systemPromptOptions.sections, {});
  assert.equal(await pi.emit('context', { messages: [] }), undefined);
  await pi.emit('agent_end', { messages: [] }, ctx);
  await pi.emit('session_shutdown', {}, ctx);
  assert.ok(warnings.length >= 1 && warnings.every((w) => /failed: /.test(w)));
});

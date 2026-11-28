// `valise doctor` (BETA-1): can this machine run ValiseMemo, and is this store or Hermes profile set up the way it says?
// `valise status` reports one store's state and always exits 0; `doctor` runs before there is a store or a daemon and
// exits 1 when a check fails. Each check prints pass, warn, fail or skip with a one-line fix hint. It never prints a
// secret: a key variable is named, never read out. The daemon check starts and stops a throwaway daemon on a temp
// store; it never touches the user's store or daemon.

import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readlinkSync, rmSync, lstatSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { effectiveCues, compileConfigured, loadServiceConfig, serviceConfigPath, effectiveUse, type ServiceConfig } from '../service/config.ts';
import { compileRoute, highReasoningPasses, localRegistrationAt, passConfigFor, routeProblem } from '../service/batch-compile.ts';
import { resolveEmbedding, embedLoopback, loopbackEndpoint } from '../retrieve/embedding.ts';
import { callService, connectService } from '../service/client.ts';
import { socketPathFor } from '../service/paths.ts';

export type CheckStatus = 'pass' | 'warn' | 'fail' | 'skip';
export interface Check { name: string; status: CheckStatus; detail: string; fix?: string }

export interface DoctorOptions {
  /** A store path (its valise.json sits next to it). */
  store?: string;
  /** A Hermes profile directory: its `valisememo/` holds the store unless config.yaml names another. */
  profileDir?: string;
  env: Record<string, string | undefined>;
  /** Overrides for tests. */
  nodeVersion?: string;
  skipDaemon?: boolean;
}

const MIN_NODE = 24;

const run = (cmd: string, args: string[], timeout: number): Promise<{ ok: boolean; out: string }> => new Promise((res) => {
  execFile(cmd, args, { timeout, env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '' } }, (err, stdout, stderr) => res({ ok: !err, out: `${stdout}${stderr}`.trim().split('\n').pop() ?? '' }));
});

export function checkNode(version = process.versions.node): Check {
  const major = Number(version.split('.')[0]);
  return major >= MIN_NODE
    ? { name: 'node', status: 'pass', detail: `Node ${version}` }
    : { name: 'node', status: 'fail', detail: `Node ${version}; ValiseMemo needs ${MIN_NODE} or later`, fix: `install Node ${MIN_NODE}+ (for example with nvm: nvm install ${MIN_NODE})` };
}

export async function checkSqlite(): Promise<Check> {
  try {
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(':memory:');
    db.exec('CREATE TABLE t (x)');
    db.close();
    return { name: 'node:sqlite', status: 'pass', detail: 'built-in SQLite works' };
  } catch (e) {
    return { name: 'node:sqlite', status: 'fail', detail: `node:sqlite is not usable (${(e as Error).name})`, fix: `use Node ${MIN_NODE} or later; run valise with --experimental-sqlite if your Node needs it` };
  }
}

/** The store path implied by a Hermes profile: config.yaml `valisememo.store`, else <profile>/valisememo/memory.db. */
export function profileStore(profileDir: string): { store: string; yaml: string | null } {
  const dir = resolve(profileDir);
  const yamlPath = join(dir, 'config.yaml');
  const yaml = existsSync(yamlPath) ? readFileSync(yamlPath, 'utf8') : null;
  const named = yaml ? hermesBlock(yaml).store : undefined;
  return { store: named ?? join(dir, 'valisememo', 'memory.db'), yaml };
}

/** The few `valisememo:` keys doctor needs, read without a YAML library: top-level keys of that block only. */
export function hermesBlock(yaml: string): { mode?: string; cli?: string; chat_id?: string; user_id?: string; store?: string } {
  const out: Record<string, string> = {};
  const lines = yaml.split('\n');
  const at = lines.findIndex((l) => /^valisememo:\s*$/.test(l));
  if (at < 0) return out;
  let section = '';
  for (const raw of lines.slice(at + 1)) {
    if (/^\S/.test(raw)) break;
    const line = raw.replace(/\s+#.*$/, '');
    if (!line.trim() || line.trim().startsWith('#')) continue;
    const m = /^(\s*)([a-z_]+):\s*(.*)$/.exec(line);
    if (!m) continue;
    const indent = m[1]!.length;
    const key = m[2]!; const val = (m[3] ?? '').trim().replace(/^["']|["']$/g, '');
    if (indent <= 2) { section = val === '' ? key : ''; if (val !== '') out[key] = val; } else if (section === 'telegram') out[key] = val;
  }
  return out;
}

function configChecks(store: string, env: DoctorOptions['env']): { checks: Check[]; cfg: ServiceConfig | null } {
  const checks: Check[] = [];
  let cfg: ServiceConfig;
  try {
    cfg = loadServiceConfig(store);
  } catch (e) {
    checks.push({ name: 'config', status: 'fail', detail: `${serviceConfigPath(store)}: ${(e as Error).message.replace(serviceConfigPath(store), 'valise.json')}`, fix: 'fix the setting named in the message, then run doctor again' });
    return { checks, cfg: null };
  }
  checks.push({ name: 'config', status: 'pass', detail: existsSync(serviceConfigPath(store)) ? `valise.json is valid (${serviceConfigPath(store)})` : `no valise.json yet (defaults apply): ${serviceConfigPath(store)}` });
  if (!compileConfigured(cfg)) {
    checks.push({ name: 'compile route', status: 'warn', detail: 'compile is not configured: new facts are kept as raw text only', fix: 'run `valise setup` (an endpoint and a model; a key variable only if the endpoint needs one)' });
  } else {
    const problem = routeProblem(cfg.compile, env);
    const route = compileRoute(cfg.compile, env, localRegistrationAt(store));
    const key = cfg.compile!.api_key_env ? `key variable ${cfg.compile!.api_key_env} is set` : 'no key (keyless)';
    const keyName = cfg.compile!.api_key_env;
    const fix = problem?.includes('key variable') && keyName ? `export ${keyName}=<your key> before starting the host, or change compile.api_key_env` : 'run `valise setup` again, or fix compile in valise.json';
    if (problem || !route) checks.push({ name: 'compile route', status: 'fail', detail: problem ?? 'the route is rejected', fix });
    else {
      checks.push({ name: 'compile route', status: 'pass', detail: `${route.location === 'local' ? 'local (registered)' : 'cloud'} route, ${key}; use pass ${effectiveUse(cfg) ? 'on' : 'off'}, cues ${effectiveCues(cfg) ? `on (${route.location === 'local' ? 'private items too' : 'open items only'})` : 'off'}` });
      for (const pass of ['cue', 'use'] as const) {
        const hasOverride = !!(cfg.compile?.aux || (pass === 'cue' ? cfg.compile?.cue_route : cfg.compile?.use_route));
        if (!hasOverride) continue;
        const pCfg = passConfigFor(cfg.compile, pass);
        const pProb = routeProblem(pCfg, env);
        if (pProb) {
          checks.push({ name: `${pass} route`, status: 'fail', detail: pProb, fix: `check compile.${pass}_route or compile.aux in valise.json` });
        }
      }
      const high = highReasoningPasses(cfg.compile);
      if (high.length) {
        checks.push({
          name: 'reasoning effort',
          status: 'warn',
          detail: `reasoning_effort=high on ${high.join(', ')} significantly increases latency and token usage`,
          fix: 'use medium/low for compile and none for cue/use unless you specifically need high reasoning',
        });
      }
    }
  }
  return { checks, cfg };
}

async function embeddingChecks(cfg: ServiceConfig): Promise<Check[]> {
  if (!cfg.embedding) {
    return [{ name: 'vectors', status: 'skip', detail: 'embedding is not configured: recall is lexical only' },
      { name: 'sqlite-vec', status: 'skip', detail: 'not used (vectors are off)' }];
  }
  const checks: Check[] = [];
  let e;
  try {
    e = resolveEmbedding(cfg.embedding);
  } catch (err) {
    return [{ name: 'vectors', status: 'fail', detail: (err as Error).message, fix: 'fix the embedding block in valise.json (see packages/core/sidecar/README.md)' }];
  }
  checks.push({ name: 'sqlite-vec', status: 'skip', detail: 'not needed by the daemon: vectors are stored as plain tables (only the lab hybrid path loads the extension)' });
  if (e.sidecar) {
    const py = e.sidecar.python;
    if (!existsSync(py)) return [...checks, { name: 'embedding sidecar', status: 'fail', detail: `python not found: ${py}`, fix: 'point embedding.sidecar.python at a Python with torch, transformers and sentence-transformers (pip install -r packages/core/sidecar/requirements.txt)' }];
    const probe = await run(py, ['-c', 'import torch, transformers, sentence_transformers, numpy'], 60_000);
    checks.push(probe.ok
      ? { name: 'embedding sidecar', status: 'pass', detail: `python ${py} imports its libraries; the daemon starts the sidecar on demand (model ${e.model})` }
      : { name: 'embedding sidecar', status: 'fail', detail: `python ${py} cannot import the sidecar libraries (${probe.out.slice(0, 120)})`, fix: 'pip install -r packages/core/sidecar/requirements.txt in that Python' });
  } else if (e.endpoint) {
    try {
      await embedLoopback(loopbackEndpoint(e.endpoint), { model: e.model, input: ['doctor'] }, AbortSignal.timeout(2000));
      checks.push({ name: 'embedding endpoint', status: 'pass', detail: `${e.endpoint} answers` });
    } catch (err) {
      checks.push({ name: 'embedding endpoint', status: 'fail', detail: `${e.endpoint} did not answer (${(err as Error).message.slice(0, 80)})`, fix: 'start the loopback embedding server, or use embedding.sidecar instead' });
    }
  }
  return checks;
}

/** Starts a daemon on a throwaway store under the temp dir, says hello, shuts it down, and waits for the socket to go. */
export async function checkDaemon(): Promise<Check> {
  const dir = mkdtempSync(join(tmpdir(), 'valise-doctor-'));
  const store = join(dir, 'memory.db');
  const env = { PATH: process.env.PATH ?? '' } as NodeJS.ProcessEnv;
  try {
    const client = await connectService(store, { spawn: true, timeoutMs: 15_000, env });
    try {
      await client.call('hello', {}, 2000);
      await client.call('shutdown', {}, 2000).catch(() => {});
    } finally {
      client.close();
    }
    const sock = socketPathFor(store);
    for (let i = 0; i < 50 && existsSync(sock); i++) await new Promise((r) => setTimeout(r, 100));
    if (existsSync(sock)) return { name: 'daemon', status: 'fail', detail: 'the daemon started but did not stop on request', fix: `kill the process that holds ${sock}` };
    return { name: 'daemon', status: 'pass', detail: 'a throwaway daemon started, answered and stopped (temp store, removed)' };
  } catch (e) {
    const log = join(dir, 'valised.log');
    return { name: 'daemon', status: 'fail', detail: `the daemon did not start (${(e as Error).message})`, fix: `run \`node packages/core/bin/valised.mjs --store <path>\` in a terminal and read its error${existsSync(log) ? '' : ''}` };
  } finally {
    await callService(store, 'shutdown', {}, { spawn: false, checkBuild: false, timeoutMs: 300 }).catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Hermes profile checks: plugin link, bound entries, mode, shadow hold. Read-only on the store. */
export async function checkHermesProfile(profileDir: string): Promise<Check[]> {
  const checks: Check[] = [];
  const dir = resolve(profileDir);
  if (!existsSync(dir)) return [{ name: 'hermes profile', status: 'fail', detail: `no such directory: ${dir}`, fix: 'create it with `valise hermes init --profile-dir <dir>`' }];
  const { store, yaml } = profileStore(dir);
  if (!yaml) checks.push({ name: 'hermes config', status: 'fail', detail: `no config.yaml in ${dir}`, fix: 'run `valise hermes init --profile-dir <new dir>`' });
  else {
    const b = hermesBlock(yaml);
    const bad: string[] = [];
    if (b.mode !== 'shadow' && b.mode !== 'active') bad.push(`mode is ${b.mode ?? 'missing'} (shadow or active)`);
    if (b.cli !== 'true' && (!b.chat_id || !b.user_id)) bad.push('no entry is enabled: set cli: true or the Telegram chat_id and user_id');
    if ((b.chat_id && !/^\d+$/.test(b.chat_id)) || (b.user_id && !/^\d+$/.test(b.user_id))) bad.push('telegram ids must be numeric');
    checks.push(bad.length
      ? { name: 'hermes config', status: 'fail', detail: bad.join('; '), fix: 'edit the valisememo: block in config.yaml' }
      : { name: 'hermes config', status: 'pass', detail: `mode ${b.mode}; cli ${b.cli === 'true' ? 'on' : 'off'}; telegram ${b.chat_id && b.user_id ? `${b.chat_id}:${b.user_id}` : 'off'}` });
  }
  const link = join(dir, 'plugins', 'valisememo');
  try {
    const st = lstatSync(link);
    const target = st.isSymbolicLink() ? resolve(dirname(link), readlinkSync(link)) : link;
    checks.push(existsSync(join(target, 'plugin.yaml'))
      ? { name: 'hermes plugin', status: 'pass', detail: `plugins/valisememo -> ${target}` }
      : { name: 'hermes plugin', status: 'fail', detail: `plugins/valisememo does not reach a plugin (${target})`, fix: 'recreate the profile with `valise hermes init`' });
  } catch {
    checks.push({ name: 'hermes plugin', status: 'fail', detail: 'plugins/valisememo is missing', fix: 'recreate the profile with `valise hermes init`' });
  }
  if (!existsSync(store)) {
    checks.push({ name: 'hermes store', status: 'warn', detail: `no store yet (${store}); it is created by the first Hermes call`, fix: 'start Hermes with this profile once, or run `valise hermes bind --profile-dir <dir> --entry cli`' });
    return checks;
  }
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(store, { readOnly: true });
  try {
    const flag = (n: string) => (db.prepare('SELECT value FROM flags WHERE name = ?').get(n) as { value: string } | undefined)?.value;
    const entries = flag('host_entries:hermes');
    const mode = flag('host_mode:hermes');
    const held = flag('service_compile_state') ?? '';
    checks.push(entries
      ? { name: 'hermes entries', status: 'pass', detail: `bound entries ${(JSON.parse(entries) as string[]).join(', ')}` }
      : { name: 'hermes entries', status: 'warn', detail: 'no entries are bound in the store yet (the first Hermes call binds them)', fix: 'or bind them now: `valise hermes bind --profile-dir <dir> --entry cli`' });
    checks.push({ name: 'hermes mode', status: 'pass', detail: mode ? `store mode ${mode}` : 'store has no mode yet (set on the first session)' });
    if (mode === 'shadow') {
      const held_ = /"state":"held"/.test(held);
      checks.push({ name: 'shadow hold', status: 'pass', detail: held_ ? 'in shadow: turns are recorded, nothing is compiled or sent to the compile route; they compile after you switch to active' : 'in shadow: turns are recorded only; nothing reaches the compile route' });
    }
  } catch (e) {
    checks.push({ name: 'hermes store', status: 'fail', detail: `cannot read ${store} (${(e as Error).message.slice(0, 80)})`, fix: 'the store may be from another version; run `valise status --db <store>`' });
  } finally {
    db.close();
  }
  return checks;
}

export async function runDoctor(opts: DoctorOptions): Promise<Check[]> {
  const checks: Check[] = [checkNode(opts.nodeVersion), await checkSqlite()];
  let store = opts.store;
  if (opts.profileDir) store = store ?? profileStore(opts.profileDir).store;
  if (store) {
    const { checks: c, cfg } = configChecks(resolve(store), opts.env);
    checks.push(...c);
    if (cfg) checks.push(...await embeddingChecks(cfg));
  } else {
    checks.push({ name: 'config', status: 'skip', detail: 'no store given (--db, VALISE_DB or --profile): compile, vector and Hermes checks skipped' });
  }
  if (!opts.skipDaemon) checks.push(await checkDaemon());
  if (opts.profileDir) checks.push(...await checkHermesProfile(opts.profileDir));
  return checks;
}

export function formatDoctor(checks: readonly Check[]): string {
  const lines: string[] = [];
  for (const c of checks) {
    lines.push(`${c.status.toUpperCase().padEnd(5)} ${c.name.padEnd(18)} ${c.detail}`);
    if (c.fix && (c.status === 'fail' || c.status === 'warn')) lines.push(`      fix: ${c.fix}`);
  }
  const fails = checks.filter((c) => c.status === 'fail').length;
  const warns = checks.filter((c) => c.status === 'warn').length;
  lines.push(`\n${fails ? `${fails} check${fails > 1 ? 's' : ''} failed` : 'all checks passed'}${warns ? `, ${warns} warning${warns > 1 ? 's' : ''}` : ''}`);
  return lines.join('\n') + '\n';
}

export const doctorExitCode = (checks: readonly Check[]): number => (checks.some((c) => c.status === 'fail') ? 1 : 0);

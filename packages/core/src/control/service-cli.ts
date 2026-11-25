// CLI for the service (docs/09 §9.3, §9.8): `valise status`, `valise privacy show|set`, `valise setup`.
// Plain text, English labels. Never prints a key: only the name of the variable that holds it.

import { existsSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { type Db, getFlag, openStore } from '../store/db.ts';
import { pendingExperienceUserTurns } from '../compile/experience.ts';
import { CUE_STATE_FLAG } from '../compile/cues.ts';
import { COMPILE_STATE_FLAG, compileRoute } from '../service/batch-compile.ts';
import { callService } from '../service/client.ts';
import { budgetStatusLines, compileConfigured, cuesEnabled, loadServiceConfig, saveServiceConfig, serviceConfigPath, type ServiceConfig } from '../service/config.ts';
import { socketPathFor } from '../service/paths.ts';
import {
  PRIVACY_TABLE, PrivacyLevelUnavailable, privacyState, setPrivacyLevel, ensurePrivacyDefault, type PrivacyLevelName,
} from '../service/privacy.ts';
import { CLOCK_OFFSET_ENV } from '../service/daemon.ts';

export interface ServiceIo {
  out(text: string): void;
  err(text: string): void;
  ask(prompt: string): Promise<string>;
  env: Record<string, string | undefined>;
}

export function privacyTableText(current?: PrivacyLevelName): string {
  const lines = ['level      private memories are injected                       sensitive raw text to a cloud compile model'];
  for (const r of PRIVACY_TABLE) {
    const mark = r.level === current ? '*' : ' ';
    lines.push(`${mark} ${r.level.padEnd(9)}${r.inject.padEnd(52)}${r.cloud_compile}${r.available ? '' : '   [not available yet]'}`);
    lines.push(`    trade-off: ${r.tradeoff}`);
  }
  return lines.join('\n') + '\n';
}

interface DaemonStatus {
  pid: number; uptime_seconds: number; socket: string; calls: number; clock_offset_seconds: number;
  compile_enabled: boolean; compile_busy: boolean; build: string;
  embedding?: { model: string; state: string; last: string | null; last_ms: number | null; coverage: { embedded: number; eligible: number } | null };
}

export async function serviceStatus(store: string, io: ServiceIo): Promise<number> {
  const db = openStore(store);
  try {
    let daemon: DaemonStatus | null = null;
    try {
      daemon = await callService<DaemonStatus>(store, 'status', {}, { spawn: false, checkBuild: false, timeoutMs: 800 });
    } catch {
      daemon = null;
    }
    const cfg = loadServiceConfig(store);
    io.out(`store:    ${resolve(store)}\n`);
    io.out(daemon
      ? `daemon:   running  pid ${daemon.pid}  up ${daemon.uptime_seconds}s  ${daemon.calls} calls  socket ${daemon.socket}\n`
      : `daemon:   not running (it starts on the first call; socket ${socketPathFor(store)})\n`);
    if (daemon?.clock_offset_seconds) {
      io.out(`WARNING:  test clock offset active (${CLOCK_OFFSET_ENV}=${daemon.clock_offset_seconds}); timestamps are shifted. Never use this outside tests.\n`);
    }
    compileStatus(db, store, cfg, io);
    if (compileConfigured(cfg) && cuesEnabled(cfg.compile)) {
      const cs = parseState(getFlag(db, CUE_STATE_FLAG));
      const n = (db.prepare("SELECT count(*) n FROM item_cues WHERE status = 'ok'").get() as { n: number }).n;
      io.out(`cues:     on (open items; private items only on a local route)  ${n} items with cues${cs ? `  last pass ${cs.state}${cs.error ? ` (${cs.error})` : ''}` : ''}\n`);
    }
    const budgetLines = budgetStatusLines(cfg);
    if (budgetLines.length) io.out(`budgets:  ${budgetLines.join(', ')}\n`);
    const p = privacyState(db);
    io.out(`privacy:  ${p.level}${p.confirmed ? '' : ' (unconfirmed default — run `valise setup` or `valise privacy set standard`)'}\n`);
    for (const line of hostLines(db)) io.out(line);
    const degraded: string[] = [];
    const route = compileRoute(cfg.compile, io.env);
    const state = parseState(getFlag(db, COMPILE_STATE_FLAG));
    if (!compileConfigured(cfg)) degraded.push('compile off (not configured): new facts are kept as raw text only');
    else if (!route) degraded.push('compile off: the route is rejected or the key variable is not set here');
    else if (state?.state === 'failed') degraded.push(`compile failing (${state.error ?? 'error'})`);
    else if (state?.state === 'held') degraded.push(`compile held: a host is in shadow mode (${state.error ?? 'shadow'}); its turns compile once it is active`);
    if (!cfg.embedding) degraded.push('recall is lexical only (no embeddings configured)');
    else {
      const e = daemon?.embedding;
      const cov = e?.coverage ? `  vectors ${e.coverage.embedded}/${e.coverage.eligible}` : '';
      const last = e?.last ? `  last turn ${e.last}${e.last_ms !== null ? ` (${e.last_ms} ms)` : ''}` : '';
      io.out(`vectors:  ${e ? `${e.model}  ${e.state}${cov}${last}` : 'configured (the daemon starts it)'}\n`);
      if (e && e.state !== 'ready') degraded.push(`vector recall ${e.state}: turns run lexical only until it is ready`);
    }
    io.out(`mode:     ${degraded.length ? 'degraded' : 'normal'}\n`);
    for (const d of degraded) io.out(`          - ${d}\n`);
    io.out('laya:     not installed (optional layer, later phase)\n');
    return 0;
  } finally {
    db.close();
  }
}

/**
 * HERMES-V2: one line per host agent that has used this store: its bound entries and mode (store flags), and its
 * sessions and user turns. Read-only, no content.
 */
function hostLines(db: Db): string[] {
  const flags = db.prepare(`SELECT name, value FROM flags WHERE name LIKE 'host_entries:%' OR name LIKE 'host_mode:%'`).all() as { name: string; value: string }[];
  const agents = db.prepare(`SELECT v.agent, count(DISTINCT v.session_id) sessions, count(t.record_id) turns, max(v.last_active_ts) last
    FROM v2_sessions v LEFT JOIN v2_turns t ON t.session_id = v.session_id GROUP BY v.agent ORDER BY v.agent`).all() as
    { agent: string; sessions: number; turns: number; last: number | null }[];
  const names = [...new Set([...agents.map((a) => a.agent), ...flags.map((f) => f.name.slice(f.name.indexOf(':') + 1))])].sort();
  return names.map((agent) => {
    const a = agents.find((x) => x.agent === agent);
    const entries = flags.find((f) => f.name === `host_entries:${agent}`)?.value;
    const mode = flags.find((f) => f.name === `host_mode:${agent}`)?.value;
    const last = a?.last ? new Date(a.last * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z') : '-';
    return `host:     ${agent}  ${a?.sessions ?? 0} sessions  ${a?.turns ?? 0} user turns  last ${last}` +
      `${mode ? `  mode ${mode}` : ''}${entries ? `  entries ${(JSON.parse(entries) as string[]).join(', ')}` : ''}\n`;
  });
}

function parseState(v: string | undefined): { state: string; attempts: number; error?: string; ts?: number } | null {
  if (!v) return null;
  try {
    return JSON.parse(v);
  } catch {
    return null;
  }
}

function compileStatus(db: Db, store: string, cfg: ServiceConfig, io: ServiceIo): void {
  const c = cfg.compile ?? {};
  const configured = compileConfigured(cfg);
  let host = '-';
  try {
    host = c.base_url ? new URL(c.base_url).host : '-';
  } catch {
    host = '(invalid url)';
  }
  const keySet = c.api_key_env ? !!io.env[c.api_key_env]?.trim() : false;
  io.out(`compile:  ${configured ? 'configured' : 'off'}  host ${host}  model ${c.model ?? '-'}  key variable ${c.api_key_env ?? '-'}` +
    `${c.api_key_env ? (keySet ? ' (set in this shell)' : ' (not set in this shell; the daemon needs it in its environment)') : ''}\n`);
  const state = parseState(getFlag(db, COMPILE_STATE_FLAG));
  const pending = pendingExperienceUserTurns(db, {});
  io.out(`          last state ${state ? `${state.state}${state.error ? ` (${state.error})` : ''}${state.ts ? ` at ${new Date(state.ts * 1000).toISOString()}` : ''}` : '-'}` +
    `  pending user turns ${pending}  config ${serviceConfigPath(store)}\n`);
}

export function privacyShowService(store: string, io: ServiceIo): void {
  const db = openStore(store);
  try {
    ensurePrivacyDefault(db);
    const p = privacyState(db);
    io.out(`privacy level: ${p.level}${p.confirmed ? '' : ' (unconfirmed default)'}   store ${resolve(store)}\n`);
    io.out(privacyTableText(p.level));
    io.out('Change it with `valise privacy set <level>`; `forget` works the same at every level.\n\n');
  } finally {
    db.close();
  }
}

export function privacySet(store: string, level: string | undefined, io: ServiceIo): number {
  if (!level) {
    io.err('privacy set needs a level: open, standard or strict\n');
    return 1;
  }
  const db = openStore(store);
  try {
    const s = setPrivacyLevel(db, level);
    io.out(`privacy level: ${s.level} (confirmed; logged in audit_log)\n`);
    return 0;
  } catch (e) {
    if (e instanceof PrivacyLevelUnavailable) {
      io.err(`${e.message}: today's code cannot enforce it exactly as specified. The level stays ${privacyState(db).level}.\n`);
      return 1;
    }
    throw e;
  } finally {
    db.close();
  }
}

/** Interactive setup, for a person in a terminal (never run from a hook). */
export async function serviceSetup(storeArg: string | undefined, io: ServiceIo): Promise<number> {
  io.out('ValiseMemo setup. Press Enter to keep the value in [brackets].\n\n');
  const store = resolve((await io.ask(`Store file [${storeArg ?? '(required)'}]: `)).trim() || storeArg || '');
  if (!store || store === resolve('')) {
    io.err('a store path is required (pass --db or set VALISE_DB)\n');
    return 1;
  }
  if (!existsSync(dirname(store))) mkdirSync(dirname(store), { recursive: true, mode: 0o700 });
  const cfg = loadServiceConfig(store);
  const c = { ...cfg.compile };
  io.out('\nCompile model (an OpenAI-compatible endpoint; compile stays off until all three are set).\n');
  c.base_url = (await io.ask(`  base_url [${c.base_url ?? ''}]: `)).trim() || c.base_url;
  c.model = (await io.ask(`  model [${c.model ?? ''}]: `)).trim() || c.model;
  for (;;) {
    const name = (await io.ask(`  name of the environment variable that holds the API key (not the key) [${c.api_key_env ?? ''}]: `)).trim() || c.api_key_env;
    if (!name || /^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
      c.api_key_env = name;
      break;
    }
    io.out('  That does not look like a variable name. Enter a name such as MY_COMPILE_KEY, never the key itself.\n');
  }
  const next: ServiceConfig = { ...cfg, compile: Object.fromEntries(Object.entries(c).filter(([, v]) => v !== undefined && v !== '')) };
  const path = saveServiceConfig(store, next);
  io.out(`  saved ${path}${compileConfigured(next) ? '' : ' (compile stays off until base_url, model and the key variable are set)'}\n`);

  const db = openStore(store);
  let level: PrivacyLevelName;
  try {
    ensurePrivacyDefault(db);
    io.out('\nPrivacy level (docs: which private memories may show up, and where raw text may go).\n');
    io.out(privacyTableText(privacyState(db).level));
    const available = PRIVACY_TABLE.filter((r) => r.available).map((r) => r.level);
    for (;;) {
      const answer = (await io.ask(`Choose ${available.join('/')} [standard]: `)).trim().toLowerCase() || 'standard';
      if ((available as string[]).includes(answer)) {
        level = setPrivacyLevel(db, answer).level;
        break;
      }
      io.out(PRIVACY_TABLE.some((r) => r.level === answer) ? `  "${answer}" is not available yet.\n` : `  Unknown level "${answer}".\n`);
    }
  } finally {
    db.close();
  }
  io.out(`  privacy level: ${level} (logged in audit_log)\n`);
  try {
    await callService(store, 'config.reload', {}, { spawn: false, timeoutMs: 800 });
    io.out('  the running daemon reloaded its config\n');
  } catch {
    // Not running: it reads the config when it starts.
  }
  io.out(`\nDone. Check with: valise --db ${store} status\n`);
  return 0;
}

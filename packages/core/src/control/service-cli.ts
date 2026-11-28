// CLI for the service (docs/09 §9.3, §9.8): `valise status`, `valise privacy show|set`, `valise setup`.
// Plain text, English labels. Never prints a key: only the name of the variable that holds it.

import { existsSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { type Db, getFlag, openStore } from '../store/db.ts';
import { pendingExperienceUserTurns } from '../compile/experience.ts';
import { CUE_STATE_FLAG } from '../compile/cues.ts';
import { COMPILE_STATE_FLAG, compileRoute, highReasoningPasses, LOCAL_ROUTE_FLAG, localRegistration, localRegistrationAt, passConfigFor, routeFingerprint, routeProblem } from '../service/batch-compile.ts';
import { callService } from '../service/client.ts';
import { budgetStatusLines, compileConfigured, effectiveCues, loadServiceConfig, saveServiceConfig, serviceConfigPath, type ServiceConfig } from '../service/config.ts';
import { socketPathFor } from '../service/paths.ts';
import { audit } from '../store/audit.ts';
import { tx } from '../store/db.ts';
import { isPresetName, PRESET_NAMES, PRESETS, resolvePreset, type PresetName, type ResolvedPreset } from '../service/presets.ts';
import { agentOptions } from '../service/config.ts';

export interface ServiceIo {
  out(text: string): void;
  err(text: string): void;
  ask(prompt: string): Promise<string>;
  env: Record<string, string | undefined>;
}

/** The three presets with their one-line purpose and cost; `*` marks the current one. */
export function presetTableText(current?: PresetName): string {
  const lines: string[] = [];
  for (const name of PRESET_NAMES) {
    const p = PRESETS[name];
    lines.push(`${name === current ? '*' : ' '} ${name.padEnd(8)} ${p.summary}`);
    lines.push(`           cost: ${p.tradeoff}`);
  }
  return lines.join('\n') + '\n';
}

function policyText(policy: string, careTokens: number): string {
  if (policy === 'care') {
    return careTokens > 0
      ? 'when your message touches them, and confirmed health, trauma, boundaries and standing instructions stay in view (care area)'
      : 'when your message touches them (care area set to 0 tokens)';
  }
  if (policy === 'topic') return 'only when your message touches them';
  return 'only when your message is shown to be about yourself (old behaviour, for tests)';
}

/**
 * Where the configured compile route sends text (not the assistant's model), independent of whether this shell holds the
 * key: the service reads the key in its own environment.
 */
function compileWhere(cfg: ServiceConfig, registered: string | null = null): 'local' | 'cloud' | null {
  if (!compileConfigured(cfg)) return null;
  const k = cfg.compile?.api_key_env;
  try {
    return compileRoute(cfg.compile, typeof k === 'string' && k ? { [k]: 'set' } : {}, registered)?.location ?? null;
  } catch {
    return null;
  }
}

/** What `privacy show` prints: every line is derived from the resolved preset and config, never from a fixed table. */
export function privacyLines(cfg: ServiceConfig, preset: ResolvedPreset, env: Record<string, string | undefined> = {}, registered: string | null = null): string[] {
  const v = preset.values;
  const src = (k: keyof typeof v) => (preset.overridden.includes(k) ? 'valise.json' : `preset ${preset.name}`);
  const care = v.main_policy !== 'care' ? 'off (no care area under this policy)' : v.care_tokens > 0 ? `${v.care_tokens} tokens` : 'off (0 tokens)';
  const where = compileWhere(cfg, registered);
  const hosts = Object.entries(cfg.agents ?? {}).filter(([, o]) => o?.main_policy).map(([agent]) => agent);
  return [
    `preset:        ${preset.name}${preset.defaulted ? ' (default)' : ''}`,
    'stored private: health, money, intimacy and trauma; everything else is open. The compile model decides the category.',
    `private memories reach the assistant: ${policyText(v.main_policy, v.care_tokens)}   (${src('main_policy')})`,
    ...hosts.map((agent) => `  host ${agent}: ${policyText(agentOptions(cfg, agent).main_policy, v.care_tokens)}   (valise.json agents.${agent})`),
    `care area:     ${care}   (${src('care_tokens')})`,
    `compile model: ${where === null ? (compileConfigured(cfg) ? `not usable: ${routeProblem(cfg.compile, env) ?? 'the route is rejected'}` : 'not set (memories are kept as raw text)') : `sees what you say, private things included; ${where === 'local' ? 'you registered it as local, so private memories also get "applies when" cues' : 'treated as a cloud provider (valise model local to register a local model), so private memories get no "applies when" cues'}`}`,
    `extra calls:   cues ${v.cues ? 'on' : 'off'} (${src('cues')}), use pass ${v.use ? 'on' : 'off'} (${src('use')})`,
    `forget:        ${v.forget_mode === 'keepsake' ? 'keepsake' : 'simple'} (${src('forget_mode')}): ${FORGET_TEXT[v.forget_mode]}`,
    `where memories go: into the assistant's context (and so to its model provider)${where === null ? '' : ' and the compile model'}; never to subagents or other people.`,
  ];
}

/** What "forget" does in each mode (C5). "delete" always removes for good after a preview. */
const FORGET_TEXT: Record<string, string> = {
  keepsake: 'forget moves a memory to your notebook: hidden from the assistant, the compiler and search, and only you can open it (valise notebook; restore brings it back). Saying "delete" removes it for good',
  simple: 'forget deletes for good, after showing what goes and asking you',
};

export function privacyShowService(store: string, io: ServiceIo): number {
  const cfg = loadServiceConfig(store);
  for (const l of privacyLines(cfg, resolvePreset(cfg), io.env, localRegistrationAt(store))) io.out(`${l}\n`);
  io.out('\nChange it with `valise preset warm|careful|light`; `valise privacy explain` shows each category.\n');
  return 0;
}

const CATEGORY_EXAMPLE: Record<string, string> = {
  health: '我有抑郁症 / I am allergic to peanuts',
  money: '我欠了房租 / my salary is 4,000',
  intimacy: '我和伴侣分开了 / my partner and I broke up',
  trauma: '小时候出过车祸 / I was in a car crash as a child',
  others: '我喜欢乌龙茶 / I like oolong tea',
};

/** Where a memory of each category goes under the current settings, with an example sentence. */
export function privacyExplain(store: string, io: ServiceIo): number {
  const cfg = loadServiceConfig(store);
  const v = resolvePreset(cfg).values;
  const where = compileWhere(cfg, localRegistrationAt(store));
  const local = where === 'local';
  for (const c of ['health', 'trauma', 'money', 'intimacy', 'others']) {
    const priv = c !== 'others';
    const inCare = priv && v.main_policy === 'care' && v.care_tokens > 0 && (c === 'health' || c === 'trauma');
    const when = !priv ? 'whenever it is relevant (and in the profile if important)'
      : inCare ? 'in the care area once confirmed (as space allows); otherwise when your message touches it'
        : v.main_policy === 'legacy' ? 'only when your message is shown to be about yourself' : 'when your message touches it';
    io.out(`${c}  e.g. "${CATEGORY_EXAMPLE[c]}"\n`);
    io.out(`  stored:     ${priv ? 'private' : 'open'}\n`);
    io.out(`  assistant:  ${when}\n`);
    io.out(`  cues:       ${where === null ? 'none (no compile model)' : !v.cues ? 'off' : priv && !local ? 'none (private, cloud route)' : 'yes'}\n`);
    io.out(`  subagents:  ${priv ? 'never' : 'only what the assistant passes on'}\n`);
  }
  io.out('Boundaries and standing instructions you state are also in the care area when it is on. Per-host policies: valise privacy show.\n');
  return 0;
}

/** `valise preset [name]`: show the presets, or switch (written to valise.json, logged in audit_log). */
export async function presetCommand(store: string, name: string | undefined, io: ServiceIo): Promise<number> {
  const cfg = loadServiceConfig(store);
  const current = resolvePreset(cfg);
  if (!name) {
    io.out(presetTableText(current.name));
    if (current.overridden.length) io.out(`valise.json overrides: ${current.overridden.join(', ')}\n`);
    return 0;
  }
  if (!isPresetName(name)) {
    io.err(`unknown preset "${name}" (${PRESET_NAMES.join(', ')})\n`);
    return 1;
  }
  saveServiceConfig(store, { ...cfg, preset: name });
  const db = openStore(store);
  try {
    tx(db, () => audit(db, 'user', 'preset_set', 'privacy', { preset: current.name }, { preset: name }));
  } finally {
    db.close();
  }
  io.out(`preset: ${name} (logged in audit_log)\n`);
  if (current.overridden.length) io.out(`valise.json still overrides: ${current.overridden.join(', ')}\n`);
  await reloadDaemon(store, io);
  return 0;
}

async function reloadDaemon(store: string, io: ServiceIo): Promise<void> {
  try {
    await callService(store, 'config.reload', {}, { spawn: false, timeoutMs: 800 });
    io.out('the running service reloaded its settings\n');
  } catch {
    // Not running: it reads the config when it starts.
  }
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
      io.out(`WARNING:  test clock offset active (${daemon.clock_offset_seconds} s, started from a test entry); timestamps are shifted. Never use this outside tests.\n`);
    }
    compileStatus(db, store, cfg, io);
    if (compileConfigured(cfg) && effectiveCues(cfg)) {
      const cs = parseState(getFlag(db, CUE_STATE_FLAG));
      const n = (db.prepare("SELECT count(*) n FROM item_cues WHERE status = 'ok'").get() as { n: number }).n;
      io.out(`cues:     on (open items; private items only on a local route)  ${n} items with cues${cs ? `  last pass ${cs.state}${cs.error ? ` (${cs.error})` : ''}` : ''}\n`);
    }
    const budgetLines = budgetStatusLines(cfg);
    if (budgetLines.length) io.out(`budgets:  ${budgetLines.join(', ')}\n`);
    const preset = resolvePreset(cfg);
    io.out(`preset:   ${preset.name}${preset.defaulted ? ' (default)' : ''}${preset.overridden.length ? `  overrides ${preset.overridden.join(', ')}` : ''}  (valise privacy show)\n`);
    for (const line of hostLines(db)) io.out(line);
    const degraded: string[] = [];
    const route = compileRoute(cfg.compile, io.env, localRegistration(db));
    const state = parseState(getFlag(db, COMPILE_STATE_FLAG));
    if (!compileConfigured(cfg)) degraded.push('compile off (not configured): new facts are kept as raw text only');
    else if (!route) degraded.push(`compile off: ${routeProblem(cfg.compile, io.env) ?? 'the route is rejected'}`);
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
  const registered = localRegistration(db);
  const where = !configured ? '' : registered === routeFingerprint(c) ? '  location local (registered)' : registered ? '  location cloud (local registration void: the route changed)' : '  location cloud';
  io.out(`compile:  ${configured ? 'configured' : 'off'}  host ${host}  model ${c.model ?? '-'}  key variable ${typeof c.api_key_env === 'string' && c.api_key_env ? c.api_key_env : c.api_key_env != null && c.api_key_env !== '' ? 'invalid' : configured ? 'none (keyless)' : '-'}` +
    `${c.api_key_env ? (keySet ? ' (set in this shell)' : ' (not set in this shell; the daemon needs it in its environment)') : ''}${where}\n`);
  if (configured) {
    const tier = (pass: 'compile' | 'cue' | 'use') => {
      const p = passConfigFor(c, pass);
      return `${pass} ${p.model ?? '-'}(${p.reasoning_effort ?? 'none'})`;
    };
    io.out(`tiers:    ${tier('compile')}  ${tier('cue')}  ${tier('use')}\n`);
    const high = highReasoningPasses(c);
    if (high.length) {
      io.out(`WARNING:  reasoning_effort=high on ${high.join(', ')} significantly increases latency and token usage (default two-tier: compile=medium, cue/use=none).\n`);
    }
  }
  const usageRows = db.prepare(`SELECT action, after FROM audit_log WHERE action IN ('compile_usage', 'cue_pass', 'use_pass') AND after IS NOT NULL`)
    .all() as { action: string; after: string }[];
  if (usageRows.length) {
    const totals: Record<'compile' | 'cue' | 'use', { calls: number; tokens: number }> = {
      compile: { calls: 0, tokens: 0 },
      cue: { calls: 0, tokens: 0 },
      use: { calls: 0, tokens: 0 },
    };
    for (const r of usageRows) {
      try {
        const d = JSON.parse(r.after) as { calls?: number; usage?: { total_tokens?: number } };
        const key = r.action === 'compile_usage' ? 'compile' : r.action === 'cue_pass' ? 'cue' : 'use';
        const tok = Number(d.usage?.total_tokens ?? 0);
        const calls = r.action === 'compile_usage' ? 1 : Number(d.calls ?? 0);
        if (Number.isFinite(calls)) totals[key].calls += calls;
        if (Number.isFinite(tok)) totals[key].tokens += tok;
      } catch {
        // ignore malformed rows
      }
    }
    const parts = (['compile', 'cue', 'use'] as const).filter((k) => totals[k].calls > 0 || totals[k].tokens > 0)
      .map((k) => `${k} ${totals[k].calls}c/${totals[k].tokens}t`);
    if (parts.length) io.out(`tokens:   ${parts.join('  ')}\n`);
  }
  const batchRows = db.prepare(`SELECT after FROM audit_log WHERE action = 'experience_batch' AND after IS NOT NULL ORDER BY rowid DESC LIMIT 20`)
    .all() as { after: string }[];
  if (batchRows.length) {
    let changeDropped = 0;
    let profileIdDropped = 0;
    for (const r of batchRows) {
      try {
        const f = (JSON.parse(r.after) as { fallbacks?: { change_dropped?: number; profile_id_dropped?: number } }).fallbacks;
        changeDropped += Number(f?.change_dropped ?? 0);
        profileIdDropped += Number(f?.profile_id_dropped ?? 0);
      } catch {
        // ignore malformed rows
      }
    }
    if (changeDropped > 0 || profileIdDropped > 0) {
      io.out(`batches:  last ${batchRows.length}: ${changeDropped} change_dropped  ${profileIdDropped} profile_id_dropped\n`);
    }
  }
  const state = parseState(getFlag(db, COMPILE_STATE_FLAG));
  const pending = pendingExperienceUserTurns(db, {});
  io.out(`          last state ${state ? `${state.state}${state.error ? ` (${state.error})` : ''}${state.ts ? ` at ${new Date(state.ts * 1000).toISOString()}` : ''}` : '-'}` +
    `  pending user turns ${pending}  config ${serviceConfigPath(store)}\n`);
}

/** The old level command: levels are replaced by presets (C3). */
export function privacySet(_store: string, level: string | undefined, io: ServiceIo): number {
  io.err(`privacy levels are replaced by presets${level ? ` ("${level}" is no longer a setting)` : ''}: run \`valise preset warm|careful|light\`\n`);
  return 1;
}

/**
 * Interactive setup, for a person in a terminal (never run from a hook). The default path is two questions: the preset
 * (Enter keeps warm) and the compile endpoint (Enter sets it up later). Model and key variable are asked only after an
 * endpoint is given.
 */
export async function serviceSetup(storeArg: string | undefined, io: ServiceIo): Promise<number> {
  io.out('ValiseMemo setup. Press Enter to keep the value in [brackets].\n\n');
  const store = storeArg ? resolve(storeArg) : resolve((await io.ask('Store file: ')).trim() || '');
  if (!store || store === resolve('')) {
    io.err('a store path is required (pass --db or set VALISE_DB)\n');
    return 1;
  }
  if (!existsSync(dirname(store))) mkdirSync(dirname(store), { recursive: true, mode: 0o700 });
  const cfg = loadServiceConfig(store);
  const current = resolvePreset(cfg).name;

  io.out('How should memory behave?\n');
  io.out(presetTableText(current));
  let preset: PresetName = current;
  for (;;) {
    const answer = (await io.ask(`Preset [${current}]: `)).trim().toLowerCase() || current;
    if (isPresetName(answer)) {
      preset = answer;
      break;
    }
    io.out(`  Choose one of ${PRESET_NAMES.join(', ')}.\n`);
  }

  const c = { ...cfg.compile };
  io.out('\nCompile model: an OpenAI-compatible endpoint that turns conversations into memories. Until it is set, what you\n' +
    'say is kept as raw text only.\n');
  const url = (await io.ask(`  endpoint URL, or Enter to set it up later [${c.base_url ?? ''}]: `)).trim();
  if (url) {
    // A key variable carries over only for the same endpoint: a new endpoint never inherits the old provider's key.
    const prevKey = url === c.base_url ? c.api_key_env : undefined;
    c.base_url = url;
    c.model = (await io.ask(`  model [${c.model ?? ''}]: `)).trim() || c.model;
    for (;;) {
      const ans = (await io.ask(`  name of the environment variable that holds the API key (not the key; ${prevKey ? `Enter keeps ${prevKey}, - for none` : 'Enter for none'}): `)).trim();
      const name = ans === '-' ? undefined : ans || prevKey;
      if (!name || /^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
        c.api_key_env = name;
        break;
      }
      io.out('  That does not look like a variable name. Enter a name such as MY_COMPILE_KEY, never the key itself.\n');
    }
  }
  let local: boolean | null = null;
  if (url) {
    const a = (await io.ask('  Does this endpoint run the model on this machine or one you control (not a gateway to a cloud\n' +
      '  provider)? Private memories then also go to it. [y/N]: ')).trim().toLowerCase();
    local = a === 'y' || a === 'yes';
  }
  const next: ServiceConfig = { ...cfg, preset, compile: Object.fromEntries(Object.entries(c).filter(([, v]) => v !== undefined && v !== '')) };
  if (!Object.keys(next.compile!).length) delete next.compile;
  const path = saveServiceConfig(store, next);
  const db = openStore(store);
  try {
    if (preset !== current || cfg.preset === undefined) tx(db, () => audit(db, 'user', 'preset_set', 'privacy', { preset: cfg.preset ?? null }, { preset }));
    if (local !== null) {
      tx(db, () => {
        if (local) db.prepare('INSERT INTO flags(name, value) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET value = excluded.value').run(LOCAL_ROUTE_FLAG, routeFingerprint(next.compile));
        else db.prepare('DELETE FROM flags WHERE name = ?').run(LOCAL_ROUTE_FLAG);
        audit(db, 'user', 'compile_location_set', 'privacy', undefined, { local });
      });
    }
  } finally {
    db.close();
  }
  io.out(`\nSaved ${path}: preset ${preset}${compileConfigured(next) ? `, compile model ${local ? 'registered as local' : 'treated as cloud'}` : ', compile off until an endpoint and a model are set'}.\n`);
  if (compileConfigured(next)) {
    io.out('Default two-tier reasoning: compile uses medium, while cue/use omit reasoning (none); configure compile.aux/cue_route/use_route in valise.json if needed (setting reasoning_effort to high significantly increases latency and token usage).\n');
  }
  await reloadDaemon(store, io);
  io.out(`Check with: valise --db ${store} status\n`);
  return 0;
}

export interface ModelIo extends ServiceIo {
  confirm(prompt: string): Promise<boolean>;
}

/**
 * `valise model [local|cloud] [--yes]` (C4): which compile route the store uses and whether it counts as local. Only a
 * person decides "local": it is registered for exactly this endpoint, model and key variable, and voided by any change.
 */
export async function modelCommand(store: string, sub: string | undefined, yes: boolean, io: ModelIo): Promise<number> {
  const cfg = loadServiceConfig(store);
  const c = cfg.compile;
  const db = openStore(store);
  try {
    const registered = localRegistration(db);
    const fp = routeFingerprint(c);
    if (sub === undefined) {
      if (!compileConfigured(cfg)) {
        io.out('compile model: not set (valise setup)\n');
        return 0;
      }
      let host = '(invalid url)';
      try {
        host = new URL(c!.base_url!).host;
      } catch {
        // shown as invalid
      }
      io.out(`compile model: ${c!.model} at ${host}, key ${c!.api_key_env ? `variable ${c!.api_key_env}` : 'none (keyless)'}\n`);
      io.out(`location:      ${registered === fp ? 'local (registered by you)' : registered ? 'cloud (your local registration was for a different endpoint, model or key variable; run valise model local again)' : 'cloud (default; valise model local if it runs on this machine or one you control)'}\n`);
      const problem = routeProblem(c, io.env);
      if (problem) io.out(`not usable:    ${problem}\n`);
      return 0;
    }
    if (sub === 'cloud') {
      tx(db, () => {
        db.prepare('DELETE FROM flags WHERE name = ?').run(LOCAL_ROUTE_FLAG);
        audit(db, 'user', 'compile_location_set', 'privacy', { local: registered === fp }, { local: false });
      });
      io.out('compile model: treated as cloud (logged)\n');
      await reloadDaemon(store, io);
      return 0;
    }
    if (sub !== 'local') {
      io.err('model takes no argument, "local" or "cloud"\n');
      return 1;
    }
    if (!compileConfigured(cfg)) {
      io.err('no compile model is set: run valise setup first\n');
      return 1;
    }
    let host = c!.base_url!;
    try {
      host = new URL(c!.base_url!).host;
    } catch {
      // keep the raw value
    }
    io.out(`Registering ${c!.model} at ${host} as a LOCAL model means private memories and their "applies when" cues are\n` +
      'sent to it. Say yes only if the model itself runs on this machine or one you control, not if this address is a\n' +
      'gateway or proxy to a cloud provider.\n');
    if (!yes && !(await io.confirm(`Does ${host} run the model on a machine you control? [y/N] `))) {
      io.out('Not registered. The model stays treated as cloud.\n');
      return 1;
    }
    tx(db, () => {
      db.prepare('INSERT INTO flags(name, value) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET value = excluded.value').run(LOCAL_ROUTE_FLAG, fp);
      audit(db, 'user', 'compile_location_set', 'privacy', { local: registered === fp }, { local: true, host, model: c!.model });
    });
    io.out('compile model: registered as local (logged). Changing the endpoint, model or key variable voids it.\n');
  } finally {
    db.close();
  }
  await reloadDaemon(store, io);
  return 0;
}

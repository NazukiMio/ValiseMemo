// ValiseMemo extension for Pi (@earendil-works/pi-coding-agent 1.5.2). Hook layout (docs/03 §3.5):
//   - session_start: startSession (close + compile the previous logical session, freeze the profile);
//   - before_agent_start: turn() (record the user message, roll over and compile if due, render + log the
//     block) and the frozen <memory-profile> and static instructions as system-prompt sections. A message
//     returned here would be persisted and re-sent every turn, so the per-turn block is not returned here;
//   - context: append the current <memory now="…"> block as the last message (not persisted, once per call);
//   - agent_end: post_turn (assistant text and tool events);
//   - session_shutdown: endSession (close + best-effort compile, bounded), then close the store.
// Compile runs on Pi's active model through ctx.modelRegistry (adapters/pi/model.ts); Pi resolves auth.
//
// Env: VALISE_DB, VALISE_TZ, VALISE_CONFIG (~/.valisememo/config.json), VALISE_PRIVACY_MODE (balanced), VALISE_MODEL_LOCATION (cloud), VALISE_PRIVACY
// ("health=open,…"), VALISE_CHEAP_MODEL ("provider/id"), VALISE_COMPILE_TIMEOUT_MS (180000),
// VALISE_SHUTDOWN_COMPILE_MS (240000), VALISE_COMPILE_REASONING (low: extract/merge/rewrite), VALISE_PROFILE_REASONING
// (default: the model's own), VALISE_IDLE_COMPILE_S (45; 0 = off), VALISE_IDLE_MIN_TURNS (2), VALISE_COMPILE_EVERY_TURNS (8).
// VALISE_RECORD_DIR and VALISE_RECORD_SYNTHETIC=1 enable compile reply recording for the dedicated synthetic smoke.

import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { Box, Text } from '@earendil-works/pi-tui';
import {
  openStore, startSession, turn, endSession, idleCompile, loadEffectiveConfig, RecordingClient, type ModelClient, type RetrieveConfig, postTurn, sessionInjections, STATIC_INSTRUCTIONS, type Db, type HandleMap, type ToolEvent,
} from '../../packages/core/src/index.ts';
import {
  PiModelClient, DEFAULT_CHEAP_REASONING, DEFAULT_COMPILE_TIMEOUT_MS, DEFAULT_MAIN_REASONING, DEFAULT_SHUTDOWN_COMPILE_MS, reasoningFromEnv, type PiModelContext,
} from './model.ts';
import { IdleTimer } from './idle.ts';
import { compileRecordingPaths } from './recording.ts';
import { homedir } from 'node:os';
import { join } from 'node:path';

const VIEW_ENTRY = 'valisememo-injection';
const BLOCK_TYPE = 'valisememo-memory';
// Pi wraps each section in <name>…</name>, so pass the guide without its own outer tag.
/** M-perf-1 defaults for this adapter (core's compile_every_turns default stays 20). */
export const DEFAULT_IDLE_COMPILE_S = 45;
export const DEFAULT_IDLE_MIN_TURNS = 2;
export const DEFAULT_PI_COMPILE_EVERY_TURNS = 8;
const GUIDE_BODY = STATIC_INSTRUCTIONS.replace(/^<memory-guide>\n/, '').replace(/\n<\/memory-guide>$/, '');

interface ViewData {
  turn: number;
  tick: number;
  trigger: string;
  rendered: string;
}

export default function valisememo(pi: ExtensionAPI): void {
  const recording = compileRecordingPaths(process.env);
  const dbPath = recording?.db ?? (process.env.VALISE_DB || join(homedir(), '.valisememo', 'pi-lab.db'));
  // One config for retrieval and every compile path (start, turn, shutdown). Invalid values throw at load
  // (ConfigError), so a typo never silently falls back to a different privacy preset.
  // Settings file (VALISE_CONFIG or ~/.valisememo/config.json) under env, over defaults (M-priv-2).
  const eff = loadEffectiveConfig(process.env);
  for (const w of eff.warnings) console.warn(`[valisememo] warning: ${w}`);
  const config: Partial<RetrieveConfig> = { ...eff.config, ...(process.env.VALISE_TZ && { timezone: process.env.VALISE_TZ }) };
  const compileOptions = { config };
  let db: Db | undefined;
  let session: { session_id: string; profile: string; snapshot_id: string | null; profileItemIds: string[]; handles: HandleMap } | undefined;
  let currentBlock: string | undefined;
  // The latest ctx Pi handed us; the compiler reads it at call time, so a background compile never uses a
  // ctx from an earlier event.
  let lastCtx: PiModelContext | undefined;
  let piCompiler: PiModelClient | undefined;
  let compiler: ModelClient | undefined;
  let background: Promise<void> | null = null;
  const timeoutMs = num(process.env.VALISE_COMPILE_TIMEOUT_MS, DEFAULT_COMPILE_TIMEOUT_MS);
  const shutdownMs = num(process.env.VALISE_SHUTDOWN_COMPILE_MS, DEFAULT_SHUTDOWN_COMPILE_MS);
  // Invalid values throw at load, like the privacy config.
  const cheapReasoning = reasoningFromEnv('VALISE_COMPILE_REASONING', process.env.VALISE_COMPILE_REASONING, DEFAULT_CHEAP_REASONING);
  const mainReasoning = reasoningFromEnv('VALISE_PROFILE_REASONING', process.env.VALISE_PROFILE_REASONING, DEFAULT_MAIN_REASONING);
  const idleS = num(process.env.VALISE_IDLE_COMPILE_S, DEFAULT_IDLE_COMPILE_S, true);
  const idleMinTurns = num(process.env.VALISE_IDLE_MIN_TURNS, DEFAULT_IDLE_MIN_TURNS);
  const compileEveryTurns = num(process.env.VALISE_COMPILE_EVERY_TURNS, DEFAULT_PI_COMPILE_EVERY_TURNS);
  // Armed at agent_end, cleared at before_agent_start and shutdown: never starts during the host's turn.
  let idle: IdleTimer | undefined;

  const store = (): Db => (db ??= openStore(dbPath));
  const track = (ctx: unknown) => void (lastCtx = ctx as PiModelContext);

  pi.on('session_start', async (_event, ctx) => {
    track(ctx);
    piCompiler = new PiModelClient(() => lastCtx, {
      timeoutMs,
      cheapReasoning,
      mainReasoning,
      ...(process.env.VALISE_CHEAP_MODEL && { cheapModel: process.env.VALISE_CHEAP_MODEL }),
    });
    compiler = recording ? new RecordingClient(piCompiler, recording.dir) : piCompiler;
    idle?.stop();
    idle = new IdleTimer(idleS * 1000, () => {
      if (!db || !compiler) return;
      const p = idleCompile(db, compiler, { compileOptions, minTurns: idleMinTurns });
      if (p) background = p;
    });
    const s = await startSession(store(), { hostSessionId: ctx.sessionManager.getSessionId() }, { compiler, compileOptions });
    session = { session_id: s.session_id, profile: s.profile, snapshot_id: s.snapshot_id, profileItemIds: s.profileItemIds, handles: s.handles };
    currentBlock = undefined;
  });

  pi.on('before_agent_start', async (event, ctx) => {
    track(ctx);
    idle?.cancel();
    if (event.messageType !== 'user' || !session) return;
    const r = await turn(
      store(),
      {
        session_id: session.session_id,
        text: event.prompt,
        snapshot_id: session.snapshot_id,
        profileItemIds: session.profileItemIds,
        handles: session.handles,
        config,
      },
      { ...(compiler && { compiler }), compileOptions, compileEveryTurns },
    );
    // Rollover inside the turn: a new logical session with its own handles and frozen profile.
    session.session_id = r.session_id;
    session.handles = r.handles;
    if (r.profile) Object.assign(session, r.profile);
    if (r.background) background = r.background;
    currentBlock = r.rendered;
    // Static instructions and the frozen profile: unchanged sections keep the prompt cache.
    event.systemPromptOptions.sections['memory-guide'] = GUIDE_BODY;
    event.systemPromptOptions.sections['memory-profile'] = session.profile;
  });

  pi.on('context', async (event) => {
    if (!currentBlock) return;
    return {
      messages: [
        ...event.messages,
        { role: 'custom', customType: BLOCK_TYPE, content: currentBlock, display: false, timestamp: Date.now() },
      ],
    };
  });

  pi.on('agent_end', async (event, ctx) => {
    track(ctx);
    if (!session) return;
    let assistantText = '';
    const toolEvents: ToolEvent[] = [];
    const calls = new Map<string, { name: string; input: unknown }>();
    for (const m of event.messages as Array<Record<string, any>>) {
      if (m.role === 'assistant') {
        for (const c of m.content ?? []) {
          if (c.type === 'text') assistantText += c.text;
          if (c.type === 'toolCall') calls.set(c.id, { name: c.name, input: c.arguments });
        }
      } else if (m.role === 'toolResult') {
        const call = calls.get(m.toolCallId);
        const output = (m.content ?? []).filter((c: any) => c.type === 'text').map((c: any) => c.text).join('\n');
        toolEvents.push({ name: m.toolName ?? call?.name ?? 'unknown', input: call?.input, output, isError: !!m.isError });
      }
    }
    postTurn(store(), { session_id: session.session_id, assistantText, toolEvents });
    idle?.arm();
  });

  // Close and compile the open session, so tomorrow's start needs no catch-up. Bounded: on timeout the
  // compiler is closed (its call aborts, the failure is audited) and the next startSession compiles instead.
  pi.on('session_shutdown', async (_event, ctx) => {
    track(ctx);
    idle?.stop();
    idle = undefined;
    if (db && compiler && piCompiler) {
      const c = compiler;
      const store = db;
      const work = (async () => {
        await background;
        await endSession(store, {}, { compiler: c, compileOptions });
      })();
      await within(work, shutdownMs);
      // On timeout the call is aborted; the compile then fails, is audited, and must finish before the store closes.
      piCompiler.close();
      await within(work, 2_000);
    }
    db?.close();
    db = undefined;
    session = undefined;
    compiler = undefined;
    piCompiler = undefined;
    background = null;
    lastCtx = undefined;
  });

  // Viewer: /memory last | /memory turn <n>. TUI-only entries, never sent to the model.
  pi.registerEntryRenderer<ViewData>(VIEW_ENTRY, (entry, _opts, theme) => {
    const d = entry.data;
    const box = new Box(1, 1, (t) => theme.bg('customMessageBg', t));
    if (!d) return new Text(theme.fg('warning', '[memory] no data'), 0, 0);
    box.addChild(new Text(`${theme.fg('accent', `[memory] turn ${d.turn} · tick ${d.tick}`)}  trigger: ${d.trigger}`, 0, 0));
    box.addChild(new Text(d.rendered, 0, 0));
    return box;
  });

  pi.registerCommand('memory', {
    description: 'Show what ValiseMemo injected: /memory last | /memory turn <n>',
    handler: async (args, ctx) => {
      if (!session) return ctx.ui.notify('[memory] no session yet', 'warning');
      const views = sessionInjections(store(), session.session_id);
      const [cmd = 'last', n] = args.trim().split(/\s+/);
      const v = cmd === 'turn' ? views.find((x) => x.turn === Number(n)) : views.at(-1);
      if (!v) return ctx.ui.notify(`[memory] nothing for "${args.trim() || 'last'}" (${views.length} turns logged)`, 'warning');
      pi.appendEntry<ViewData>(VIEW_ENTRY, { turn: v.turn, tick: v.tick, trigger: v.trigger, rendered: v.rendered });
    },
  });
}

function num(v: string | undefined, dflt: number, zeroOk = false): number {
  const n = Number(v);
  return v && Number.isFinite(n) && (n > 0 || (zeroOk && n === 0)) ? n : dflt;
}

/** Waits for p, at most ms. Never rejects (endSession and background compiles never reject). */
async function within(p: Promise<unknown>, ms: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([p, new Promise((r) => (timer = setTimeout(r, ms)))]);
  clearTimeout(timer);
}


// ValiseMemo extension for Pi (@earendil-works/pi-coding-agent 1.5.2), on the valised daemon (RETIRE-1, docs/09).
// Pi is a host like Claude Code and Hermes: it records turns and shows context; the daemon recalls, and it compiles
// in the background through the route in valise.json (`valise setup`). Hook layout (docs/03 §3.5):
//   - session_start: session.open for Pi's session id (agent "pi");
//   - before_agent_start: turn.user (record the message; the daemon rolls over when due), then session.open again for
//     the profile of the logical session the turn landed in (a rollover freezes a new one). The guide and profile go
//     in a system-prompt section (unchanged text keeps the prompt cache). A message returned here would be persisted
//     and re-sent every turn, so the per-turn block is not returned here;
//   - context: append the current <memory now="…"> block as the last message (not persisted, once per call);
//   - agent_end: turn.assistant (assistant text and tool events);
//   - session_shutdown: session.close (returns at once; the daemon compiles in the background).
// Every call has a deadline. A failing daemon means no memory for that turn, never a blocked or failed Pi turn.
//
// Env: VALISE_STORE (or VALISE_DB; default ~/.valisememo/pi-lab.db). Privacy, compile route and budgets come from
// valise.json next to the store (`valise setup`, `agents.pi`).

import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { Box, Text } from '@earendil-works/pi-tui';
import { connectService, type ServiceClient } from '@valisememo/core/client';
import { sessionHandle } from '@valisememo/core/handle';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const AGENT = 'pi';
const VIEW_ENTRY = 'valisememo-injection';
const BLOCK_TYPE = 'valisememo-memory';
const SECTION = 'valisememo';
const CONNECT_MS = 2000;
const CALL_MS = 5000;

interface ViewData {
  turn: number;
  tick: number;
  trigger: string;
  rendered: string;
}

interface ToolEvent { name: string; input: unknown; output: string; isError: boolean }

/** The store this extension uses: VALISE_STORE, else VALISE_DB, else ~/.valisememo/pi-lab.db. */
export function storePath(env: NodeJS.ProcessEnv = process.env): string {
  return env.VALISE_STORE || env.VALISE_DB || join(homedir(), '.valisememo', 'pi-lab.db');
}

export default function valisememo(pi: ExtensionAPI, opts: { env?: NodeJS.ProcessEnv; warn?: (m: string) => void } = {}): void {
  const env = opts.env ?? process.env;
  const store = storePath(env);
  const warn = opts.warn ?? ((m: string) => console.warn(`[valisememo] ${m}`));
  let client: ServiceClient | undefined;
  let host: string | undefined;
  let profile = '';
  let currentBlock: string | undefined;
  let lastError: string | undefined;

  /** One daemon call; reconnects once after a dropped connection, and reopens once for a session it does not know. */
  async function call<T>(method: string, params: Record<string, unknown>): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      try {
        client ??= await connectService(store, { timeoutMs: CONNECT_MS, env });
        return await client.call<T>(method, params, CALL_MS);
      } catch (e) {
        const name = (e as Error)?.name;
        if (attempt === 0 && name === 'Disconnected') {
          client = undefined;
          continue;
        }
        if (attempt === 0 && name === 'UnknownSession' && host) {
          await open();
          continue;
        }
        throw e;
      }
    }
  }

  async function open(): Promise<void> {
    const r = await call<{ session_id: string; context: string }>('session.open', { agent: AGENT, host_session_id: host });
    profile = r.context;
  }

  /** A failure costs this turn its memory, never the turn. Each distinct failure is reported once. */
  function failed(step: string, e: unknown): void {
    const msg = `${step} failed: ${(e as Error)?.name ?? 'Error'}`;
    if (msg !== lastError) warn(msg);
    lastError = msg;
  }

  pi.on('session_start', async (_event, ctx) => {
    host = ctx.sessionManager.getSessionId();
    currentBlock = undefined;
    profile = '';
    try {
      await open();
    } catch (e) {
      failed('session.open', e);
    }
  });

  pi.on('before_agent_start', async (event) => {
    if (event.messageType !== 'user' || !host) return;
    currentBlock = undefined;
    try {
      const r = await call<{ context: string }>('turn.user', { session_id: sessionHandle(AGENT, host), text: event.prompt });
      currentBlock = r.context || undefined;
      await open();
    } catch (e) {
      failed('turn.user', e);
    }
    if (profile) event.systemPromptOptions.sections[SECTION] = profile;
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

  pi.on('agent_end', async (event) => {
    if (!host) return;
    let text = '';
    const toolEvents: ToolEvent[] = [];
    const calls = new Map<string, { name: string; input: unknown }>();
    for (const m of event.messages as Array<Record<string, any>>) {
      if (m.role === 'assistant') {
        for (const c of m.content ?? []) {
          if (c.type === 'text') text += c.text;
          if (c.type === 'toolCall') calls.set(c.id, { name: c.name, input: c.arguments });
        }
      } else if (m.role === 'toolResult') {
        const call = calls.get(m.toolCallId);
        const output = (m.content ?? []).filter((c: any) => c.type === 'text').map((c: any) => c.text).join('\n');
        toolEvents.push({ name: m.toolName ?? call?.name ?? 'unknown', input: call?.input, output, isError: !!m.isError });
      }
    }
    try {
      await call('turn.assistant', { session_id: sessionHandle(AGENT, host), text, tool_events: toolEvents });
    } catch (e) {
      failed('turn.assistant', e);
    }
  });

  pi.on('session_shutdown', async () => {
    if (host) {
      try {
        await call('session.close', { session_id: sessionHandle(AGENT, host), reason: 'host_close' });
      } catch (e) {
        failed('session.close', e);
      }
    }
    client?.close();
    client = undefined;
    host = undefined;
    profile = '';
    currentBlock = undefined;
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
      if (!host) return ctx.ui.notify('[memory] no session yet', 'warning');
      let views: ViewData[];
      try {
        views = await call<ViewData[]>('session.injections', { session_id: sessionHandle(AGENT, host) });
      } catch (e) {
        return ctx.ui.notify(`[memory] daemon unavailable (${(e as Error)?.name ?? 'Error'})`, 'warning');
      }
      const [cmd = 'last', n] = args.trim().split(/\s+/);
      const v = cmd === 'turn' ? views.find((x) => x.turn === Number(n)) : views.at(-1);
      if (!v) return ctx.ui.notify(`[memory] nothing for "${args.trim() || 'last'}" (${views.length} turns logged)`, 'warning');
      pi.appendEntry<ViewData>(VIEW_ENTRY, { turn: v.turn, tick: v.tick, trigger: v.trigger, rendered: v.rendered });
    },
  });
}

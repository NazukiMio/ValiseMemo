// One script for every Claude Code hook event (docs/09 §9.2 table). A thin client of valised: it reads the hook
// JSON on stdin, makes one or two calls, and prints additionalContext. Whatever goes wrong, it exits 0 with no
// output, so memory never blocks the user's turn. Timing (no content) goes to hook-timing.ndjson next to the store.
import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { core, storePath } from './core.mjs';

const AGENT = 'claude-code';
const CONNECT_MS = Number(process.env.VALISE_HOOK_CONNECT_MS ?? 2500);
const CALL_MS = Number(process.env.VALISE_HOOK_CALL_MS ?? 2000);
const CONTEXT_EVENTS = new Set(['SessionStart', 'UserPromptSubmit', 'PreToolUse']);
const TASK_NOTIFICATION = /^<(?:task-notification|subagent-notification)\b/i;

function skipReason(input, env = process.env) {
  if (env.VALISE_ALLOW_HEADLESS !== '1') {
    if (env.CI === 'true' || env.CI === '1' || env.GITHUB_ACTIONS === 'true') return 'ci';
    if (env.CLAUDE_CODE_ENTRYPOINT === 'sdk-cli' || env.CLAUDE_CODE_SESSION_ATTENDED === '0') return 'headless';
    if (env.CONDUCTOR_WORKSPACE_ID || env.CONDUCTOR_SESSION_ID || env.VK_WORKSPACE_ID) return 'orchestrator';
  }
  if (input.is_subagent === true || (typeof input.agent_id === 'string' && input.agent_id.trim() !== '')) return 'subagent';
  if (input.hook_event_name === 'UserPromptSubmit' && TASK_NOTIFICATION.test(String(input.prompt ?? '').trimStart())) {
    return 'task_notification';
  }
  return null;
}

async function readStdin(limitMs = 2000) {
  const chunks = [];
  const timer = setTimeout(() => process.stdin.destroy(), limitMs);
  for await (const c of process.stdin) chunks.push(c);
  clearTimeout(timer);
  return Buffer.concat(chunks).toString('utf8');
}

async function run(input, store) {
  const event = input.hook_event_name;
  const host = String(input.session_id ?? '');
  if (!host) return { context: '' };
  const [{ connectService }, { sessionHandle }, { findHostPid }] = await Promise.all([
    core('client'), core('handle'), core('host-pid'),
  ]);
  const client = await connectService(store, { timeoutMs: CONNECT_MS });
  try {
    const hostPid = findHostPid();
    const bind = client.call('bind', { agent: AGENT, pid: hostPid.pid, host_session_id: host }, CALL_MS).catch(() => {});
    const handle = sessionHandle(AGENT, host);
    const open = () => client.call('session.open', { agent: AGENT, host_session_id: host, suppress_care: true }, CALL_MS);
    const withSession = async (fn) => {
      try {
        return await fn();
      } catch (e) {
        if (e?.name !== 'UnknownSession') throw e;
        await open(); // SessionStart was missed (daemon down then): open now and retry once
        return fn();
      }
    };
    let result = { context: '' };
    switch (event) {
      case 'SessionStart':
        result = await open();
        break;
      case 'UserPromptSubmit':
        result = await withSession(() => client.call('turn.user', {
          session_id: handle,
          text: String(input.prompt ?? ''),
          dedupe_session: true,
          // AG-3 round 3: a Claude Code session is one-to-one with its user.
          occasion: 'dm',
        }, CALL_MS));
        break;
      case 'PreToolUse':
        result = await client.call('turn.tool', { session_id: handle, tool_name: String(input.tool_name ?? ''), tool_input: input.tool_input ?? {} }, CALL_MS);
        break;
      case 'PostToolUseFailure':
        await withSession(() => client.call('turn.assistant', {
          session_id: handle,
          text: '',
          tool_events: [{
            name: String(input.tool_name ?? 'tool'),
            input: input.tool_input ?? {},
            output: typeof input.error === 'string' ? input.error : JSON.stringify(input.error ?? input.tool_response ?? ''),
            isError: true,
          }],
        }, CALL_MS)).catch(() => {});
        break;
      case 'Stop':
        if (typeof input.last_assistant_message === 'string' && input.last_assistant_message.trim()) {
          await client.call('turn.assistant', { session_id: handle, text: input.last_assistant_message }, CALL_MS).catch((e) => {
            if (e?.name !== 'UnknownSession') throw e;
          });
        }
        break;
      case 'PreCompact':
        await client.call('compile.kick', { session_id: handle }, CALL_MS);
        break;
      case 'SessionEnd':
        await client.call('session.close', { session_id: handle, reason: String(input.reason ?? 'other') }, CALL_MS);
        break;
      default:
        break;
    }
    await bind;
    return { context: typeof result?.context === 'string' ? result.context : '', binding: hostPid.matched ? 'claude' : 'parent' };
  } finally {
    client.close();
  }
}

function log(store, entry) {
  try {
    const file = join(dirname(store), 'hook-timing.ndjson');
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    appendFileSync(file, JSON.stringify(entry) + '\n', { mode: 0o600 });
  } catch {
    // timing is best effort
  }
}

const t0 = performance.now();
let event = 'unknown';
let store = null;
let out = '';
let ok = false;
let error;
let binding;
let skipped;
try {
  const input = JSON.parse(await readStdin());
  event = String(input.hook_event_name ?? 'unknown');
  store = storePath();
  skipped = skipReason(input);
  if (skipped) {
    ok = true;
  } else if (store) {
    const r = await run(input, store);
    binding = r.binding;
    ok = true;
    if (r.context && CONTEXT_EVENTS.has(event)) {
      out = JSON.stringify({ hookSpecificOutput: { hookEventName: event, additionalContext: r.context } });
    }
  }
} catch (e) {
  error = e?.name ?? 'Error';
}
if (store) log(store, { ts: Date.now(), event, ms: Math.round(performance.now() - t0), ok, ...(skipped && { skipped }), ...(error && { error }), chars: out ? JSON.parse(out).hookSpecificOutput.additionalContext.length : 0, ...(binding && { binding }) });
if (out) process.stdout.write(out);
process.exit(0);

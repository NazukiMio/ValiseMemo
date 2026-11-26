// stdio MCP server (docs/09 §9.3): three tools only, each a thin call to the store's daemon. Newline-delimited
// JSON-RPC 2.0, as the MCP stdio transport specifies. One server process per host session; it finds its session
// through the host pid the hooks registered (fallback: the agent's most recently active session).

import { createInterface } from 'node:readline';
import { callService, type ConnectOptions } from './client.ts';
import { findHostPid } from './host-pid.ts';

export const MCP_TOOLS = [
  {
    name: 'memory_search',
    description: 'Search the user\'s long-term memory when the injected <memory> block does not cover what you need. Returns short entries with #handles.',
    inputSchema: { type: 'object', properties: { query: { type: 'string', description: 'What to look for, in the user\'s words.' } }, required: ['query'] },
  },
  {
    name: 'memory_remember',
    description: 'Save a memory only when the user explicitly asks you to remember something in their current message. Pass the exact thing to remember, in the user\'s words.',
    inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
  },
  {
    name: 'memory_forget',
    description: 'Forget a memory only when the user asks you to in their message. By default it goes at once to the user\'s notebook, which only they can open. When the user asks to delete it for good (or forgetting deletes in their settings), the first call returns a preview and a confirmation_id: show the preview, and call again with confirmation_id only after the user confirms in a new message.',
    inputSchema: {
      type: 'object',
      properties: { item_id: { type: 'string', description: 'A #handle from <memory> or memory_search, or an item id.' }, confirmation_id: { type: 'string' } },
      required: ['item_id'],
    },
  },
] as const;

export interface McpOptions {
  store: string;
  agent?: string;
  input?: NodeJS.ReadableStream;
  output?: NodeJS.WritableStream;
  connect?: ConnectOptions;
  /** Host pid override (tests); default: the nearest `claude` ancestor. */
  hostPid?: number;
}

type Rpc = { jsonrpc?: string; id?: string | number | null; method?: string; params?: Record<string, unknown> };

export async function runMcpServer(opts: McpOptions): Promise<void> {
  const out = opts.output ?? process.stdout;
  const agent = opts.agent ?? 'claude-code';
  let hostPid = opts.hostPid;
  const pid = () => (hostPid ??= findHostPid().pid);
  const send = (msg: unknown): void => { out.write(JSON.stringify(msg) + "\n"); };
  const call = (method: string, params: Record<string, unknown>) =>
    callService<Record<string, unknown>>(opts.store, method, { agent, pid: pid(), ...params }, { timeoutMs: 5000, ...opts.connect });

  const tool = async (name: string, args: Record<string, unknown>) => {
    switch (name) {
      case 'memory_search': return call('mcp.search', { query: String(args.query ?? '') });
      case 'memory_remember': return call('mcp.remember', { text: String(args.text ?? '') });
      case 'memory_forget': return call('mcp.forget', { item_id: String(args.item_id ?? ''), ...(args.confirmation_id ? { confirmation_id: String(args.confirmation_id) } : {}) });
      default: throw Object.assign(new Error(`unknown tool ${name}`), { code: -32602 });
    }
  };

  const handle = async (m: Rpc): Promise<void> => {
    if (m.id === undefined || m.id === null) return; // notifications (initialized, cancelled) need no answer
    try {
      switch (m.method) {
        case 'initialize':
          return send({ jsonrpc: '2.0', id: m.id, result: {
            protocolVersion: typeof m.params?.protocolVersion === 'string' ? m.params.protocolVersion : '2025-06-18',
            capabilities: { tools: {} },
            serverInfo: { name: 'valisememo', version: '0.0.0' },
          } });
        case 'ping':
          return send({ jsonrpc: '2.0', id: m.id, result: {} });
        case 'tools/list':
          return send({ jsonrpc: '2.0', id: m.id, result: { tools: MCP_TOOLS } });
        case 'tools/call': {
          const name = String(m.params?.name ?? '');
          if (!MCP_TOOLS.some((t) => t.name === name)) {
            return send({ jsonrpc: '2.0', id: m.id, error: { code: -32602, message: `unknown tool ${name}` } });
          }
          try {
            const result = await tool(name, (m.params?.arguments ?? {}) as Record<string, unknown>);
            return send({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: JSON.stringify(result) }] } });
          } catch (e) {
            const why = e instanceof Error ? e.name : 'Error';
            return send({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: JSON.stringify({ status: 'unavailable', error: why }) }], isError: true } });
          }
        }
        default:
          return send({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'method not found' } });
      }
    } catch {
      send({ jsonrpc: '2.0', id: m.id, error: { code: -32603, message: 'internal error' } });
    }
  };

  const rl = createInterface({ input: opts.input ?? process.stdin, crlfDelay: Infinity });
  const inflight = new Set<Promise<void>>();
  for await (const line of rl) {
    if (!line.trim()) continue;
    let msg: Rpc;
    try {
      msg = JSON.parse(line);
    } catch {
      send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } });
      continue;
    }
    const p = handle(msg).finally(() => inflight.delete(p));
    inflight.add(p);
  }
  await Promise.all(inflight);
}

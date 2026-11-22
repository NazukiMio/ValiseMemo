// stdio MCP server for one Claude Code session: memory_search, memory_remember, memory_forget (docs/09 §9.3).
import { core, storePath } from './core.mjs';

const store = storePath();
if (!store) {
  process.stderr.write('valisememo MCP: set VALISE_STORE or run inside a Claude Code plugin (CLAUDE_PLUGIN_DATA)\n');
  process.exit(1);
}
const { runMcpServer } = await core('service/mcp.ts');
await runMcpServer({ store, agent: 'claude-code' });

#!/usr/bin/env -S node --no-warnings
// `valise` command. Store commands (inspect / forget / export / tier / approve / privacy / status / setup) and
// `valise mcp` run in core;
// `valise hermes ...` is handed to the @valisememo/hermes package when it is installed.
const HERMES_USAGE = `Hermes:
  hermes init --profile-dir <dir>     create a new Hermes trial profile with the ValiseMemo plugin linked
  hermes bind --profile-dir <dir> --entry <id> ...   rebind the profile's store to these entry points
Service:
  service-info --store <path>         socket, build and daemon entry for a host that reaches valised itself
`;

// `valise ... | head` closes the pipe early: drop further output instead of throwing EPIPE, and keep the
// command's own exit code (an aborted forget still exits 1).
process.stdout.on('error', (e) => {
  if (e?.code !== 'EPIPE' && e?.code !== 'ERR_STREAM_DESTROYED') throw e;
});

const argv = process.argv.slice(2);

if (argv[0] === 'hermes') {
  let hermes;
  try {
    hermes = await import('@valisememo/hermes/init.ts');
  } catch (e) {
    if (e?.code !== 'ERR_MODULE_NOT_FOUND' && e?.code !== 'ERR_PACKAGE_PATH_NOT_EXPORTED') throw e;
    process.stderr.write('valise hermes: the @valisememo/hermes package is not installed\n');
    process.exit(1);
  }
  process.exitCode = await hermes.runHermesCli(argv.slice(1));
} else if (argv[0] === 'mcp') {
  // stdio MCP server for one host session: valise mcp [--store <path>] [--agent <name>]
  const { parseArgs } = await import('node:util');
  const { join, resolve } = await import('node:path');
  const { values } = parseArgs({ args: argv.slice(1), options: { store: { type: 'string' }, agent: { type: 'string' } } });
  const store = values.store ?? process.env.VALISE_STORE ?? (process.env.CLAUDE_PLUGIN_DATA && join(process.env.CLAUDE_PLUGIN_DATA, 'memory.db'));
  if (!store) {
    process.stderr.write('valise mcp: --store <path> (or VALISE_STORE) is required\n');
    process.exit(1);
  }
  const { runMcpServer } = await import('../src/service/mcp.ts');
  await runMcpServer({ store: resolve(store), agent: values.agent ?? 'claude-code' });
} else if (argv[0] === 'service-info') {
  // HERMES-V2: what a non-Node host needs to reach valised itself (one call at plugin start; no store access).
  // valise service-info --store <path>  ->  {"socket", "build", "daemon_entry", "log", "protocol"}
  const { parseArgs } = await import('node:util');
  const { resolve } = await import('node:path');
  const { values } = parseArgs({ args: argv.slice(1), options: { store: { type: 'string' } } });
  const store = values.store ?? process.env.VALISE_STORE;
  if (!store) {
    process.stderr.write('valise service-info: --store <path> (or VALISE_STORE) is required\n');
    process.exit(1);
  }
  const paths = await import('../src/service/paths.ts');
  const { PROTOCOL } = await import('../src/service/daemon.ts');
  process.stdout.write(JSON.stringify({
    socket: paths.socketPathFor(resolve(store)), build: paths.serviceBuildId(), daemon_entry: paths.DAEMON_ENTRY,
    log: paths.daemonLogPathFor(resolve(store)), protocol: PROTOCOL,
  }) + '\n');
} else if (argv.length === 1 && (argv[0] === '--help' || argv[0] === '-h')) {
  const { USAGE } = await import('../src/control/cli.ts');
  process.stdout.write(`${USAGE}\n${HERMES_USAGE}`);
} else {
  await import('../src/control/valise.ts'); // reads process.argv and sets the exit code
}

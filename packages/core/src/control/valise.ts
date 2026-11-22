// Control-plane CLI entry (inspect / forget / export).
// Installed as the `valise` bin (packages/core/bin/valise.mjs). Or from the repo root:
//   node --experimental-sqlite --no-warnings packages/core/src/control/valise.ts --db <path> <command>
import { runCli } from './cli.ts';

process.exitCode = await runCli(process.argv.slice(2));
// `setup` reads stdin line by line; let the process end once the command is done.
process.stdin.destroy();

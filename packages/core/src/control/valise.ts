// Control-plane CLI entry (inspect / forget / export).
// Run from the repo root:
//   node --experimental-sqlite --no-warnings packages/core/src/control/valise.ts --db <path> <command>
import { runCli } from './cli.ts';

process.exitCode = await runCli(process.argv.slice(2));

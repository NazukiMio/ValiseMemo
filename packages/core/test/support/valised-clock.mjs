#!/usr/bin/env -S node --experimental-sqlite --no-warnings
// Test-only daemon entry with a shifted clock (not shipped: `test/` is outside core's `files`).
//   node --experimental-sqlite test/support/valised-clock.mjs --store <path> --clock-offset <seconds>
// Start it before the first hook call; clients then connect to it instead of spawning bin/valised.mjs.
import { parseArgs } from 'node:util';
import { resolve } from 'node:path';

const { values } = parseArgs({ options: { store: { type: 'string' }, 'clock-offset': { type: 'string' } } });
if (!values.store || !values['clock-offset']) {
  process.stderr.write('valised-clock: --store <path> and --clock-offset <seconds> are required\n');
  process.exit(1);
}
const { startDaemon } = await import('../../src/service/daemon.ts');
const daemon = await startDaemon({ store: resolve(values.store), clockOffsetSeconds: Number(values['clock-offset']), onExit: () => process.exit(0) });
if (!daemon) process.exit(0);
for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(sig, () => void daemon.close());

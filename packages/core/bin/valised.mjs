#!/usr/bin/env -S node --experimental-sqlite --no-warnings
// valised: the ValiseMemo service daemon for one store (docs/09 §9.2). Clients start it on demand:
//   valised --store <path/to/memory.db>
import { parseArgs } from 'node:util';
import { resolve } from 'node:path';

const { values } = parseArgs({ options: { store: { type: 'string' } } });
const store = values.store ?? process.env.VALISE_STORE;
if (!store) {
  process.stderr.write('valised: --store <path> is required\n');
  process.exit(1);
}
const { startDaemon } = await import('../src/service/daemon.ts');
const daemon = await startDaemon({ store: resolve(store), onExit: () => process.exit(0) });
if (!daemon) process.exit(0); // another daemon already owns this store
for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(sig, () => void daemon.close());

// HERMES-V2: what `valise service-info` prints, from inside the plugin directory, so the Python side needs only
// `node`. node service-info.mjs --store <path>  ->  {"socket", "build", "daemon_entry", "log", "protocol"}
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { DAEMON_ENTRY, daemonLogPathFor, serviceBuildId, socketPathFor } from '@valisememo/core/paths';
import { PROTOCOL } from '@valisememo/core/daemon';

const { values } = parseArgs({ args: process.argv.slice(2), options: { store: { type: 'string' } } });
if (!values.store) {
  process.stderr.write('service-info: --store <path> is required\n');
  process.exit(1);
}
const store = resolve(values.store);
process.stdout.write(JSON.stringify({
  socket: socketPathFor(store), build: serviceBuildId(), daemon_entry: DAEMON_ENTRY, log: daemonLogPathFor(store), protocol: PROTOCOL,
}) + '\n');

// Finds @valisememo/core for the hook and MCP scripts: the workspace dependency, else VALISE_CORE_DIR, else the
// directory of the `valise` command on PATH (npm link / npm install -g of packages/core).
import { existsSync, realpathSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

function coreDir() {
  if (process.env.VALISE_CORE_DIR) return process.env.VALISE_CORE_DIR;
  try {
    return dirname(dirname(dirname(new URL(import.meta.resolve('@valisememo/core/src/service/client.ts')).pathname)));
  } catch {
    // not installed next to the plugin
  }
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    const bin = join(dir, 'valise');
    if (existsSync(bin)) return dirname(dirname(realpathSync(bin)));
  }
  throw new Error('CoreNotFound');
}

/** Imports a module from core's src/ by relative path, e.g. "service/client.ts". */
export async function core(path) {
  const file = join(coreDir(), 'src', path);
  if (!existsSync(file)) throw new Error('CoreNotFound');
  return import(pathToFileURL(file).href);
}

/** The store this plugin uses: VALISE_STORE, else <plugin data>/memory.db. */
export function storePath(env = process.env) {
  if (env.VALISE_STORE) return env.VALISE_STORE;
  if (env.CLAUDE_PLUGIN_DATA) return join(env.CLAUDE_PLUGIN_DATA, 'memory.db');
  return null;
}

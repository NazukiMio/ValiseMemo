// Finds @valisememo/core for the hook and MCP scripts: VALISE_CORE_DIR, else the workspace dependency, else the
// directory of the `valise` command on PATH (npm link / npm install -g of packages/core).
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

/** core's directory from the PATH install: the directory above the `valise` command (npm link / npm install -g). */
function pathCoreDir() {
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    const bin = join(dir, 'valise');
    if (existsSync(bin)) return dirname(dirname(realpathSync(bin)));
  }
  throw new Error('CoreNotFound');
}

/** One `./<name>` entry of the exports map in `<dir>/package.json`. */
function importFromDir(dir, name) {
  let entry;
  try {
    entry = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).exports?.[`./${name}`];
  } catch {
    throw new Error('CoreNotFound');
  }
  const file = typeof entry === 'string' ? join(dir, entry) : null;
  if (!file || !existsSync(file)) throw new Error('CoreNotFound');
  return import(pathToFileURL(file).href);
}

/**
 * Imports one of core's named exports, e.g. "client" for `@valisememo/core/client`: VALISE_CORE_DIR when set, else the
 * workspace dependency, else the core next to `valise` on PATH. Outside the package resolver the entry is read from
 * that directory's package.json exports map (RETIRE-1: core has no deep `src/*` export).
 */
export async function core(name) {
  if (process.env.VALISE_CORE_DIR) return importFromDir(process.env.VALISE_CORE_DIR, name);
  try {
    return await import(`@valisememo/core/${name}`);
  } catch (e) {
    // Fall back only when the package itself is missing or too old, never for an error inside core.
    const missing = e?.code === 'ERR_MODULE_NOT_FOUND' && String(e.message).includes("'@valisememo/core'");
    if (!missing && e?.code !== 'ERR_PACKAGE_PATH_NOT_EXPORTED') throw e;
  }
  return importFromDir(pathCoreDir(), name);
}

/** The store this plugin uses: VALISE_STORE, else <plugin data>/memory.db. */
export function storePath(env = process.env) {
  if (env.VALISE_STORE) return env.VALISE_STORE;
  if (env.CLAUDE_PLUGIN_DATA) return join(env.CLAUDE_PLUGIN_DATA, 'memory.db');
  return null;
}

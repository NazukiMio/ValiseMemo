// `valise hermes ...`: set up and bind an isolated Hermes trial profile.
//   init --profile-dir <dir>   <dir>/config.yaml from profile-overlay.yaml (mode 600), <dir>/plugins/valisememo linked
//                              to this package, and <dir>/valisememo/valise.json (the service settings, mode 600).
//                              It writes only inside <dir> and refuses a directory that already has content.
//   bind (--profile-dir <dir> | --store <path>) --entry <id> ...
//                              rebinds the store to these entry points on purpose (the owner lock: a store keeps the
//                              first entry list it saw and refuses a host whose list differs).

import { closeSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, symlinkSync, writeSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { MemoryService } from '@valisememo/core/api';
import { openStore } from '@valisememo/core/store';

export const PLUGIN_DIR = fileURLToPath(new URL('./', import.meta.url)).replace(/\/$/, '');
const TEMPLATE = join(PLUGIN_DIR, 'profile-overlay.yaml');

/** The service settings a new profile starts with: compile off until a route is set, Hermes on a cloud model. */
export const DEFAULT_SERVICE_CONFIG = {
  agents: { hermes: { model_location: 'cloud' } },
};

export const HERMES_USAGE = `Usage: valise hermes init --profile-dir <dir>
       valise hermes bind (--profile-dir <dir> | --store <path>) --entry <id> [--entry <id>]

init  creates <dir>/config.yaml from the ValiseMemo profile template, <dir>/valisememo/valise.json (service
      settings: compile route, privacy, budgets, embedding, timezone) and links <dir>/plugins/valisememo to
      ${PLUGIN_DIR}. <dir> must be new or empty. Nothing outside <dir> is read or written.
bind  rebinds the store to these entry points (telegram:<chat_id>:<user_id>, cli), e.g. after changing the
      Telegram ids in config.yaml. The default store is <dir>/valisememo/memory.db.
`;

function writeNew(path: string, text: string): void {
  const fd = openSync(path, 'wx', 0o600);
  try {
    writeSync(fd, text);
  } finally {
    closeSync(fd);
  }
}

/** Creates the trial profile and returns the path of the written config.yaml. */
export function initProfile(profileDir: string): string {
  const profile = resolve(profileDir);
  let st;
  try {
    st = lstatSync(profile);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
  }
  if (st && (st.isSymbolicLink() || !st.isDirectory() || readdirSync(profile).length > 0)) {
    throw new Error(`choose a new or empty profile directory: ${profile} already has content`);
  }
  mkdirSync(profile, { recursive: true, mode: 0o700 });
  mkdirSync(join(profile, 'plugins'), { mode: 0o700 });
  symlinkSync(PLUGIN_DIR, join(profile, 'plugins', 'valisememo'), 'dir');
  mkdirSync(join(profile, 'valisememo'), { mode: 0o700 });
  writeNew(join(profile, 'valisememo', 'valise.json'), JSON.stringify(DEFAULT_SERVICE_CONFIG, null, 2) + '\n');
  const config = join(profile, 'config.yaml');
  writeNew(config, readFileSync(TEMPLATE, 'utf8'));
  return config;
}

/** Rebinds the store's Hermes entry list (audited as host_entries_set). Returns the bound, sorted list. */
export function bindEntries(store: string, entries: string[]): string[] {
  for (const e of entries) {
    if (e !== 'cli' && !/^telegram:\d+:\d+$/.test(e)) throw new Error(`not an entry id: ${e} (use telegram:<chat_id>:<user_id> or cli)`);
  }
  const db = openStore(resolve(store));
  try {
    return new MemoryService(db).setEntries('hermes', entries).entries;
  } finally {
    db.close();
  }
}

export async function runHermesCli(argv: string[]): Promise<number> {
  const out = (s: string) => process.stdout.write(s.endsWith('\n') ? s : `${s}\n`);
  const err = (s: string) => process.stderr.write(s.endsWith('\n') ? s : `${s}\n`);
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        'profile-dir': { type: 'string' }, store: { type: 'string' }, entry: { type: 'string', multiple: true },
        help: { type: 'boolean', short: 'h' },
      },
    });
  } catch (e) {
    err(`valise hermes: ${(e as Error).message}`);
    err(HERMES_USAGE);
    return 1;
  }
  const { values, positionals } = parsed;
  if (values.help) {
    out(HERMES_USAGE);
    return 0;
  }
  if (positionals[0] === 'init' && positionals.length === 1 && values['profile-dir']) {
    try {
      out(`wrote ${initProfile(values['profile-dir'])}`);
      return 0;
    } catch (e) {
      err(`valise hermes init: ${(e as Error).message}`);
      return 1;
    }
  }
  if (positionals[0] === 'bind' && positionals.length === 1 && values.entry?.length && (values.store || values['profile-dir'])) {
    const store = values.store ?? join(values['profile-dir']!, 'valisememo', 'memory.db');
    try {
      out(`bound ${resolve(store)} to ${bindEntries(store, values.entry).join(', ')}`);
      return 0;
    } catch (e) {
      err(`valise hermes bind: ${(e as Error).message}`);
      return 1;
    }
  }
  err(HERMES_USAGE);
  return 1;
}

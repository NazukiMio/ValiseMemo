// `valise hermes init --profile-dir <dir>`: creates a new, isolated Hermes trial profile.
// Same result as `trial.py init`: <dir>/config.yaml from profile-overlay.yaml (mode 600) and
// <dir>/plugins/valisememo linked to this package directory. It writes only inside <dir> and refuses a
// directory that already has content (an existing config is never merged or overwritten).

import { closeSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, symlinkSync, writeSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

export const PLUGIN_DIR = fileURLToPath(new URL('./', import.meta.url)).replace(/\/$/, '');
const TEMPLATE = join(PLUGIN_DIR, 'profile-overlay.yaml');

export const HERMES_USAGE = `Usage: valise hermes init --profile-dir <dir>

Creates <dir>/config.yaml from the ValiseMemo profile template and links <dir>/plugins/valisememo to
${PLUGIN_DIR}. <dir> must be new or empty. Nothing outside <dir> is read or written.
`;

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
  const config = join(profile, 'config.yaml');
  const fd = openSync(config, 'wx', 0o600);
  try {
    writeSync(fd, readFileSync(TEMPLATE, 'utf8'));
  } finally {
    closeSync(fd);
  }
  return config;
}

export async function runHermesCli(argv: string[]): Promise<number> {
  const out = (s: string) => process.stdout.write(s.endsWith('\n') ? s : `${s}\n`);
  const err = (s: string) => process.stderr.write(s.endsWith('\n') ? s : `${s}\n`);
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: { 'profile-dir': { type: 'string' }, help: { type: 'boolean', short: 'h' } },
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
  if (positionals[0] !== 'init' || positionals.length !== 1 || !values['profile-dir']) {
    err(HERMES_USAGE);
    return 1;
  }
  try {
    out(`wrote ${initProfile(values['profile-dir'])}`);
    return 0;
  } catch (e) {
    err(`valise hermes init: ${(e as Error).message}`);
    return 1;
  }
}

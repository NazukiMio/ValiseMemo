// Where a store's daemon listens and locks (docs/09 §9.2). One daemon per store file.

import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** macOS caps sun_path at 104 bytes (Linux 108); keep a margin. */
const MAX_SOCKET_BYTES = 100;

export function storeKey(store: string): string {
  return createHash('sha1').update(resolve(store)).digest('hex').slice(0, 12);
}

/** Directory for sockets that do not fit next to the store: per user, owner-only. */
export function fallbackSocketDir(): string {
  const uid = typeof process.getuid === 'function' ? process.getuid() : 'u';
  return join(tmpdir(), `valised-${uid}`);
}

/**
 * Where the socket goes, in order: next to the store; `~/.valisememo/run` (inside the user's home, so no other user
 * can create it first); the per-user temp directory. The first path that fits the platform's socket length wins.
 * Only HOME and TMPDIR are read, which every host passes to the daemon, so client and daemon agree on the path.
 */
export function socketPathFor(store: string): string {
  if (process.platform === 'win32') return `\\\\.\\pipe\\valised-${storeKey(store)}`;
  const near = `${resolve(store)}.sock`;
  if (Buffer.byteLength(near) <= MAX_SOCKET_BYTES) return near;
  const name = `${storeKey(store)}.sock`;
  const candidates = [join(homedir(), '.valisememo', 'run', name), join(fallbackSocketDir(), name)];
  return candidates.find((p) => Buffer.byteLength(p) <= MAX_SOCKET_BYTES) ?? candidates[candidates.length - 1]!;
}

/** Why a socket directory is unsafe to listen in, or null: it must be a real directory, ours, and closed to others. */
export function socketDirProblem(dir: string): string | null {
  let st;
  try {
    st = lstatSync(dir);
  } catch {
    return null; // missing: ensureSocketDir creates it 0700
  }
  if (st.isSymbolicLink()) return `${dir} is a symbolic link`;
  if (!st.isDirectory()) return `${dir} is not a directory`;
  if (typeof process.getuid === 'function' && st.uid !== process.getuid()) return `${dir} belongs to another user`;
  return null;
}

/** A shared fallback directory (not next to the store) must also be closed to group and others. */
function isSharedDir(dir: string): boolean {
  return dir === fallbackSocketDir() || dir === join(homedir(), '.valisememo', 'run');
}

/** Creates the socket directory 0700 if missing; refuses one that another user could have created or can write. */
export function ensureSocketDir(dir: string): void {
  const problem = socketDirProblem(dir);
  if (problem) throw new Error(`unsafe socket directory: ${problem}`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (isSharedDir(dir) && (lstatSync(dir).mode & 0o077) !== 0) {
    throw new Error(`unsafe socket directory: ${dir} is open to other users (chmod 700 it)`);
  }
}

export function lockPathFor(store: string): string {
  return `${resolve(store)}.valised.lock`;
}

export function daemonLogPathFor(store: string): string {
  return join(dirname(resolve(store)), 'valised.log');
}

/** The daemon entry script, next to this package's bin. */
export const DAEMON_ENTRY = fileURLToPath(new URL('../../bin/valised.mjs', import.meta.url));

/**
 * Build id of the service code: a hash of src/service/*.ts and the core version. A client whose build id differs
 * from a running daemon's (the plugin was upgraded) asks it to exit and starts a fresh one.
 */
export function serviceBuildId(): string {
  const dir = dirname(fileURLToPath(import.meta.url));
  const h = createHash('sha1');
  for (const f of readdirSync(dir).filter((f) => f.endsWith('.ts')).sort()) {
    h.update(f);
    h.update(readFileSync(join(dir, f)));
  }
  h.update(String((JSON.parse(readFileSync(join(dir, '..', '..', 'package.json'), 'utf8')) as { version?: string }).version));
  return h.digest('hex').slice(0, 12);
}

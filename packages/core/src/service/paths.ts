// Where a store's daemon listens and locks (docs/09 §9.2). One daemon per store file.

import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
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

export function socketPathFor(store: string): string {
  if (process.platform === 'win32') return `\\\\.\\pipe\\valised-${storeKey(store)}`;
  const near = `${resolve(store)}.sock`;
  if (Buffer.byteLength(near) <= MAX_SOCKET_BYTES) return near;
  return join(fallbackSocketDir(), `${storeKey(store)}.sock`);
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

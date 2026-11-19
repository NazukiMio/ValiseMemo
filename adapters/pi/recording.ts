import { lstatSync, realpathSync, type Stats } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { COMPILE_TASKS, RecordingRefused } from '../../packages/core/src/compile/model.ts';

/** Limits Pi recording to the dedicated, explicitly asserted synthetic smoke store. */
export function compileRecordingPaths(env: NodeJS.ProcessEnv): { db: string; dir: string } | undefined {
  if (!env.VALISE_RECORD_DIR) return;
  if (env.VALISE_RECORD_SYNTHETIC !== '1' || !env.VALISE_DB) {
    throw new RecordingRefused('Pi compile recording requires VALISE_RECORD_SYNTHETIC=1 and an explicit VALISE_DB.');
  }

  const db = resolve(env.VALISE_DB);
  const dir = resolve(env.VALISE_RECORD_DIR);
  const root = dirname(db);
  const uid = userInfo().uid;
  const stat = (path: string) => lstatSync(path, { throwIfNoEntry: false });
  const privateDir = (entry: Stats | undefined) => entry?.isDirectory() && entry.uid === uid && (entry.mode & 0o7777) === 0o700;
  try {
    const temp = realpathSync(tmpdir());
    if (db === join(root, 'memory.db') && dir === join(root, 'compile-recordings') &&
        /^valise-smoke-.+$/.test(basename(root)) && realpathSync(dirname(root)) === temp) {
      const canonical = join(temp, basename(root));
      if (privateDir(stat(canonical))) {
        const canonicalDb = join(canonical, 'memory.db');
        const canonicalDir = join(canonical, 'compile-recordings');
        const safeDbFiles = ['', '-wal', '-shm', '-journal'].every((suffix) => {
          const entry = stat(canonicalDb + suffix);
          return !entry || (entry.isFile() && entry.uid === uid && entry.nlink === 1);
        });
        const safeOutput = [canonicalDir, ...COMPILE_TASKS.map((task) => join(canonicalDir, task))].every((path) => {
          const entry = stat(path);
          return !entry || privateDir(entry);
        });
        if (safeDbFiles && safeOutput) return { db: canonicalDb, dir: canonicalDir };
      }
    }
  } catch {
    throw new RecordingRefused('Pi compile recording could not verify the synthetic smoke paths.');
  }
  throw new RecordingRefused('Pi compile recording requires memory.db and compile-recordings in a private, owned valise-smoke-* directory directly under the system temporary directory.');
}

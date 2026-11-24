// Compile watermark (ARCH-1, moved from compile.ts): the rowid up to which records have been compiled. Shared by
// the batch path (compile/experience.ts, compile/use.ts) and the v1 compile used by Pi (hooks.ts).
// Deleting records clamps the watermark (store/forget.ts) because SQLite can reuse the highest rowid.

import { type Db, getFlag } from '../store/db.ts';

export const WATERMARK = 'compiled_through_rowid';

export function compiledThrough(db: Db): number {
  return Number(getFlag(db, WATERMARK) ?? 0);
}

/** User messages recorded after the watermark (for the compile_every_turns trigger). */
export function uncompiledUserTurns(db: Db): number {
  return (db.prepare("SELECT count(*) n FROM records WHERE rowid > ? AND source = 'user'").get(compiledThrough(db)) as { n: number }).n;
}

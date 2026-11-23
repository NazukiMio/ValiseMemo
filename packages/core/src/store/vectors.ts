// Persistent item vectors (docs/09 vector tables): `embed_models` names the active model; each model's vectors live
// in `item_vec_<model_key>` (item_id, row_key, vec) and, for write-time cues (P4-cue-1), `cue_vec_<model_key>`
// (cue_id, item_id, row_key, vec). Plain tables with Float32 BLOBs: core needs no sqlite-vec. `row_key` is
// retrieve/hybrid.ts `rowKey`, so a changed, superseded or restricted row never matches a stale vector or cue.

import { tx, type Db } from './db.ts';

const KEY = /^[0-9a-f]{16}$/;
const PREFIXES = ['item_vec_', 'cue_vec_'] as const;

export function vectorTable(modelKey: string): string {
  if (!KEY.test(modelKey)) throw new Error('invalid embedding model key');
  return `item_vec_${modelKey}`;
}

export function cueVectorTable(modelKey: string): string {
  if (!KEY.test(modelKey)) throw new Error('invalid embedding model key');
  return `cue_vec_${modelKey}`;
}

/** Every item_vec_* / cue_vec_* table present in the store. */
export function vectorTables(db: Db): string[] {
  const names = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND (name LIKE 'item\\_vec\\_%' ESCAPE '\\' OR name LIKE 'cue\\_vec\\_%' ESCAPE '\\') ORDER BY name").all() as { name: string }[])
    .map((r) => r.name);
  return names.filter((n) => PREFIXES.some((p) => n.startsWith(p) && KEY.test(n.slice(p.length))));
}

/**
 * Makes `modelKey` the one active model. A different previous model loses its row and its vectors (they would not
 * be comparable). Returns true when the model changed (vectors must be rebuilt).
 */
export function activateEmbedModel(db: Db, modelKey: string, modelName: string, dim: number): boolean {
  const table = vectorTable(modelKey);
  const cueTable = cueVectorTable(modelKey);
  return tx(db, () => {
    const prev = db.prepare('SELECT model_key FROM embed_models WHERE active = 1').get() as { model_key: string } | undefined;
    db.exec(`CREATE TABLE IF NOT EXISTS ${table} (item_id TEXT PRIMARY KEY, row_key TEXT NOT NULL, vec BLOB NOT NULL)`);
    db.exec(`CREATE TABLE IF NOT EXISTS ${cueTable} (cue_id TEXT PRIMARY KEY, item_id TEXT NOT NULL, row_key TEXT NOT NULL, vec BLOB NOT NULL)`);
    db.exec(`CREATE INDEX IF NOT EXISTS ${cueTable}_item ON ${cueTable}(item_id)`);
    for (const t of vectorTables(db)) if (t !== table && t !== cueTable) db.exec(`DROP TABLE ${t}`);
    db.prepare('DELETE FROM embed_models WHERE model_key != ?').run(modelKey);
    db.prepare(`INSERT INTO embed_models (model_key, model_name, dim, active) VALUES (?, ?, ?, 1)
      ON CONFLICT(model_key) DO UPDATE SET model_name = excluded.model_name, dim = excluded.dim, active = 1`).run(modelKey, modelName, dim);
    return prev?.model_key !== modelKey;
  });
}

function deleteIn(db: Db, table: string, column: string, ids: readonly string[]): number {
  let n = 0;
  for (let i = 0; i < ids.length; i += 500) {
    const part = ids.slice(i, i + 500);
    n += Number(db.prepare(`DELETE FROM ${table} WHERE ${column} IN (${part.map(() => '?').join(',')})`).run(...part).changes);
  }
  return n;
}

/** Removes the vectors and cues of items (forget, tombstone, discard). Call inside the caller's transaction. */
export function deleteItemVectors(db: Db, itemIds: readonly string[]): void {
  if (!itemIds.length) return;
  for (const t of vectorTables(db)) deleteIn(db, t, 'item_id', itemIds);
  deleteIn(db, 'item_cues', 'item_id', itemIds);
}

export function storedRowKeys(db: Db, modelKey: string): Map<string, string> {
  const rows = db.prepare(`SELECT item_id, row_key FROM ${vectorTable(modelKey)}`).all() as { item_id: string; row_key: string }[];
  return new Map(rows.map((r) => [r.item_id, r.row_key]));
}

const f32 = (b: Uint8Array) => new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));
const bytes = (v: Float32Array) => new Uint8Array(v.buffer, v.byteOffset, v.byteLength);

export function readVectors(db: Db, modelKey: string): { item_id: string; row_key: string; vec: Float32Array }[] {
  const rows = db.prepare(`SELECT item_id, row_key, vec FROM ${vectorTable(modelKey)}`).all() as { item_id: string; row_key: string; vec: Uint8Array }[];
  return rows.map((r) => ({ item_id: r.item_id, row_key: r.row_key, vec: f32(r.vec) }));
}

export function writeVectors(db: Db, modelKey: string, rows: readonly { item_id: string; row_key: string; vec: Float32Array }[]): void {
  const put = db.prepare(`INSERT INTO ${vectorTable(modelKey)} (item_id, row_key, vec) VALUES (?, ?, ?)
    ON CONFLICT(item_id) DO UPDATE SET row_key = excluded.row_key, vec = excluded.vec`);
  for (const r of rows) put.run(r.item_id, r.row_key, bytes(r.vec));
}

export function pruneVectors(db: Db, modelKey: string, keep: ReadonlySet<string>): number {
  const ids = [...storedRowKeys(db, modelKey).keys()].filter((id) => !keep.has(id));
  return ids.length ? deleteIn(db, vectorTable(modelKey), 'item_id', ids) : 0;
}

export interface CueVectorRow { cue_id: string; item_id: string; row_key: string; vec: Float32Array }

export function readCueVectors(db: Db, modelKey: string): CueVectorRow[] {
  const rows = db.prepare(`SELECT cue_id, item_id, row_key, vec FROM ${cueVectorTable(modelKey)}`).all() as { cue_id: string; item_id: string; row_key: string; vec: Uint8Array }[];
  return rows.map((r) => ({ cue_id: r.cue_id, item_id: r.item_id, row_key: r.row_key, vec: f32(r.vec) }));
}

export function storedCueIds(db: Db, modelKey: string): Set<string> {
  return new Set((db.prepare(`SELECT cue_id FROM ${cueVectorTable(modelKey)}`).all() as { cue_id: string }[]).map((r) => r.cue_id));
}

export function writeCueVectors(db: Db, modelKey: string, rows: readonly CueVectorRow[]): void {
  const put = db.prepare(`INSERT INTO ${cueVectorTable(modelKey)} (cue_id, item_id, row_key, vec) VALUES (?, ?, ?, ?)
    ON CONFLICT(cue_id) DO UPDATE SET item_id = excluded.item_id, row_key = excluded.row_key, vec = excluded.vec`);
  for (const r of rows) put.run(r.cue_id, r.item_id, r.row_key, bytes(r.vec));
}

/** Drops cue vectors whose cue is no longer live (item gone, row changed, cue regenerated). */
export function pruneCueVectors(db: Db, modelKey: string, keep: ReadonlySet<string>): number {
  const ids = [...storedCueIds(db, modelKey)].filter((id) => !keep.has(id));
  return ids.length ? deleteIn(db, cueVectorTable(modelKey), 'cue_id', ids) : 0;
}

// Persistent item vectors (docs/09 vector tables): `embed_models` names the active model; each model's vectors live
// in `item_vec_<model_key>` (item_id, row_key, vec). Plain tables with Float32 BLOBs: core needs no sqlite-vec.
// `row_key` is retrieve/hybrid.ts `rowKey`, so a changed, superseded or restricted row never matches a stale vector.

import { tx, type Db } from './db.ts';

const KEY = /^[0-9a-f]{16}$/;

export function vectorTable(modelKey: string): string {
  if (!KEY.test(modelKey)) throw new Error('invalid embedding model key');
  return `item_vec_${modelKey}`;
}

/** Every item_vec_* table present in the store. */
export function vectorTables(db: Db): string[] {
  return (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'item_vec\\_%' ESCAPE '\\'").all() as { name: string }[])
    .map((r) => r.name).filter((n) => KEY.test(n.slice('item_vec_'.length)));
}

/**
 * Makes `modelKey` the one active model. A different previous model loses its row and its vectors (they would not
 * be comparable). Returns true when the model changed (vectors must be rebuilt).
 */
export function activateEmbedModel(db: Db, modelKey: string, modelName: string, dim: number): boolean {
  const table = vectorTable(modelKey);
  return tx(db, () => {
    const prev = db.prepare('SELECT model_key FROM embed_models WHERE active = 1').get() as { model_key: string } | undefined;
    db.exec(`CREATE TABLE IF NOT EXISTS ${table} (item_id TEXT PRIMARY KEY, row_key TEXT NOT NULL, vec BLOB NOT NULL)`);
    for (const t of vectorTables(db)) if (t !== table) db.exec(`DROP TABLE ${t}`);
    db.prepare('DELETE FROM embed_models WHERE model_key != ?').run(modelKey);
    db.prepare(`INSERT INTO embed_models (model_key, model_name, dim, active) VALUES (?, ?, ?, 1)
      ON CONFLICT(model_key) DO UPDATE SET model_name = excluded.model_name, dim = excluded.dim, active = 1`).run(modelKey, modelName, dim);
    return prev?.model_key !== modelKey;
  });
}

/** Removes the vectors of items (forget, discard). Call inside the caller's transaction. */
export function deleteItemVectors(db: Db, itemIds: readonly string[]): void {
  if (!itemIds.length) return;
  for (const t of vectorTables(db)) {
    for (let i = 0; i < itemIds.length; i += 500) {
      const part = itemIds.slice(i, i + 500);
      db.prepare(`DELETE FROM ${t} WHERE item_id IN (${part.map(() => '?').join(',')})`).run(...part);
    }
  }
}

export function storedRowKeys(db: Db, modelKey: string): Map<string, string> {
  const rows = db.prepare(`SELECT item_id, row_key FROM ${vectorTable(modelKey)}`).all() as { item_id: string; row_key: string }[];
  return new Map(rows.map((r) => [r.item_id, r.row_key]));
}

export function readVectors(db: Db, modelKey: string): { item_id: string; row_key: string; vec: Float32Array }[] {
  const rows = db.prepare(`SELECT item_id, row_key, vec FROM ${vectorTable(modelKey)}`).all() as { item_id: string; row_key: string; vec: Uint8Array }[];
  return rows.map((r) => ({
    item_id: r.item_id, row_key: r.row_key,
    vec: new Float32Array(r.vec.buffer.slice(r.vec.byteOffset, r.vec.byteOffset + r.vec.byteLength)),
  }));
}

export function writeVectors(db: Db, modelKey: string, rows: readonly { item_id: string; row_key: string; vec: Float32Array }[]): void {
  const put = db.prepare(`INSERT INTO ${vectorTable(modelKey)} (item_id, row_key, vec) VALUES (?, ?, ?)
    ON CONFLICT(item_id) DO UPDATE SET row_key = excluded.row_key, vec = excluded.vec`);
  for (const r of rows) put.run(r.item_id, r.row_key, new Uint8Array(r.vec.buffer, r.vec.byteOffset, r.vec.byteLength));
}

export function pruneVectors(db: Db, modelKey: string, keep: ReadonlySet<string>): number {
  const ids = [...storedRowKeys(db, modelKey).keys()].filter((id) => !keep.has(id));
  if (ids.length) {
    const t = vectorTable(modelKey);
    for (let i = 0; i < ids.length; i += 500) {
      const part = ids.slice(i, i + 500);
      db.prepare(`DELETE FROM ${t} WHERE item_id IN (${part.map(() => '?').join(',')})`).run(...part);
    }
  }
  return ids.length;
}

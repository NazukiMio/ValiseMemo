import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { type Db, nowTs, tx } from './db.ts';
import { audit, type Actor } from './audit.ts';
import { currentTick } from './records.ts';

// Export everything as open formats (06 §6.5): one JSONL file per table + manifest.json.
// FTS shadow tables and vector tables are derived and not exported.

export const EXPORT_TABLES = [
  'sessions', 'records', 'staging', 'items', 'item_evidence', 'intake', 'skills_index', 'embed_models',
  'profile_snapshots', 'audit_log', 'injections', 'feedback', 'rewrite_queue', 'flags', 'migrate_imports', 'people',
] as const;

export type ExportData = Record<(typeof EXPORT_TABLES)[number], Record<string, unknown>[]> & { tick: number };

/** One transaction for the audit row and every read, so tables are mutually consistent. */
export function exportAll(db: Db, actor: Actor = 'user'): ExportData {
  return tx(db, () => {
    audit(db, actor, 'export', 'all');
    const out = { tick: currentTick(db) } as ExportData;
    for (const t of EXPORT_TABLES) {
      out[t] = (db.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all() as Record<string, unknown>[]).map((r) => ({ ...r }));
    }
    return out;
  });
}

export function writeExport(db: Db, dir: string, actor: Actor = 'user'): string[] {
  const data = exportAll(db, actor);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const files: string[] = [];
  const counts: Record<string, number> = {};
  for (const t of EXPORT_TABLES) {
    const f = `${t}.jsonl`;
    writeOwnerOnly(join(dir, f), data[t].map((r) => JSON.stringify(r)).join('\n') + (data[t].length ? '\n' : ''));
    files.push(f);
    counts[t] = data[t].length;
  }
  const schemaVersion = (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
  writeOwnerOnly(
    join(dir, 'manifest.json'),
    JSON.stringify({ format: 'valisememo-export', schema_version: schemaVersion, exported_ts: nowTs(), tick: data.tick, counts }, null, 2) + '\n',
  );
  files.push('manifest.json');
  return files;
}

function writeOwnerOnly(path: string, data: string): void {
  writeFileSync(path, data, { mode: 0o600 });
  chmodSync(path, 0o600); // mode only applies when the file is created
}

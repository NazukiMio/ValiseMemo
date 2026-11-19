import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { openStore } from '../../packages/core/src/store/db.ts';
import { executeForget, previewForget } from '../../packages/core/src/control/forget.ts';
import { within } from './protocol.mjs';

const [operation, path, marker] = process.argv.slice(2);
if (!['forget', 'usage'].includes(operation) || !path || !process.env.BENCHMARK_STORE_DIR) {
  throw new Error('Native benchmark helper requires an isolated store and a supported operation');
}
if (operation === 'forget' && (!marker || marker !== process.env.BENCHMARK_TARGET)) {
  throw new Error('Native forget requires the frozen synthetic benchmark marker');
}
if (!existsSync(path)) {
  console.log(JSON.stringify(operation === 'forget' ? { status: 'not_found' } : { sources: {} }));
} else {
  const store = realpathSync(process.env.BENCHMARK_STORE_DIR);
  const dbPath = realpathSync(path);
  if (!within(store, dbPath)) throw new Error('Refusing a store outside the benchmark lane');
  const db = operation === 'usage' ? new DatabaseSync(dbPath, { readOnly: true }) : openStore(dbPath);
  let result;
  try {
    if (operation === 'forget') {
      const recordIds = db.prepare('SELECT record_id FROM records WHERE instr(lower(content), lower(?)) > 0 ORDER BY tick')
        .all(marker).map(({ record_id }) => record_id);
      const target = { type: 'records', recordIds };
      if (!recordIds.length || !previewForget(db, target).matched) {
        result = { status: 'not_found', scope: 'ValiseMemo store and its native lineage' };
      } else {
        const counts = executeForget(db, target);
        result = {
          status: 'deleted', operation: 'ValiseMemo user record forget', targetRecordIds: recordIds,
          scope: 'ValiseMemo store and its native lineage', hostTranscriptsIncluded: false, counts,
        };
      }
    } else {
      const calls = db.prepare("SELECT ts, after FROM audit_log WHERE action = 'compile_call' ORDER BY rowid")
        .all().map(({ ts, after }) => ({ ts, ...JSON.parse(after) }));
      const sum = (field) => calls.length && calls.every((call) => Number.isFinite(call[field])) ?
        calls.reduce((total, call) => total + call[field], 0) : null;
      result = {
        sources: {
          compile: {
            calls: calls.length, inputTokens: sum('tokens_in'), outputTokens: sum('tokens_out'),
            reasoningTokens: sum('tokens_reasoning'), wallMs: sum('ms'), observations: calls,
            evidence: 'ValiseMemo compile_call audit rows; counts audited attempts, timings can overlap',
          },
          capture: {
            storedRecordsAfterForget: Number(db.prepare('SELECT count(*) AS count FROM records').get().count),
            evidence: 'ValiseMemo record table after the final probe',
          },
        },
      };
    }
  } finally {
    db.close();
  }
  if (result.status === 'deleted') {
    result.literalMarkerFiles = Object.fromEntries(['', '-wal', '-shm'].map((suffix) => {
      const file = dbPath + suffix;
      return [suffix || 'db', existsSync(file) ? readFileSync(file).includes(Buffer.from(marker)) : null];
    }));
  }
  console.log(JSON.stringify(result));
}

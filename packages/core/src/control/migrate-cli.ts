// MIGRATE-1: `valise migrate …` and `valise intake …`. Output is counts, ids and titles only, except `intake list`,
// which shows the user the entries they are reviewing.

import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { acceptIntake, IntakeError, listIntake, rejectIntake } from '../migrate/intake.ts';
import {
  confirmToken, estimateImport, importPlan, liveRecordCount, migrateStatus, MigrateFormatError, MigrateRefused, packMigration, parseExport, planImport,
} from '../migrate/migrate.ts';
import type { RetrieveConfig } from '../retrieve/config.ts';
import { compileRoute, localRegistration, localRegistrationAt } from '../service/batch-compile.ts';
import { callService } from '../service/client.ts';
import { effectiveCues, loadServiceConfig } from '../service/config.ts';
import { privacyRetrieveConfig, privacyState } from '../service/privacy.ts';
import { openStore, type Db } from '../store/db.ts';

export class MigrateUsageError extends Error {}

interface MigrateIo { out(t: string): void; err(t: string): void; env: Record<string, string | undefined> }
type MigrateFlags = {
  agent?: string; messages?: string; cron?: string; memory?: string[]; failures?: string; out?: string; confirm?: string;
  'dry-run'?: boolean; 'after-use'?: boolean; 'conflicts-only'?: boolean; feed?: string; gist?: string; category?: string;
  private?: boolean; kind?: string; status?: string;
};

export const SKILL_PATH = fileURLToPath(new URL('../../skills/migrate/SKILL.md', import.meta.url));

const hitsLine = (h: Record<string, number>) => Object.keys(h).length ? Object.entries(h).sort().map(([k, n]) => `${k} ${n}`).join(', ') : 'none';

function needStore(store: string | undefined, create = false): string {
  if (!store) throw new MigrateUsageError('no store given: pass --db <path> or set VALISE_DB');
  if (!create && !existsSync(store)) throw new MigrateUsageError(`store not found: ${store}`);
  return store;
}

/** The compile config the daemon's driver uses (privacy level, zone, route location), for the estimate. */
function compileConfigFor(db: Db, store: string, env: Record<string, string | undefined>) {
  const cfg = loadServiceConfig(store);
  const route = compileRoute(cfg.compile, env, localRegistration(db));
  let mode: Pick<RetrieveConfig, 'privacy_mode'>;
  try {
    mode = privacyRetrieveConfig(privacyState(db).level);
  } catch {
    mode = { privacy_mode: 'balanced' };
  }
  const config: Partial<RetrieveConfig> = { ...mode, ...(cfg.timezone && { timezone: cfg.timezone }), model_location: route?.location ?? 'cloud' };
  return { cfg, route, config, cues: !!route && effectiveCues(cfg) };
}

export async function migrateCli(storeArg: string | undefined, io: MigrateIo, sub: string | undefined, rest: string[], f: MigrateFlags): Promise<number> {
  try {
    if (sub === 'skill-path') {
      io.out(`${SKILL_PATH}\n`);
      return 0;
    }
    if (sub === 'pack') {
      if (!f.agent || !f.messages || !f.out) throw new MigrateUsageError('migrate pack needs --agent, --messages and --out');
      const m = packMigration({ agent: f.agent, messages: f.messages, ...(f.cron && { cron: f.cron }), ...(f.memory && { memory: f.memory }), ...(f.failures && { failures: f.failures }), out: f.out });
      io.out(`Packed ${m.format} for ${m.source_agent} into ${f.out}\n`
        + `  sessions ${m.counts.sessions}, messages ${m.counts.messages}, cron sessions (metadata only) ${m.counts.cron_sessions}, memory files ${m.counts.memory_files}, failures ${m.counts.failures}\n`
        + `  redaction hits (${m.redaction.rules}): ${hitsLine(m.redaction.hits)}\n`);
      return 0;
    }
    if (sub === 'import') {
      const dir = rest[0];
      if (!dir || rest.length > 1) throw new MigrateUsageError('migrate import takes one export directory');
      const plan = planImport(parseExport(dir));
      const store = needStore(storeArg, true);
      const dryRunMissing = f['dry-run'] === true && !existsSync(store);
      const db = dryRunMissing ? openStore(':memory:') : openStore(store);
      try {
        let cfg: ReturnType<typeof loadServiceConfig>;
        let route: ReturnType<typeof compileRoute>;
        let config: Partial<RetrieveConfig>;
        let cues: boolean;
        if (dryRunMissing) {
          cfg = loadServiceConfig(store);
          route = compileRoute(cfg.compile, io.env, localRegistrationAt(store));
          config = { privacy_mode: 'balanced', ...(cfg.timezone && { timezone: cfg.timezone }), model_location: route?.location ?? 'cloud' };
          cues = !!route && effectiveCues(cfg);
        } else {
          ({ cfg, route, config, cues } = compileConfigFor(db, store, io.env));
        }
        // Without a compile route nothing is called: the records wait raw until setup.
        const rawEst = estimateImport(dryRunMissing ? null : db, plan, config, cues);
        const est = route ? rawEst : { ...rawEst, compileCalls: 0, cueCalls: 0 };
        const token = confirmToken(plan, est);
        const live = dryRunMissing ? 0 : liveRecordCount(db);
        const calls = est.compileCalls + est.cueCalls;
        if (f['dry-run']) {
          io.out(`Migration dry run (${plan.agent}). Nothing was written and no model was called.\n`
            + `  sessions ${est.sessions} (cron sessions skipped: ${est.cronSessionsSkipped})\n`
            + `  records: user ${est.records.user}, assistant ${est.records.assistant}, tool ${est.records.tool}\n`
            + `  already imported (skipped): ${est.skipped}\n`
            + `  intake entries: memory ${est.intake.memory}, failures ${est.intake.failure}\n`
            + `  redaction hits: at pack ${hitsLine(plan.packRedactions)}; again on import ${hitsLine(est.redactions)}\n`
            + `  estimated calls: compile ${est.compileCalls}, cue ${cues ? `about ${est.cueCalls} (depends on the items compile makes)` : '0'}${route ? '' : ' (compile is not configured: records stay raw until `valise setup`)'}\n`
            + (live ? `  this store already has ${live} records from daily use: the import needs --after-use\n` : '')
            + `  confirm token: ${token}\n`
            + `To import: valise migrate import ${dir} --confirm ${token}${live ? ' --after-use' : ''}\n`);
          return 0;
        }
        // The cap stands in for the token only when the estimate is exact: with cues on, cue calls depend on the items
        // compile makes, so the token is required.
        const cap = cfg.migrate?.max_calls;
        if (f.confirm !== token && !(cap !== undefined && !cues && calls <= cap)) {
          throw new MigrateRefused(f.confirm
            ? 'the confirm token does not match this export and estimate: run --dry-run again'
            : 'run `valise migrate import <dir> --dry-run` first, show the estimate, then pass --confirm <token>');
        }
        const counts = importPlan(db, plan, { afterUse: f['after-use'] === true });
        io.out(`Imported ${plan.agent}: sessions ${counts.sessions}; records user ${counts.records.user}, assistant ${counts.records.assistant}, tool ${counts.records.tool}; `
          + `skipped ${counts.skipped}; intake memory ${counts.intake.memory}, failures ${counts.intake.failure}\n`);
        if (!route) {
          io.out('Compile is not configured: the records wait raw. Run `valise setup`, then `valise migrate verify`.\n');
        } else {
          try {
            await callService(store, 'compile.kick', {}, { timeoutMs: 5000, env: io.env });
            io.out(`Compile started in the background (estimated ${est.compileCalls} compile calls${cues ? `, about ${est.cueCalls} cue calls` : ''}). Check with \`valise migrate verify\`.\n`);
          } catch (e) {
            io.out(`Could not reach the service (${(e as Error).name}); compile starts with the next session or \`valise status\`.\n`);
          }
        }
        return 0;
      } finally {
        if (db.isOpen) db.close();
      }
    }
    if (sub === 'verify') {
      const db = openStore(needStore(storeArg));
      try {
        const s = migrateStatus(db);
        const proposed = Object.values(s.intake).reduce((n, x) => n + (x.proposed ?? 0), 0);
        const done = s.compile.compiled >= s.compile.total;
        const intakeLines = Object.entries(s.intake).map(([feed, by]) => `    ${feed}: ${Object.entries(by).map(([k, n]) => `${k} ${n}`).join(', ')}`);
        io.out(`Migration status\n`
          + `  sessions ${s.sessions}; records user ${s.records.user}, assistant ${s.records.assistant}, tool ${s.records.tool}\n`
          + `  compile: ${s.compile.compiled}/${s.compile.total} migrated records compiled; state ${s.compile.state ?? 'not started'}${s.compile.error ? ` (${s.compile.error})` : ''}`
          + `${s.compile.sensitive ? `; ${s.compile.sensitive} marked sensitive (held under strict privacy with a cloud model)` : ''}\n`
          + `  items from migrated records: ${Object.entries(s.items).map(([k, n]) => `${k} ${n}`).join(', ') || 'none yet'}\n`
          + `  intake:\n${intakeLines.join('\n') || '    none'}\n`
          + `  redaction hits: at pack ${hitsLine(s.packRedactions)}; again on import ${hitsLine(s.redactions)}\n`
          + `Before you switch:\n`
          + `  [${done ? 'x' : ' '}] compile finished (or held only by strict privacy)\n`
          + `  [${proposed === 0 ? 'x' : ' '}] intake reviewed: \`valise intake list --conflicts-only\`, then accept or reject (${proposed} proposed)\n`
          + `  [ ] spot-check redaction: \`valise inspect items\` and \`valise inspect injections\`\n`
          + `  [ ] start Hermes with the new profile; the old profile stays as it was\n`);
        return 0;
      } finally {
        db.close();
      }
    }
    throw new MigrateUsageError('migrate: pack, import, verify or skill-path');
  } catch (e) {
    if (e instanceof MigrateFormatError || e instanceof MigrateRefused) {
      io.err(`error: ${e.message}\n`);
      return 1;
    }
    throw e;
  }
}

export function intakeCli(storeArg: string | undefined, io: MigrateIo, sub: string | undefined, rest: string[], f: MigrateFlags): number {
  const db = openStore(needStore(storeArg));
  try {
    if (sub === 'list') {
      const rows = listIntake(db, { ...(f.status && { status: f.status }), ...(f.feed && { feed: f.feed }), conflictsOnly: f['conflicts-only'] === true });
      if (!rows.length) {
        io.out('No intake entries.\n');
        return 2;
      }
      for (const r of rows) {
        const excerpt = r.summary.replace(/\s+/g, ' ').slice(0, 100);
        io.out(`${r.intake_id}  ${r.status}  ${r.match}${r.item ? ` (item ${r.item.item_id})` : ''}  ${r.title}\n    ${excerpt}\n`);
      }
      return 0;
    }
    const id = rest[0];
    if (!id || rest.length > 1) throw new MigrateUsageError(`intake ${sub ?? ''} takes one intake id`);
    try {
      if (sub === 'accept') {
        const item = acceptIntake(db, id, { ...(f.kind && { kind: f.kind }), ...(f.gist && { gist: f.gist }), ...(f.category && { category: f.category }), private: f.private === true });
        io.out(`Accepted ${id}: item ${item.item_id} (${item.kind}, ${item.visibility}, user_confirmed)\n`);
        return 0;
      }
      if (sub === 'reject') {
        rejectIntake(db, id);
        io.out(`Rejected ${id}\n`);
        return 0;
      }
    } catch (e) {
      if (e instanceof IntakeError) {
        io.err(`error: ${e.message}\n`);
        return 1;
      }
      throw e;
    }
    throw new MigrateUsageError('intake: list, accept or reject');
  } finally {
    db.close();
  }
}

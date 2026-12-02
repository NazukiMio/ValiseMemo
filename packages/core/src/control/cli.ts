import { parseArgs } from 'node:util';
import { chmodSync, existsSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { openStore, nowTs, tx, setFlag, type Db } from '../store/db.ts';
import { exportAll, writeExport } from '../store/export.ts';
import type { ForgetResult } from '../store/forget.ts';
import { listItems, showItem, listInjections, getInjection, currentProfile, listQueue, type ItemSummary } from './inspect.ts';
import { buildAuditSnapshot, renderDashboardHtml, startDashboardServer } from './dashboard.ts';
import { startConsoleServer } from './console-server.ts';
import { frozenProfile, PROFILE_DIRTY } from '../compile/profile.ts';
import { approveItem, getItem, updateItem, type Visibility } from '../store/items.ts';
import { localParts } from '../retrieve/time.ts';
import { validateTimezone } from '../retrieve/config.ts';
import { privacyClass } from '../iam/level.ts';
import { previewForget, executeForget, type ForgetTarget, type ForgetPreview, type ItemBrief } from './forget.ts';
import { forgetToNotebook, notebookDeleteTargets, notebookEntries, notebookLineage, restoreFromNotebook } from './notebook.ts';
import { loadServiceConfig } from '../service/config.ts';
import { resolvePreset } from '../service/presets.ts';
import { isExperienceForgotten } from '../store/experience.ts';
import { modelCommand, presetCommand, privacyExplain, privacySet, privacyShowService, serviceSetup, serviceStatus } from './service-cli.ts';
import { iamCli, IamUsageError } from './iam-cli.ts';
import { migrateCli, intakeCli, MigrateUsageError } from './migrate-cli.ts';
import { runDoctor, formatDoctor, doctorExitCode, profileStore } from './doctor.ts';

// Minimal control plane CLI (06 §6.5): inspect, forget, export. Plain text, English labels, user content
// printed as stored. Exit codes: 0 ok, 1 error (or aborted), 2 nothing matched.

export const EXIT_OK = 0;
export const EXIT_ERROR = 1;
export const EXIT_NOTHING = 2;

export interface CliIo {
  out(text: string): void;
  err(text: string): void;
  /** Asks a yes/no question; resolves false on anything but yes (including closed stdin). */
  confirm(prompt: string): Promise<boolean>;
  /** Asks for one line of text (setup). */
  ask?(prompt: string): Promise<string>;
  env: Record<string, string | undefined>;
}

export const USAGE = `Usage: valise [--db <path>] <command>      (store path: --db, VALISE_DB or VALISE_STORE)

Everyday:
  setup | ui                     terminal wizard or interactive local web control console
  status                         is it running, what is set, what is degraded
  preset [warm|careful|light]    show the presets, or switch (logged)
  privacy show | explain         what the current settings do; where each kind of memory goes
  inspect items|injections|web   what it remembers, why it recalled it, or open the local audit view
  forget item <item_id>          forget one memory (preset warm: into your notebook; else deleted)
  notebook [restore|delete] ...  what you forgot: list, bring back, or delete for good
  doctor                         can this machine run it? (exit 1 on a failure)

More commands: valise help advanced
`;

export const ADVANCED_USAGE = `Advanced (valise [--db <path>] [--tz <zone>] <command>):

  mcp                                                stdio MCP server (search, remember, correct, forget, view, archive_lookup)
  ui [--port N] [--profile <dir>] [--include-private]  interactive local web control console on 127.0.0.1
  model [local|cloud] [--yes]                        the compile model; register it as local (only if it runs on a machine you control)
  inspect items [--partition P] [--kind K] [--status S] [--text T] [--visibility open|private|sealed] [--limit N]
  inspect item <item_id>
  inspect injection <injection_id>
  inspect profile
  inspect queue
  inspect report [--json] [--out <file>] [--include-private] [--limit N]
  inspect web [--port N] [--include-private] [--limit N]   read-only local audit dashboard on 127.0.0.1
  tier <item_id> open|private|sealed [--dry-run]     change where a memory may show up (06 §6.2)
  approve <item_id> [--tier open|private|sealed]     confirm a candidate held for your approval
  approve --all-pending [--yes]                      confirm every pending candidate, after a list
  delete item <item_id> [--yes]                      delete a memory and its records for good (always asks first)
  delete record <record_id>... [--yes]
  delete range [--from TIME] [--to TIME] [--yes]     (from inclusive, to exclusive)
  notebook restore <item_id> | notebook delete <item_id>|--all [--yes]
  export [<dir>]                                     (no dir: JSON to stdout)
  doctor [--profile <hermes profile dir>]            also check a Hermes profile
  migrate pack --agent A --messages F [--cron F] [--memory PATH]... [--failures F] --out DIR
                                                     write a migrate/v1 export directory (redacted by fixed rules)
  migrate import <dir> --dry-run                     counts, redaction hits, estimated compile and cue calls, a confirm token
  migrate import <dir> --confirm TOKEN [--after-use] import (records + intake); refused on a store in daily use without --after-use
  migrate verify                                     records, compile progress, items, intake, redaction hits, checklist
  migrate skill-path                                 where the migration skill (SKILL.md) is
  intake list [--conflicts-only] [--status S|all] [--feed F]
  intake accept <intake_id> [--kind K] [--gist TEXT] [--category C] [--private]
  intake reject <intake_id>
  iam list                                           built-in principals, roles and policy groups (read-only)
  iam simulate <principal> <action> <item_id> [--surface S] [--topical] [--owner-proof proved|unproved|none]
               [--frame-blocks] [--strict-cloud] [--local] [--marked-source]   the decision and matching statements
  hermes init --profile-dir <dir>                    create a new Hermes trial profile with the ValiseMemo plugin linked
  hermes bind --profile-dir <dir> --entry <id> ...   rebind the profile's store to these entry points
  service-info --store <path>                        socket, build and daemon entry for a host that reaches valised itself

Every setting a preset makes can also be set in valise.json next to the store (privacy.main_policy, compile.cues,
compile.use, budgets.*, forget.mode); an explicit key wins over the preset.

TIME is epoch seconds, YYYY-MM-DD (start of that day) or YYYY-MM-DDTHH:MM[:SS] (local time), both in
--tz, else VALISE_TZ, else the system time zone; or an ISO date-time with Z or +HH:MM (that instant).
`;

class UsageError extends Error {}

const defaultIo: CliIo = {
  out: (t) => void process.stdout.write(t),
  err: (t) => void process.stderr.write(t),
  confirm: (prompt) =>
    new Promise((resolve) => {
      const rl = createInterface({ input: process.stdin });
      let settled = false;
      const done = (v: boolean) => {
        if (settled) return;
        settled = true;
        rl.close();
        resolve(v);
      };
      rl.once('line', (l) => done(/^\s*y(es)?\s*$/i.test(l)));
      rl.once('close', () => done(false));
      process.stdout.write(prompt);
    }),
  ask: (() => {
    let rl: ReturnType<typeof createInterface> | null = null;
    const queue: string[] = [];
    const waiting: ((l: string) => void)[] = [];
    return (prompt: string) => {
      if (!rl) {
        rl = createInterface({ input: process.stdin });
        rl.on('line', (l) => (waiting.length ? waiting.shift()!(l) : queue.push(l)));
        rl.on('close', () => { while (waiting.length) waiting.shift()!(''); });
      }
      process.stdout.write(prompt);
      return new Promise<string>((resolve) => (queue.length ? resolve(queue.shift()!) : waiting.push(resolve)));
    };
  })(),
  env: process.env,
};

export async function runCli(argv: string[], ioIn: Partial<CliIo> = {}): Promise<number> {
  const io: CliIo = { ...defaultIo, ...ioIn };
  let db: Db | undefined;
  try {
    const { values, positionals } = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        db: { type: 'string' },
        profile: { type: 'string' },
        partition: { type: 'string' },
        kind: { type: 'string' },
        status: { type: 'string' },
        text: { type: 'string' },
        limit: { type: 'string' },
        session: { type: 'string' },
        from: { type: 'string' },
        to: { type: 'string' },
        tz: { type: 'string' },
        yes: { type: 'boolean', short: 'y' },
        visibility: { type: 'string' },
        tier: { type: 'string' },
        'dry-run': { type: 'boolean' },
        'all-pending': { type: 'boolean' },
        all: { type: 'boolean' },
        surface: { type: 'string' },
        topical: { type: 'boolean' },
        'owner-proof': { type: 'string' },
        'frame-blocks': { type: 'boolean' },
        'strict-cloud': { type: 'boolean' },
        local: { type: 'boolean' },
        'marked-source': { type: 'boolean' },
        agent: { type: 'string' },
        messages: { type: 'string' },
        cron: { type: 'string' },
        memory: { type: 'string', multiple: true },
        failures: { type: 'string' },
        out: { type: 'string' },
        confirm: { type: 'string' },
        'after-use': { type: 'boolean' },
        'conflicts-only': { type: 'boolean' },
        feed: { type: 'string' },
        gist: { type: 'string' },
        category: { type: 'string' },
        private: { type: 'boolean' },
        json: { type: 'boolean' },
        port: { type: 'string' },
        'include-private': { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
    });
    const [cmd, sub, ...rest] = positionals;
    if (values.help || !cmd) {
      io.out(USAGE);
      return values.help ? EXIT_OK : EXIT_ERROR;
    }
    if (cmd === 'help') {
      io.out(sub === 'advanced' ? ADVANCED_USAGE : USAGE);
      return EXIT_OK;
    }
    if (!['model', 'preset', 'inspect', 'forget', 'delete', 'notebook', 'export', 'tier', 'approve', 'privacy', 'status', 'doctor', 'setup', 'ui', 'iam', 'migrate', 'intake'].includes(cmd)) throw new UsageError(`unknown command: ${cmd}`);
    const storeArg = values.db ?? io.env.VALISE_DB ?? io.env.VALISE_STORE;
    if (cmd === 'ui') {
      if (sub || rest.length) throw new UsageError('ui takes options (--db, --port, --profile, --include-private), not positional arguments');
      const uiStore = storeArg ?? (values.profile ? profileStore(values.profile).store : undefined);
      if (!uiStore) throw new UsageError('ui needs a store: pass --db <path>, --profile <dir>, or set VALISE_STORE');
      let port: number | undefined;
      if (values.port !== undefined) {
        port = Number(values.port);
        if (!Number.isInteger(port) || port < 0 || port > 65535) throw new UsageError(`invalid --port: ${values.port}`);
      }
      const srv = await startConsoleServer(uiStore, {
        ...(port !== undefined && { port }),
        ...(values.profile && { profileDir: values.profile }),
        includePrivate: !!values['include-private'],
        env: io.env,
      });
      io.out(`ValiseMemo control console listening on 127.0.0.1:${srv.port}\n`);
      io.out(`Open: ${srv.url}\n`);
      io.out('Press Ctrl+C to stop.\n');
      await new Promise<void>((resolveWait) => {
        const stop = () => {
          process.off('SIGINT', stop);
          process.off('SIGTERM', stop);
          void srv.close().finally(resolveWait);
        };
        process.once('SIGINT', stop);
        process.once('SIGTERM', stop);
      });
      return EXIT_OK;
    }
    if (cmd === 'migrate' || cmd === 'intake') {
      try {
        return cmd === 'migrate' ? await migrateCli(storeArg, io, sub, rest, values) : intakeCli(storeArg, io, sub, rest, values);
      } catch (e) {
        if (e instanceof MigrateUsageError) throw new UsageError(e.message);
        throw e;
      }
    }
    if (cmd === 'doctor') {
      const checks = await runDoctor({ ...(storeArg && { store: storeArg }), ...(values.profile && { profileDir: values.profile }), env: io.env });
      io.out(formatDoctor(checks));
      return doctorExitCode(checks);
    }
    const sio = { out: io.out, err: io.err, env: io.env, ask: io.ask ?? (async () => '') };
    if (cmd === 'setup') return await serviceSetup(storeArg, sio);
    if (cmd === 'model') {
      if (!storeArg || !existsSync(storeArg)) throw new UsageError('model needs an existing store: pass --db <path> or set VALISE_DB');
      return await modelCommand(storeArg, sub, !!values.yes, { ...sio, confirm: io.confirm });
    }
    if (cmd === 'privacy' || cmd === 'preset') {
      if (!storeArg) throw new UsageError(`${cmd} needs a store: pass --db <path> or set VALISE_DB`);
      if (!existsSync(storeArg)) throw new UsageError(`store not found: ${storeArg} (run valise setup first)`);
      if (cmd === 'preset') return await presetCommand(storeArg, sub, sio);
      if (sub === 'set') return privacySet(storeArg, rest[0], sio);
      if (sub === 'show') return privacyShowService(storeArg, sio);
      if (sub === 'explain') return privacyExplain(storeArg, sio);
      throw new UsageError('privacy needs "show" or "explain"');
    }
    const path = storeArg;
    if (!path) throw new UsageError('no store given: pass --db <path> or set VALISE_DB');
    if (!existsSync(path)) throw new UsageError(`store not found: ${path}`);
    if (cmd === 'status') return await serviceStatus(path, sio);
    db = openStore(path);

    if (cmd === 'inspect') return await inspect(db, path, io, sub, rest, values);
    if (cmd === 'iam') {
      try {
        return iamCli(db, io, sub, rest, values);
      } catch (e) {
        if (e instanceof IamUsageError) throw new UsageError(e.message);
        throw e;
      }
    }
    if (cmd === 'tier') return tier(db, io, sub, rest, values);
    if (cmd === 'approve') return await approve(db, io, sub, rest, values);
    if (cmd === 'notebook') return await notebook(db, io, sub, rest, values);
    if (cmd === 'forget' && sub !== 'item') {
      throw new UsageError(sub === 'record' || sub === 'range' ? `forget ${sub} deletes for good, so it is now: valise delete ${sub}` : sub ? `unknown forget target: ${sub}` : 'forget needs a target: forget item <item_id>');
    }
    if (cmd === 'forget' && resolvePreset(loadServiceConfig(path)).values.forget_mode === 'keepsake') {
      return toNotebook(db, io, need(rest[0], 'item_id'), rest);
    }
    if (cmd === 'forget' || cmd === 'delete') {
      const tz = values.tz ?? io.env.VALISE_TZ ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
      try {
        validateTimezone(tz);
      } catch (e) {
        throw new UsageError((e as Error).message);
      }
      return await forget(db, io, sub, rest, values, tz);
    }
    // export: `sub` is the optional directory
    if (rest.length) throw new UsageError('export takes at most one directory');
    if (!sub) {
      io.out(JSON.stringify(exportAll(db), null, 2) + '\n');
    } else {
      const files = writeExport(db, sub);
      io.out(`Exported ${files.length} files to ${sub} (owner-only permissions)\n`);
    }
    return EXIT_OK;
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    io.err(`error: ${msg}\n`);
    if (e instanceof UsageError || (e as { code?: string }).code?.startsWith('ERR_PARSE_ARGS')) io.err(USAGE);
    return EXIT_ERROR;
  } finally {
    if (db?.isOpen) db.close();
  }
}

type Flags = {
  partition?: string; kind?: string; status?: string; text?: string; limit?: string; session?: string;
  from?: string; to?: string; yes?: boolean; visibility?: string; tier?: string; 'dry-run'?: boolean; 'all-pending'?: boolean; all?: boolean;
  out?: string; json?: boolean; port?: string; 'include-private'?: boolean;
};

// ---- privacy (M-priv-2, 06 §6.2): tier, approve, privacy show ----

const VISIBILITIES = ['open', 'private', 'sealed'] as const;

function visibilityArg(v: string | undefined, what: string): Visibility {
  if (!v || !(VISIBILITIES as readonly string[]).includes(v)) throw new UsageError(`${what} must be open, private or sealed`);
  return v as Visibility;
}

function tier(db: Db, io: CliIo, id: string | undefined, rest: string[], f: Flags): number {
  const itemId = need(id, 'item_id');
  const to = visibilityArg(rest[0], 'tier');
  const it = getItem(db, itemId);
  if (!it) return nothing(io, `no such item: ${itemId}`);
  if (it.visibility === to) {
    io.out(`${itemId}: ${to} (unchanged)\n`);
    return EXIT_OK;
  }
  if (f['dry-run']) {
    io.out(`dry run: ${itemId}: ${it.visibility} -> ${to} (nothing written)\n`);
    return EXIT_OK;
  }
  tx(db, () => {
    updateItem(db, itemId, it.version, { visibility: to }, 'user');
    // Profile membership may change: the next session renders from current items until a compile rebuilds it.
    setFlag(db, PROFILE_DIRTY, '1');
  });
  io.out(`${itemId}: ${it.visibility} -> ${to}\n`);
  return EXIT_OK;
}

async function approve(db: Db, io: CliIo, id: string | undefined, rest: string[], f: Flags): Promise<number> {
  const vis = f.tier === undefined ? undefined : visibilityArg(f.tier, '--tier');
  if (f['all-pending']) {
    if (id || rest.length) throw new UsageError('approve --all-pending takes no item id');
    const pending = listItems(db, { status: 'candidate' });
    if (!pending.length) return nothing(io, 'Nothing pending.');
    io.out(`These ${pending.length} pending candidate(s) will be confirmed:\n`);
    for (const p of pending) io.out(`  ${p.item_id}  ${p.partition}/${p.kind}  ${p.visibility}  ${p.gist}\n`);
    if (!f.yes && !(await io.confirm('Confirm all of them? [y/N] '))) {
      io.out('Aborted. Nothing was changed.\n');
      return EXIT_ERROR;
    }
    tx(db, () => {
      for (const p of pending) approveItem(db, p.item_id, 'user', vis);
      setFlag(db, PROFILE_DIRTY, '1');
    });
    io.out(`Approved ${pending.length} item(s).\n`);
    return EXIT_OK;
  }
  const itemId = need(id, 'item_id');
  const it = getItem(db, itemId);
  if (!it) return nothing(io, `no such item: ${itemId}`);
  if (it.status !== 'candidate') return nothing(io, `${itemId} is not pending: status ${it.status}`);
  const after = tx(db, () => {
    const a = approveItem(db, itemId, 'user', vis);
    setFlag(db, PROFILE_DIRTY, '1');
    return a;
  });
  io.out(`${itemId}: candidate -> confirmed (user_confirmed), visibility ${after.visibility}\n`);
  return EXIT_OK;
}

// ---- inspect ----

async function inspect(db: Db, storePath: string, io: CliIo, sub: string | undefined, rest: string[], f: Flags): Promise<number> {
  switch (sub) {
    case 'items': {
      const visibility = f.visibility === undefined ? undefined : visibilityArg(f.visibility, '--visibility');
      const items = listItems(db, { partition: f.partition, kind: f.kind, status: f.status, text: f.text, visibility, limit: parseLimit(f.limit) });
      if (!items.length) return nothing(io, 'No items match.');
      for (const it of items) io.out(`${itemLine(it)}\n`);
      io.out(`${items.length} item(s)\n`);
      return EXIT_OK;
    }
    case 'item': {
      const id = need(rest[0], 'item_id');
      const d = showItem(db, id);
      if (!d) return nothing(io, `Item not found: ${id}`);
      const it = d.item;
      io.out(`Item ${it.item_id}${it.evidence_expired ? '   [evidence expired]' : ''}\n`);
      io.out(`  partition: ${it.partition}   kind: ${it.kind}   status: ${it.status}   importance: ${it.importance}\n`);
      io.out(`  source: ${it.source_type}   visibility: ${it.visibility}   level: ${privacyClass(it)}   scope: ${it.scope}\n`);
      io.out(`  flags: locked=${it.locked} suppressed=${it.suppressed}   version: ${it.version}\n`);
      io.out(`  gist: ${it.gist}\n`);
      if (it.detail) io.out(`  detail: ${it.detail}\n`);
      if (it.condition) io.out(`  condition: ${it.condition}\n`);
      if (it.parent_id) io.out(`  parent: ${it.parent_id}\n`);
      if (it.supersedes_id) io.out(`  supersedes: ${it.supersedes_id}\n`);
      if (it.valid_from_ts != null || it.valid_to_ts != null) io.out(`  valid: ${fmtTs(it.valid_from_ts)} .. ${fmtTs(it.valid_to_ts)}\n`);
      // AG-1: agenda rows show when the thing happens.
      if (it.tier === 'agenda') io.out('  tier: agenda (timeline; not injected)\n');
      if (it.occurs_from_ts != null) io.out(`  occurs: ${fmtTs(it.occurs_from_ts)} .. ${fmtTs(it.occurs_to_ts)}   precision: ${it.occurs_precision ?? '-'}\n`);
      io.out(`  use_count: ${it.use_count}   last_used_tick: ${it.last_used_tick ?? '-'}   created_tick: ${it.created_tick}   updated: ${fmtTs(it.updated_ts)}\n`);
      if (d.queued) io.out(`  rewrite queue: ${d.queued.reason} (since ${fmtTs(d.queued.queued_ts)})\n`);
      io.out(`Evidence (${d.evidence.length}):\n`);
      if (!d.evidence.length) io.out('  (none: evidence expired)\n');
      for (const e of d.evidence) {
        const r = e.record;
        io.out(`  ${e.relation} ${e.record_id}${r ? `  ${fmtTs(r.ts)}  ${r.source}  tick ${r.tick}` : '  (record missing)'}\n`);
        if (r) io.out(`    ${r.content.replace(/\n/g, '\n    ')}\n`);
      }
      if (d.children.length) {
        io.out(`Children (${d.children.length}):\n`);
        for (const c of d.children) io.out(`  ${itemLine(c)}\n`);
      }
      io.out(`Audit (${d.audit.length}):\n`);
      for (const a of d.audit) io.out(`  ${fmtTs(a.ts)}  ${a.actor}  ${a.action}${a.before ? `  before=${a.before}` : ''}${a.after ? `  after=${a.after}` : ''}\n`);
      return EXIT_OK;
    }
    case 'injections': {
      const list = listInjections(db, { limit: parseLimit(f.limit) ?? 10, session: f.session });
      if (!list.length) return nothing(io, 'No injections logged.');
      for (const i of list) {
        io.out(
          `${i.injection_id}  ${fmtTs(i.ts)}  tick ${i.tick ?? '-'}  session ${i.session_id}  record ${i.record_id}  ` +
            `${i.items.length} item(s)  ${i.token_estimate} tokens${i.handoff_from ? `  handoff from ${i.handoff_from}` : ''}\n`,
        );
        for (const line of traceLines(i.items)) io.out(`  ${line}\n`);
      }
      return EXIT_OK;
    }
    case 'injection': {
      const id = need(rest[0], 'injection_id');
      const i = getInjection(db, id);
      if (!i) return nothing(io, `Injection not found: ${id}`);
      io.out(`Injection ${i.injection_id}  ${fmtTs(i.ts)}  tick ${i.tick ?? '-'}  session ${i.session_id}  record ${i.record_id}\n`);
      io.out(`  tokens: ${i.token_estimate}   snapshot: ${i.snapshot_id ?? '-'}   handoff from: ${i.handoff_from ?? '-'}\n`);
      io.out(`  recalled items (${i.items.length}):\n`);
      const traced = traceLines(i.items);
      if (traced.length) for (const line of traced) io.out(`    ${line}\n`);
      else for (const x of i.items) io.out(`    ${x.item_id}  score ${x.score}${x.via ? `  ${x.via}` : ''}\n`);
      if (i.staging_ids.length) io.out(`  staging directives: ${i.staging_ids.join(', ')}\n`);
      io.out('Rendered:\n');
      io.out(`${i.rendered}\n`);
      return EXIT_OK;
    }
    case 'profile': {
      const p = currentProfile(db);
      // What a new session gets now: a stale snapshot is replaced by a deterministic render (M-fix-12).
      const frozen = frozenProfile(db);
      // Private items never enter the profile (06 §6.2); say so, so their absence is not mistaken for loss.
      const privN = (db.prepare("SELECT count(*) n FROM items WHERE tier = 'memory' AND visibility = 'private' AND status IN ('candidate','tentative','confirmed','contested')").get() as { n: number }).n;
      const hint = () => privN && io.out(`${privN} private item${privN === 1 ? ' is' : 's are'} not in the profile; ${privN === 1 ? 'it is' : 'they are'} recalled on matching topics (inspect items --visibility private).\n`);
      if (frozen.snapshot_id === null && (frozen.profile || p.snapshot)) {
        io.out(`Deterministic render in use (no valid model-written snapshot; rebuild pending)  ${frozen.profileItemIds.length} item(s)\n`);
        io.out(`${frozen.profile}\n`);
        if (p.snapshot) io.out(`(latest stored snapshot ${p.snapshot.snapshot_id} from ${fmtTs(p.snapshot.created_ts)} is stale and not used)\n`);
        hint();
        return EXIT_OK;
      }
      if (!p.snapshot) {
        hint();
        return nothing(io, `No profile snapshot.${p.dirty ? ' (profile_dirty is set: the compiler has to rebuild it)' : ''}`);
      }
      io.out(`Profile snapshot ${p.snapshot.snapshot_id}  ${fmtTs(p.snapshot.created_ts)}  ${p.snapshot.item_ids.length} item(s)${p.dirty ? '  [dirty: rebuild pending]' : ''}\n`);
      io.out(`${p.snapshot.content}\n`);
      hint();
      return EXIT_OK;
    }
    case 'queue': {
      const q = listQueue(db);
      if (!q.length) return nothing(io, 'Rewrite queue is empty.');
      for (const e of q) {
        io.out(`${e.reason === 'forget_locked' ? 'NEEDS YOU' : 'rewrite  '}  ${e.item_id}  ${e.reason}  queued ${fmtTs(e.queued_ts)}${e.locked ? '  [locked]' : ''}  ${e.gist}\n`);
      }
      if (q.some((e) => e.reason === 'forget_locked')) io.out('forget_locked: the compiler cannot change these; edit or forget them yourself.\n');
      return EXIT_OK;
    }
    case 'report': {
      if (rest.length) throw new UsageError('inspect report takes options (--json, --out, --include-private, --limit), not positional arguments');
      const limit = parseLimit(f.limit);
      const snap = buildAuditSnapshot(db, storePath, {
        includePrivate: !!f['include-private'],
        ...(limit ? { itemLimit: limit, injectionLimit: limit } : {}),
        env: io.env,
      });
      const body = f.json ? JSON.stringify(snap, null, 2) + '\n' : renderDashboardHtml(snap);
      if (f.out) {
        writeFileSync(f.out, body, { encoding: 'utf8', mode: 0o600 });
        chmodSync(f.out, 0o600);
        io.out(`Wrote read-only audit ${f.json ? 'JSON' : 'HTML'} report to ${f.out} (owner-only permissions)\n`);
        return EXIT_OK;
      }
      io.out(body);
      return EXIT_OK;
    }
    case 'web': {
      if (rest.length) throw new UsageError('inspect web takes options (--port, --include-private, --limit), not positional arguments');
      const limit = parseLimit(f.limit);
      let port: number | undefined;
      if (f.port !== undefined) {
        port = Number(f.port);
        if (!Number.isInteger(port) || port < 0 || port > 65535) throw new UsageError(`invalid --port: ${f.port}`);
      }
      if (db.isOpen) db.close();
      const srv = await startDashboardServer(storePath, {
        ...(port !== undefined && { port }),
        includePrivate: !!f['include-private'],
        ...(limit ? { itemLimit: limit, injectionLimit: limit } : {}),
        env: io.env,
      });
      io.out(`Read-only local audit dashboard listening on 127.0.0.1:${srv.port}\n`);
      io.out(`Open: ${srv.url}\n`);
      io.out(
        f['include-private']
          ? 'Privacy: private memories visible (sealed still hidden).\n'
          : 'Privacy: private and sealed memories masked (pass --include-private to reveal private).\n',
      );
      io.out('Press Ctrl+C to stop.\n');
      await new Promise<void>((resolveWait) => {
        const stop = () => {
          process.off('SIGINT', stop);
          process.off('SIGTERM', stop);
          void srv.close().finally(resolveWait);
        };
        process.once('SIGINT', stop);
        process.once('SIGTERM', stop);
      });
      return EXIT_OK;
    }
    default:
      throw new UsageError(sub ? `unknown inspect target: ${sub}` : 'inspect needs a target');
  }
}

function itemLine(it: ItemSummary): string {
  const level = privacyClass(it);
  const flags = [it.tier === 'agenda' ? 'agenda' : '', it.visibility !== 'open' ? it.visibility : '', level !== 'c1' ? level : '', it.locked ? 'locked' : '', it.suppressed ? 'suppressed' : '', it.evidence_expired ? 'evidence expired' : ''].filter(Boolean);
  return `${it.item_id}  ${it.partition}/${it.kind}  ${it.status}  imp ${it.importance}${flags.length ? `  [${flags.join(', ')}]` : ''}  ${it.gist}`;
}

// ---- forget (keepsake mode) and the notebook ----

function toNotebook(db: Db, io: CliIo, id: string, rest: string[]): number {
  if (rest.length > 1) throw new UsageError('forget item takes one id');
  if (!showItem(db, id)) return nothing(io, `Item not found: ${id}`);
  if (isExperienceForgotten(db, id)) return nothing(io, `Already in the notebook: ${id}`);
  io.out('Into your notebook (hidden from the assistant, the compiler and search; only you can see it):\n');
  for (const it of notebookLineage(db, id)) io.out(`  - ${it.item_id}  ${it.kind}  ${it.gist}\n`);
  const r = forgetToNotebook(db, id)!;
  io.out(`Forgotten: ${r.items} item(s) hidden, their words hidden in ${r.records} record(s).\n`);
  io.out(`Bring it back: valise notebook restore ${id}   Delete for good: valise notebook delete ${id}\n`);
  return EXIT_OK;
}

async function notebook(db: Db, io: CliIo, sub: string | undefined, rest: string[], f: Flags): Promise<number> {
  switch (sub ?? 'list') {
    case 'list': {
      const entries = notebookEntries(db);
      if (!entries.length) return nothing(io, 'The notebook is empty.');
      for (const e of entries) io.out(`${e.item_id}  ${e.kind}${e.visibility !== 'open' ? ` [${e.visibility}]` : ''}  ${e.gist}\n`);
      return EXIT_OK;
    }
    case 'restore': {
      const id = need(rest[0], 'item_id');
      const r = restoreFromNotebook(db, id);
      if (!r) return nothing(io, `Not in the notebook: ${id}`);
      io.out(`Restored ${r.items} item(s); the assistant can use them again.\n`);
      return EXIT_OK;
    }
    case 'delete': {
      if (f.all ? rest.length : rest.length !== 1) throw new UsageError('notebook delete takes one item_id, or --all');
      const ids = notebookDeleteTargets(db, f.all ? 'all' : rest[0]!);
      if (!ids.length) return nothing(io, f.all ? 'The notebook is empty.' : `Not in the notebook: ${rest[0]}`);
      return await purgeConfirmed(db, io, { type: 'items', itemIds: ids }, `${ids.length} notebook item(s) and the records they came from`, f);
    }
    default:
      throw new UsageError(`unknown notebook command: ${sub}`);
  }
}

// ---- delete (and forget in simple mode): physical, cannot be undone ----

async function forget(db: Db, io: CliIo, sub: string | undefined, rest: string[], f: Flags, tz: string): Promise<number> {
  let target: ForgetTarget;
  let what: string;
  switch (sub) {
    case 'item': {
      const id = need(rest[0], 'item_id');
      if (rest.length > 1) throw new UsageError('forget item takes one id');
      if (!showItem(db, id)) return nothing(io, `Item not found: ${id}`);
      target = { type: 'item', itemId: id };
      what = `item ${id} and the records it came from`;
      break;
    }
    case 'record': {
      if (!rest.length) throw new UsageError('delete record needs at least one record_id');
      const known = rest.filter((id) => db.prepare('SELECT 1 FROM records WHERE record_id = ?').get(id));
      for (const id of rest) if (!known.includes(id)) io.err(`warning: record not found: ${id}\n`);
      if (!known.length) return nothing(io, 'No such records.');
      target = { type: 'records', recordIds: known };
      what = `${known.length} record(s)`;
      break;
    }
    case 'range': {
      if (rest.length) throw new UsageError('delete range takes --from / --to, not positional arguments');
      if (f.from === undefined && f.to === undefined) throw new UsageError('delete range needs --from and/or --to');
      const fromTs = f.from === undefined ? 0 : parseTime(f.from, '--from', tz);
      const toTs = f.to === undefined ? nowTs() + 1 : parseTime(f.to, '--to', tz);
      if (toTs <= fromTs) throw new UsageError('--to must be after --from');
      target = { type: 'range', fromTs, toTs };
      what = `everything from ${fmtTs(fromTs)} up to (not including) ${f.to === undefined ? 'now' : fmtTs(toTs)}`;
      break;
    }
    default:
      throw new UsageError(sub ? `unknown delete target: ${sub}` : 'delete needs a target: item, record or range');
  }

  return await purgeConfirmed(db, io, target, what, f);
}

async function purgeConfirmed(db: Db, io: CliIo, target: ForgetTarget, what: string, f: Flags): Promise<number> {
  const p = previewForget(db, target);
  if (!p.matched) return nothing(io, 'Nothing matched; nothing to delete.');
  printPreview(io, what, p);

  if (!f.yes) {
    const ok = await io.confirm('Delete this for good? This cannot be undone. [y/N] ');
    if (!ok) {
      io.out('Aborted. Nothing was deleted.\n');
      return EXIT_ERROR;
    }
  }
  const res = executeForget(db, target);
  printResult(io, res);
  return EXIT_OK;
}

function printPreview(io: CliIo, what: string, p: ForgetPreview): void {
  const r = p.result;
  io.out(`This will delete ${what} for good:\n`);
  io.out(`  raw records deleted (with the assistant replies of those turns): ${r.records}\n`);
  io.out(`  items deleted: ${r.itemsDeleted}\n`);
  for (const b of p.deleted) io.out(`    - ${briefLine(b)}\n`);
  io.out(`  items kept and queued for rewrite: ${r.itemsQueuedForRewrite}\n`);
  for (const b of p.queuedForRewrite) io.out(`    - ${briefLine(b)}\n`);
  io.out(`  locked items queued for you (forget_locked): ${r.itemsQueuedForUser}\n`);
  for (const b of p.queuedForUser) io.out(`    - ${briefLine(b)}\n`);
  io.out(`  profile snapshots dropped: ${r.snapshotsDropped}\n`);
  io.out(`  injection logs dropped: ${r.injectionsDropped}\n`);
  io.out(`  feedback rows dropped: ${r.feedbackDropped}\n`);
  printSweep(io, r);
  if (p.expiredChildrenDeleted.length) {
    io.out(`WARNING: ${p.expiredChildrenDeleted.length} item(s) with expired evidence (no records left) go with their parent and cannot be rebuilt:\n`);
    for (const b of p.expiredChildrenDeleted) io.out(`    - ${briefLine(b)}\n`);
  }
  if (p.lockedDeleted.length) {
    io.out(`WARNING: ${p.lockedDeleted.length} locked item(s) will be deleted:\n`);
    for (const b of p.lockedDeleted) io.out(`    - ${briefLine(b)}\n`);
  }
}

function printResult(io: CliIo, r: ForgetResult): void {
  io.out('Deleted for good.\n');
  io.out(
    `  records: ${r.records}   items deleted: ${r.itemsDeleted}   queued for rewrite: ${r.itemsQueuedForRewrite}   queued for you: ${r.itemsQueuedForUser}\n` +
      `  snapshots dropped: ${r.snapshotsDropped}   injections dropped: ${r.injectionsDropped}   feedback dropped: ${r.feedbackDropped}\n`,
  );
  printSweep(io, r);
  io.out(`  walResidue: ${r.walResidue}   (an old copy in the write-ahead log file; other records are listed above)\n`);
  if (r.walResidue) {
    io.out('WARNING: the write-ahead log could not be truncated (another process has the store open). Close other readers and run any command again, or this removal may still be recoverable from the WAL file.\n');
  }
}

// The sweep (04 §4.6) shows which unit matched only by its length and kind, never its text.
function printSweep(io: CliIo, r: ForgetResult): void {
  const skipped = r.sweepUnitsSupported ? ` (${r.sweepUnitsSupported} unit${r.sweepUnitsSupported === 1 ? '' : 's'} skipped: still in a surviving record)` : '';
  io.out(`  of the queued items, found by the forget-time sweep (verbatim copies without lineage): ${r.itemsQueuedBySweep}${skipped}\n`);
  for (const h of r.sweepHits) io.out(`    - ${h.item_id}  matched a ${h.unit_len}-char ${h.unit_kind} unit\n`);
  io.out('  Note: only verbatim copies are found. Paraphrased content is not tracked; check with `valise inspect items --text <words>`.\n');
  // docs/06 §6.5: forgetting reaches only this store.
  io.out('  Note: copies kept by the host (for example host session transcripts) are not touched; delete them in the host.\n');
}

function briefLine(b: ItemBrief): string {
  return `${b.item_id}  ${b.kind}${b.locked ? ' [locked]' : ''}${b.evidence_expired ? ' [evidence expired]' : ''}  ${b.gist}`;
}

// ---- helpers ----

/** Why each item was injected (service injections log trigger, gate, channels and score parts; older rows do not). */
function traceLines(items: { item_id: string; score: number; via?: string; visibility?: string }[]): string[] {
  return (items as (typeof items[number] & { trigger?: string; gate?: string; channels?: string[]; parts?: Record<string, number> })[])
    .filter((x) => x.trigger)
    .map((x) => {
      const parts = x.parts ? '  parts ' + Object.entries(x.parts).map(([k, v]) => `${k}=${v}`).join(' ') : '';
      return `${x.item_id}  trigger ${x.trigger}  gate ${x.gate}  score ${Math.round(x.score * 1000) / 1000}` +
        `${x.channels?.length ? `  via ${x.channels.join('+')}` : ''}${x.via ? `  ${x.via}` : ''}${parts}`;
    });
}

function nothing(io: CliIo, msg: string): number {
  io.out(`${msg}\n`);
  return EXIT_NOTHING;
}

function need(v: string | undefined, name: string): string {
  if (!v) throw new UsageError(`missing <${name}>`);
  return v;
}

function parseLimit(s: string | undefined): number | undefined {
  if (s === undefined) return undefined;
  const n = Number(s);
  if (!Number.isInteger(n) || n < 1) throw new UsageError(`invalid --limit: ${s}`);
  return n;
}

/**
 * Epoch seconds; `YYYY-MM-DD` as the start of that local day in `tz`; `YYYY-MM-DD[T ]HH:MM[:SS]` without an
 * offset as local time in `tz`; anything with `Z` or `±HH:MM` as that absolute instant. DST-correct: a local
 * time that does not exist (a spring-forward gap, e.g. midnight in America/Santiago on 2026-09-06) gives the
 * first valid instant after it; one that happens twice gives the first (M-final F14, M-final-2 N11).
 * `tz` defaults to the system time zone.
 */
export function parseTime(s: string, flag = 'time', tz: string = Intl.DateTimeFormat().resolvedOptions().timeZone): number {
  if (/^\d+$/.test(s)) return Number(s);
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?)?$/.exec(s);
  if (m) {
    const [y, mo, d, h, mi, sec] = [1, 2, 3, 4, 5, 6].map((i) => Number(m[i] ?? 0)) as [number, number, number, number, number, number];
    const wall = Date.UTC(y, mo - 1, d, h, mi, sec) / 1000;
    const back = new Date(wall * 1000);
    if (Number.isNaN(wall) || back.getUTCDate() !== d || back.getUTCHours() !== h || back.getUTCMinutes() !== mi || h > 23 || sec > 59) {
      throw new UsageError(`invalid ${flag}: ${s}`);
    }
    return localToInstant(wall, tz);
  }
  const ms = Date.parse(s);
  if (Number.isNaN(ms)) throw new UsageError(`invalid ${flag}: ${s}`);
  return Math.floor(ms / 1000);
}

/** Wall-clock offset of `tz` at `ts`, in seconds (local minus UTC). */
function offsetAt(ts: number, tz: string): number {
  const p = localParts(ts, tz);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute) / 1000 - Math.floor(ts / 60) * 60;
}

/** Local wall time of `ts` in `tz`, as seconds on the UTC scale (for comparing with a wanted wall time). */
function wallAt(ts: number, tz: string): number {
  return ts + offsetAt(ts, tz);
}

/**
 * The first instant whose wall time in `tz` is at or after `wall` (wall time as seconds on the UTC scale).
 * Tries the offsets in force half a day before, at, and half a day after; one of them is right for any zone
 * with at most one change in that window.
 */
function localToInstant(wall: number, tz: string): number {
  const cands = [wall - 43_200, wall, wall + 43_200].map((probe) => wall - offsetAt(probe, tz));
  const ok = cands.filter((t) => wallAt(t, tz) >= wall).sort((a, b) => a - b);
  return ok[0] ?? Math.max(...cands);
}

function fmtTs(ts: number | null | undefined): string {
  return ts == null ? '-' : new Date(ts * 1000).toISOString().replace('.000Z', 'Z');
}

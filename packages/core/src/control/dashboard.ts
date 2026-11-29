// Local read-only audit dashboard and snapshot builder (R3).
// Zero external dependencies: builds a structured JSON snapshot, renders a self-contained single-file HTML view,
// and optionally serves read-only HTTP strictly on 127.0.0.1 with per-launch token authentication.

import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { resolve } from 'node:path';
import { CUE_STATE_FLAG } from '../compile/cues.ts';
import { pendingExperienceUserTurns } from '../compile/experience.ts';
import { frozenProfile } from '../compile/profile.ts';
import { mainPrincipal } from '../iam/builtin.ts';
import { CARE_HEADER, selectCare } from '../retrieve/care.ts';
import { resolveEmbedding } from '../retrieve/embedding.ts';
import { resolveRerank } from '../retrieve/rerank.ts';
import {
  COMPILE_STATE_FLAG,
  compileRoute,
  highReasoningPasses,
  localRegistration,
  passConfigFor,
  routeFingerprint,
  routeProblem,
} from '../service/batch-compile.ts';
import {
  compileConfigured,
  effectiveCues,
  loadServiceConfig,
  resolveBudgets,
  serviceConfigPath,
  type ReasoningEffort,
  type ServiceConfig,
} from '../service/config.ts';
import { resolvePreset, type PresetName, type PresetValues } from '../service/presets.ts';
import { getFlag, nowTs, openStore, type Db } from '../store/db.ts';
import type { ItemRow, Visibility } from '../store/items.ts';
import { indexEligiblePeople, listPeople, personAliases, personSessions, personSubject } from '../store/people.ts';
import { currentProfile, listInjections, listQueue, type InjectionSummary } from './inspect.ts';

export const AUDIT_SCHEMA = 'valise.audit.v1';
const SEALED_PLACEHOLDER = '[sealed memory hidden]';
const PRIVATE_PLACEHOLDER = '[private memory hidden — pass --include-private to view]';
const PRIVATE_SECTION_PLACEHOLDER = '[private memories hidden — pass --include-private to view]';

export interface AuditSnapshotOptions {
  includePrivate?: boolean;
  itemLimit?: number;
  injectionLimit?: number;
  batchLimit?: number;
  env?: Record<string, string | undefined>;
  now?: number;
}

export interface PassTierSnapshot {
  model: string | null;
  reasoning_effort: ReasoningEffort | 'none';
}

export interface AuditItemView {
  item_id: string;
  partition: string;
  kind: string;
  category: string | null;
  subject: string;
  status: string;
  visibility: Visibility;
  importance: number;
  use_count: number;
  evidence_count: number;
  cue_count: number;
  locked: boolean;
  suppressed: boolean;
  in_notebook: boolean;
  /** AG-1: 'agenda' rows are dated events and plans, never injected in AG-1. */
  tier: 'memory' | 'agenda';
  occurs_from_ts: number | null;
  occurs_to_ts: number | null;
  occurs_precision: string | null;
  valid_from_ts: number | null;
  valid_to_ts: number | null;
  created_tick: number;
  updated_ts: number;
  gist: string;
  detail: string | null;
  condition: string | null;
  redacted: boolean;
}

export interface AuditPersonItemView {
  item_id: string;
  kind: string;
  status: string;
  visibility: Visibility;
  importance: number;
  gist: string;
  condition: string | null;
  redacted: boolean;
}

export interface AuditPersonCard {
  person_id: string;
  display_name: string;
  relation: string | null;
  aliases: string[];
  status: string;
  mention_count: number;
  session_count: number;
  first_ts: number;
  last_ts: number;
  in_profile_index: boolean;
  items: AuditPersonItemView[];
}

export interface AuditBatchEntry {
  ts: number;
  location: string | null;
  records: number;
  created: number;
  superseded: number;
  rewritten: number;
  fallbacks: {
    change_dropped: number;
    profile_id_dropped: number;
    supersede_to_add: number;
  };
}

export interface AuditQueueView {
  item_id: string;
  reason: string;
  queued_ts: number;
  visibility: Visibility;
  gist: string;
  locked: boolean;
  redacted: boolean;
}

export interface AuditCareItemView {
  item_id: string;
  kind: string;
  category: string | null;
  importance: number;
  gist: string;
  condition: string | null;
  redacted: boolean;
}

export interface AuditInjectionItemView {
  item_id: string;
  score: number;
  visibility?: 'private';
  via?: string;
  trigger?: string;
  gate?: string;
  channels?: string[];
  parts?: Record<string, number>;
}

export interface AuditInjectionView extends Omit<InjectionSummary, 'items'> {
  items: AuditInjectionItemView[];
}

export interface AuditSnapshot {
  schema: typeof AUDIT_SCHEMA;
  generated_ts: number;
  include_private: boolean;
  overview: {
    store: string;
    config_path: string;
    mode: 'normal' | 'degraded';
    degraded: string[];
    preset: {
      name: PresetName;
      defaulted: boolean;
      overridden: (keyof PresetValues)[];
      values: PresetValues;
    };
    compile: {
      configured: boolean;
      host: string | null;
      model: string | null;
      api_key_env: string | null;
      api_key_set: boolean;
      location: 'local' | 'cloud' | null;
      problem: string | null;
      tiers: {
        compile: PassTierSnapshot;
        cue: PassTierSnapshot;
        use: PassTierSnapshot;
      };
      high_reasoning_passes: ('compile' | 'cue' | 'use')[];
      state: { state: string; attempts?: number; error?: string; ts?: number } | null;
      pending_user_turns: number;
    };
    cues: {
      enabled: boolean;
      ok_count: number;
      state: { state: string; attempts?: number; error?: string; ts?: number } | null;
    };
    embedding: {
      configured: boolean;
      model: string | null;
    };
    rerank: {
      configured: boolean;
      model: string | null;
    };
    hosts: {
      agent: string;
      sessions: number;
      turns: number;
      last_ts: number | null;
      mode: string | null;
      entries: string[];
    }[];
    counts: {
      items_total: number;
      /** Memory-tier active items (AG-1); agenda rows are counted in agenda_active. */
      items_active: number;
      agenda_active: number;
      by_visibility: { open: number; private: number; sealed: number };
      by_status: Record<string, number>;
      people_total: number;
      people_confirmed: number;
      notebook: number;
      rewrite_queue: number;
    };
  };
  tokens: {
    compile: { calls: number; tokens: number };
    cue: { calls: number; tokens: number };
    use: { calls: number; tokens: number };
    total_calls: number;
    total_tokens: number;
  };
  batches: {
    summary: {
      count: number;
      change_dropped: number;
      profile_id_dropped: number;
      supersede_to_add: number;
    };
    recent: AuditBatchEntry[];
  };
  resident: {
    mode: 'snapshot' | 'deterministic' | 'empty';
    snapshot_id: string | null;
    dirty: boolean;
    item_ids: string[];
    profile: string;
    has_constraints: boolean;
    private_excluded_count: number;
  };
  care: {
    enabled: boolean;
    budget: number;
    eligible: number;
    selected: number;
    items: AuditCareItemView[];
  };
  people: AuditPersonCard[];
  items: AuditItemView[];
  injections: AuditInjectionView[];
  queue: AuditQueueView[];
}

function parseJsonObject<T>(raw: string | undefined | null): T | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' ? (parsed as T) : null;
  } catch {
    return null;
  }
}

function parseStringArray(raw: string | undefined | null): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

function redactItemFields(
  visibility: Visibility,
  includePrivate: boolean,
  row: { gist: string; detail?: string | null; condition?: string | null },
): { gist: string; detail: string | null; condition: string | null; redacted: boolean } {
  if (visibility === 'sealed') {
    return { gist: SEALED_PLACEHOLDER, detail: null, condition: null, redacted: true };
  }
  if (visibility === 'private' && !includePrivate) {
    return { gist: PRIVATE_PLACEHOLDER, detail: null, condition: null, redacted: true };
  }
  return {
    gist: row.gist,
    detail: row.detail ?? null,
    condition: row.condition ?? null,
    redacted: false,
  };
}

function redactRenderedInjection(rendered: string): string {
  let out = rendered.replace(
    /<memory-private>[\s\S]*?<\/memory-private>/g,
    `<memory-private>\n${PRIVATE_SECTION_PLACEHOLDER}\n</memory-private>`,
  );
  if (out.includes(CARE_HEADER)) {
    const escapedHeader = CARE_HEADER.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    out = out.replace(
      new RegExp(`${escapedHeader}[\\s\\S]*?(?=\\n</memory-profile>|$)`),
      `${CARE_HEADER}\n${PRIVATE_SECTION_PLACEHOLDER}`,
    );
  }
  return out;
}

function compileHostFromUrl(baseUrl: string | undefined): string | null {
  if (!baseUrl) return null;
  try {
    return new URL(baseUrl).host;
  } catch {
    return '(invalid url)';
  }
}

function buildHostsOverview(db: Db): AuditSnapshot['overview']['hosts'] {
  const flags = db
    .prepare(`SELECT name, value FROM flags WHERE name LIKE 'host_entries:%' OR name LIKE 'host_mode:%'`)
    .all() as { name: string; value: string }[];
  const agents = db
    .prepare(
      `SELECT v.agent, count(DISTINCT v.session_id) AS sessions, count(t.record_id) AS turns, max(v.last_active_ts) AS last_ts
       FROM v2_sessions v LEFT JOIN v2_turns t ON t.session_id = v.session_id
       GROUP BY v.agent ORDER BY v.agent`,
    )
    .all() as { agent: string; sessions: number; turns: number; last_ts: number | null }[];
  const names = [...new Set([...agents.map((a) => a.agent), ...flags.map((f) => f.name.slice(f.name.indexOf(':') + 1))])].sort();
  return names.map((agent) => {
    const a = agents.find((x) => x.agent === agent);
    const mode = flags.find((f) => f.name === `host_mode:${agent}`)?.value ?? null;
    const entries = parseStringArray(flags.find((f) => f.name === `host_entries:${agent}`)?.value);
    return {
      agent,
      sessions: a?.sessions ?? 0,
      turns: a?.turns ?? 0,
      last_ts: a?.last_ts ?? null,
      mode,
      entries,
    };
  });
}

function buildTokenLedger(db: Db): AuditSnapshot['tokens'] {
  const rows = db
    .prepare(`SELECT action, after FROM audit_log WHERE action IN ('compile_usage', 'cue_pass', 'use_pass') AND after IS NOT NULL`)
    .all() as { action: string; after: string }[];
  const ledger = {
    compile: { calls: 0, tokens: 0 },
    cue: { calls: 0, tokens: 0 },
    use: { calls: 0, tokens: 0 },
  };
  for (const r of rows) {
    const parsed = parseJsonObject<{ calls?: number; usage?: { total_tokens?: number } }>(r.after);
    if (!parsed) continue;
    const key = r.action === 'compile_usage' ? 'compile' : r.action === 'cue_pass' ? 'cue' : 'use';
    const calls = r.action === 'compile_usage' ? 1 : Number(parsed.calls ?? 0);
    const tok = Number(parsed.usage?.total_tokens ?? 0);
    if (Number.isFinite(calls)) ledger[key].calls += calls;
    if (Number.isFinite(tok)) ledger[key].tokens += tok;
  }
  const total_calls = ledger.compile.calls + ledger.cue.calls + ledger.use.calls;
  const total_tokens = ledger.compile.tokens + ledger.cue.tokens + ledger.use.tokens;
  return { ...ledger, total_calls, total_tokens };
}

function buildBatchesSummary(db: Db, limit: number): AuditSnapshot['batches'] {
  const rows = db
    .prepare(`SELECT ts, after FROM audit_log WHERE action = 'experience_batch' AND after IS NOT NULL ORDER BY rowid DESC LIMIT ?`)
    .all(limit) as { ts: number; after: string }[];
  let changeDropped = 0;
  let profileIdDropped = 0;
  let supersedeToAdd = 0;
  const recent: AuditBatchEntry[] = [];
  for (const r of rows) {
    const d = parseJsonObject<{
      location?: string;
      records?: number;
      created?: number;
      superseded?: number;
      rewritten?: number;
      fallbacks?: { change_dropped?: number; profile_id_dropped?: number; supersede_to_add?: number };
    }>(r.after);
    if (!d) continue;
    const cd = Number(d.fallbacks?.change_dropped ?? 0) || 0;
    const pid = Number(d.fallbacks?.profile_id_dropped ?? 0) || 0;
    const sta = Number(d.fallbacks?.supersede_to_add ?? 0) || 0;
    changeDropped += cd;
    profileIdDropped += pid;
    supersedeToAdd += sta;
    recent.push({
      ts: r.ts,
      location: typeof d.location === 'string' ? d.location : null,
      records: Number(d.records ?? 0) || 0,
      created: Number(d.created ?? 0) || 0,
      superseded: Number(d.superseded ?? 0) || 0,
      rewritten: Number(d.rewritten ?? 0) || 0,
      fallbacks: { change_dropped: cd, profile_id_dropped: pid, supersede_to_add: sta },
    });
  }
  return {
    summary: {
      count: recent.length,
      change_dropped: changeDropped,
      profile_id_dropped: profileIdDropped,
      supersede_to_add: supersedeToAdd,
    },
    recent,
  };
}

/** Build a complete read-only audit snapshot of the store, privacy-filtered by `includePrivate`. */
export function buildAuditSnapshot(db: Db, storePath: string, opts: AuditSnapshotOptions = {}): AuditSnapshot {
  const includePrivate = !!opts.includePrivate;
  const itemLimit = Math.max(1, opts.itemLimit ?? 200);
  const injectionLimit = Math.max(1, opts.injectionLimit ?? 30);
  const batchLimit = Math.max(1, opts.batchLimit ?? 25);
  const env = opts.env ?? {};
  const now = opts.now ?? nowTs();

  const cfg: ServiceConfig = loadServiceConfig(storePath);
  const preset = resolvePreset(cfg);
  const budgets = resolveBudgets(cfg);
  const compileCfg = cfg.compile;
  const configured = compileConfigured(cfg);
  const apiKeyEnv = typeof compileCfg?.api_key_env === 'string' && compileCfg.api_key_env ? compileCfg.api_key_env : null;
  const apiKeySet = !!(apiKeyEnv && env[apiKeyEnv]?.trim());
  const registered = localRegistration(db);
  const compileLoc: 'local' | 'cloud' | null = !configured
    ? null
    : registered !== null && registered === routeFingerprint(compileCfg)
      ? 'local'
      : 'cloud';
  const route = configured ? compileRoute(compileCfg, env, registered) : null;
  const compileState = parseJsonObject<{ state: string; attempts?: number; error?: string; ts?: number }>(
    getFlag(db, COMPILE_STATE_FLAG),
  );
  const cueState = parseJsonObject<{ state: string; attempts?: number; error?: string; ts?: number }>(
    getFlag(db, CUE_STATE_FLAG),
  );
  const cuesEnabled = configured && effectiveCues(cfg);
  const cueOkCount = (db.prepare(`SELECT count(*) AS n FROM item_cues WHERE status = 'ok'`).get() as { n: number }).n;

  const degraded: string[] = [];
  if (!configured) degraded.push('compile off (not configured): new facts are kept as raw text only');
  else if (!route) degraded.push(`compile off: ${routeProblem(compileCfg, env) ?? 'the route is rejected'}`);
  else if (compileState?.state === 'failed') degraded.push(`compile failing (${compileState.error ?? 'error'})`);
  else if (compileState?.state === 'held') degraded.push(`compile held: a host is in shadow mode (${compileState.error ?? 'shadow'})`);
  if (!cfg.embedding) degraded.push('recall is lexical only (no embeddings configured)');

  const resolvedEmb = cfg.embedding ? resolveEmbedding(cfg.embedding) : null;
  const resolvedRerank = cfg.rerank ? resolveRerank(cfg.rerank) : null;

  const statusRows = db.prepare(`SELECT status, count(*) AS n FROM items GROUP BY status`).all() as { status: string; n: number }[];
  const byStatus: Record<string, number> = {
    candidate: 0,
    tentative: 0,
    confirmed: 0,
    contested: 0,
    superseded: 0,
    archived: 0,
  };
  let itemsTotal = 0;
  for (const r of statusRows) {
    byStatus[r.status] = r.n;
    itemsTotal += r.n;
  }
  const activeVisRows = db
    .prepare(`SELECT visibility, count(*) AS n FROM items WHERE tier = 'memory' AND status IN ('candidate','tentative','confirmed','contested') GROUP BY visibility`)
    .all() as { visibility: Visibility; n: number }[];
  const byVisibility = { open: 0, private: 0, sealed: 0 };
  let itemsActive = 0;
  // AG-1: agenda rows are counted apart; by_visibility and items_active stay memory-tier (the resident profile's pool).
  const agendaActive = (db.prepare(`SELECT count(*) AS n FROM items WHERE tier = 'agenda' AND status IN ('candidate','tentative','confirmed','contested')`)
    .get() as { n: number }).n;
  for (const r of activeVisRows) {
    if (r.visibility in byVisibility) byVisibility[r.visibility] = r.n;
    itemsActive += r.n;
  }

  const peopleRows = listPeople(db);
  const peopleConfirmed = peopleRows.filter((p) => p.status === 'confirmed').length;
  const notebookCount = (db.prepare(`SELECT count(*) AS n FROM experience_forgotten_items`).get() as { n: number }).n;
  const queueCount = (db.prepare(`SELECT count(*) AS n FROM rewrite_queue`).get() as { n: number }).n;

  const tierOf = (pass: 'compile' | 'cue' | 'use'): PassTierSnapshot => {
    if (!configured) return { model: null, reasoning_effort: 'none' };
    const p = passConfigFor(compileCfg, pass);
    return { model: p.model ?? null, reasoning_effort: p.reasoning_effort ?? 'none' };
  };

  // Resident profile + private care summary
  const profView = currentProfile(db);
  const frozen = frozenProfile(db, budgets.profile_tokens);
  const residentMode: 'snapshot' | 'deterministic' | 'empty' = !frozen.profile
    ? 'empty'
    : frozen.snapshot_id
      ? 'snapshot'
      : 'deterministic';

  const careEnabled = preset.values.main_policy === 'care' && budgets.care_tokens > 0;
  const careSel = careEnabled ? selectCare(db, mainPrincipal(preset.values.main_policy), now, budgets.care_tokens) : null;
  const careView: AuditSnapshot['care'] = careSel
    ? {
        enabled: true,
        budget: budgets.care_tokens,
        eligible: careSel.eligible,
        selected: careSel.items.length,
        items: careSel.items.map((it) => {
          const masked = redactItemFields(it.visibility, includePrivate, it);
          return {
            item_id: it.item_id,
            kind: it.kind,
            category: it.category ?? null,
            importance: it.importance,
            gist: masked.gist,
            condition: masked.condition,
            redacted: masked.redacted,
          };
        }),
      }
    : { enabled: false, budget: 0, eligible: 0, selected: 0, items: [] };

  // People cards
  const indexEligibleIds = new Set(indexEligiblePeople(db).map((p) => p.person_id));
  const personItemStmt = db.prepare(
    `SELECT item_id, kind, status, visibility, importance, gist, condition
     FROM items WHERE tier = 'memory' AND subject = ? AND status NOT IN ('archived', 'superseded')
     ORDER BY importance DESC, rowid DESC LIMIT 20`,
  );
  const people: AuditPersonCard[] = peopleRows.map((p) => {
    const rawItems = personItemStmt.all(personSubject(p.person_id)) as {
      item_id: string;
      kind: string;
      status: string;
      visibility: Visibility;
      importance: number;
      gist: string;
      condition: string | null;
    }[];
    return {
      person_id: p.person_id,
      display_name: p.display_name,
      relation: p.relation,
      aliases: personAliases(p),
      status: p.status,
      mention_count: p.mention_count,
      session_count: personSessions(p).length,
      first_ts: p.first_ts,
      last_ts: p.last_ts,
      in_profile_index: indexEligibleIds.has(p.person_id),
      items: rawItems.map((it) => {
        const masked = redactItemFields(it.visibility, includePrivate, it);
        return {
          item_id: it.item_id,
          kind: it.kind,
          status: it.status,
          visibility: it.visibility,
          importance: it.importance,
          gist: masked.gist,
          condition: masked.condition,
          redacted: masked.redacted,
        };
      }),
    };
  });

  // Items table
  const itemRows = db
    .prepare(
      `SELECT i.*,
              (SELECT count(*) FROM item_cues c WHERE c.item_id = i.item_id AND c.status = 'ok') AS cue_count,
              EXISTS (SELECT 1 FROM experience_forgotten_items f WHERE f.item_id = i.item_id) AS in_notebook
       FROM items i
       ORDER BY (i.status IN ('confirmed','tentative','candidate','contested')) DESC, i.importance DESC, i.updated_ts DESC, i.rowid DESC
       LIMIT ?`,
    )
    .all(itemLimit) as unknown as (ItemRow & { cue_count: number; in_notebook: number })[];
  const items: AuditItemView[] = itemRows.map((r) => {
    const masked = redactItemFields(r.visibility, includePrivate, r);
    return {
      item_id: r.item_id,
      partition: r.partition,
      kind: r.kind,
      category: r.category ?? null,
      subject: r.subject ?? 'user',
      status: r.status,
      visibility: r.visibility,
      importance: r.importance,
      use_count: r.use_count,
      evidence_count: r.evidence_count,
      cue_count: Number(r.cue_count ?? 0),
      locked: r.locked === 1,
      suppressed: r.suppressed === 1,
      in_notebook: r.in_notebook === 1,
      tier: r.tier ?? 'memory',
      occurs_from_ts: r.occurs_from_ts ?? null,
      occurs_to_ts: r.occurs_to_ts ?? null,
      occurs_precision: r.occurs_precision ?? null,
      valid_from_ts: r.valid_from_ts,
      valid_to_ts: r.valid_to_ts,
      created_tick: r.created_tick,
      updated_ts: r.updated_ts,
      gist: masked.gist,
      detail: masked.detail,
      condition: masked.condition,
      redacted: masked.redacted,
    };
  });

  // Recall injections
  const injections = listInjections(db, { limit: injectionLimit }).map((inj) => ({
    ...inj,
    rendered: includePrivate ? inj.rendered : redactRenderedInjection(inj.rendered),
  }));

  // Rewrite queue with visibility masking
  const queueVisStmt = db.prepare(`SELECT visibility FROM items WHERE item_id = ?`);
  const queue: AuditQueueView[] = listQueue(db).map((q) => {
    const vis = ((queueVisStmt.get(q.item_id) as { visibility?: Visibility } | undefined)?.visibility ?? 'open') as Visibility;
    const masked = redactItemFields(vis, includePrivate, { gist: q.gist });
    return {
      item_id: q.item_id,
      reason: q.reason,
      queued_ts: q.queued_ts,
      visibility: vis,
      gist: masked.gist,
      locked: q.locked,
      redacted: masked.redacted,
    };
  });

  return {
    schema: AUDIT_SCHEMA,
    generated_ts: now,
    include_private: includePrivate,
    overview: {
      store: resolve(storePath),
      config_path: serviceConfigPath(storePath),
      mode: degraded.length ? 'degraded' : 'normal',
      degraded,
      preset: {
        name: preset.name,
        defaulted: preset.defaulted,
        overridden: preset.overridden,
        values: preset.values,
      },
      compile: {
        configured,
        host: compileHostFromUrl(compileCfg?.base_url),
        model: compileCfg?.model ?? null,
        api_key_env: apiKeyEnv,
        api_key_set: apiKeySet,
        location: compileLoc,
        problem: configured ? routeProblem(compileCfg, env) : 'not configured',
        tiers: {
          compile: tierOf('compile'),
          cue: tierOf('cue'),
          use: tierOf('use'),
        },
        high_reasoning_passes: configured ? highReasoningPasses(compileCfg) : [],
        state: compileState,
        pending_user_turns: pendingExperienceUserTurns(db, {}),
      },
      cues: {
        enabled: cuesEnabled,
        ok_count: cueOkCount,
        state: cueState,
      },
      embedding: {
        configured: !!cfg.embedding,
        model: resolvedEmb?.model ?? null,
      },
      rerank: {
        configured: !!cfg.rerank,
        model: resolvedRerank?.model ?? null,
      },
      hosts: buildHostsOverview(db),
      counts: {
        items_total: itemsTotal,
        items_active: itemsActive,
        agenda_active: agendaActive,
        by_visibility: byVisibility,
        by_status: byStatus,
        people_total: peopleRows.length,
        people_confirmed: peopleConfirmed,
        notebook: notebookCount,
        rewrite_queue: queueCount,
      },
    },
    tokens: buildTokenLedger(db),
    batches: buildBatchesSummary(db, batchLimit),
    resident: {
      mode: residentMode,
      snapshot_id: frozen.snapshot_id,
      dirty: profView.dirty,
      item_ids: frozen.profileItemIds,
      profile: frozen.profile,
      has_constraints: frozen.profile.includes('Constraints:'),
      private_excluded_count: byVisibility.private,
    },
    care: careView,
    people,
    items,
    injections,
    queue,
  };
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function jsonForHtmlScript(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

export interface RenderDashboardOptions {
  liveApiPath?: string;
  liveToken?: string;
}

/**
 * Render a zero-dependency, single-file read-only HTML audit dashboard.
 * All dynamic data is serialized safely via `jsonForHtmlScript` and rendered through DOM `.textContent` nodes only.
 */
export function renderDashboardHtml(snapshot: AuditSnapshot, opts: RenderDashboardOptions = {}): string {
  const payload = jsonForHtmlScript(snapshot);
  const liveCfg = opts.liveApiPath && opts.liveToken
    ? jsonForHtmlScript({ path: opts.liveApiPath, token: opts.liveToken })
    : 'null';
  const genIso = new Date(snapshot.generated_ts * 1000).toISOString().replace('.000Z', 'Z');
  const titleText = `ValiseMemo Audit — ${snapshot.overview.preset.name} (${snapshot.overview.mode})`;

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(titleText)}</title>
<style>
  :root {
    --bg: #f6f7f9;
    --surface: #ffffff;
    --surface-2: #eef1f5;
    --border: #d8dee6;
    --text: #161c24;
    --muted: #5a6577;
    --accent: #1d4ed8;
    --ok-bg: #e7f6ec;
    --ok-fg: #136f34;
    --warn-bg: #fff5df;
    --warn-fg: #8a5200;
    --bad-bg: #fde8e8;
    --bad-fg: #9b1c1c;
    --priv-bg: #f3e8ff;
    --priv-fg: #6b21a8;
    --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    --sans: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --bg: #0d1117;
      --surface: #161b22;
      --surface-2: #1f2630;
      --border: #30363d;
      --text: #e6edf3;
      --muted: #8b949e;
      --accent: #60a5fa;
      --ok-bg: #112d1d;
      --ok-fg: #6ee7a0;
      --warn-bg: #32240c;
      --warn-fg: #f7c667;
      --bad-bg: #3b1416;
      --bad-fg: #fca5a5;
      --priv-bg: #2e1945;
      --priv-fg: #d8b4fe;
    }
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    font-family: var(--sans);
    background: var(--bg);
    color: var(--text);
    line-height: 1.5;
  }
  .wrap { max-width: 1180px; margin: 0 auto; padding: 20px 18px 48px; }
  header {
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    align-items: center;
    gap: 12px;
    padding-bottom: 14px;
    border-bottom: 1px solid var(--border);
    margin-bottom: 18px;
  }
  h1 { margin: 0; font-size: 20px; font-weight: 700; letter-spacing: -0.01em; }
  .sub { font-size: 13px; color: var(--muted); font-family: var(--mono); word-break: break-all; }
  .header-actions { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
  .badge {
    display: inline-block;
    padding: 2px 8px;
    border-radius: 999px;
    font-size: 12px;
    font-weight: 600;
    background: var(--surface-2);
    color: var(--text);
    border: 1px solid var(--border);
  }
  .badge.ok { background: var(--ok-bg); color: var(--ok-fg); border-color: transparent; }
  .badge.warn { background: var(--warn-bg); color: var(--warn-fg); border-color: transparent; }
  .badge.bad { background: var(--bad-bg); color: var(--bad-fg); border-color: transparent; }
  .badge.priv { background: var(--priv-bg); color: var(--priv-fg); border-color: transparent; }
  button.btn {
    border: 1px solid var(--border);
    background: var(--surface);
    color: var(--text);
    padding: 6px 12px;
    border-radius: 8px;
    cursor: pointer;
    font-size: 13px;
    font-weight: 600;
  }
  button.btn:hover { border-color: var(--accent); color: var(--accent); }
  .kpis {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(175px, 1fr));
    gap: 12px;
    margin-bottom: 18px;
  }
  .kpi {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 10px;
    padding: 12px 14px;
  }
  .kpi .label { font-size: 12px; color: var(--muted); margin-bottom: 4px; }
  .kpi .val { font-size: 20px; font-weight: 700; }
  .kpi .detail { font-size: 12px; color: var(--muted); margin-top: 2px; font-family: var(--mono); }
  nav.tabs {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    margin-bottom: 16px;
  }
  nav.tabs button {
    border: 1px solid var(--border);
    background: var(--surface);
    color: var(--text);
    padding: 7px 14px;
    border-radius: 8px;
    cursor: pointer;
    font-size: 13px;
    font-weight: 600;
  }
  nav.tabs button.active {
    background: var(--accent);
    color: #ffffff;
    border-color: var(--accent);
  }
  .card {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 10px;
    padding: 16px;
    margin-bottom: 14px;
  }
  .card h2 { margin: 0 0 10px; font-size: 15px; font-weight: 700; }
  .card h3 { margin: 0 0 8px; font-size: 14px; font-weight: 600; }
  .grid-2 { display: grid; grid-template-columns: repeat(auto-fit, minmax(320px, 1fr)); gap: 14px; }
  table { width: 100%; border-collapse: collapse; font-size: 13px; }
  th, td { text-align: left; padding: 8px 10px; border-bottom: 1px solid var(--border); vertical-align: top; }
  th { color: var(--muted); font-weight: 600; font-size: 12px; }
  .mono { font-family: var(--mono); font-size: 12px; }
  pre.block {
    background: var(--surface-2);
    border: 1px solid var(--border);
    border-radius: 8px;
    padding: 12px;
    white-space: pre-wrap;
    word-break: break-word;
    font-family: var(--mono);
    font-size: 12.5px;
    margin: 8px 0 0;
  }
  .filters {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
    margin-bottom: 12px;
  }
  .filters input, .filters select {
    padding: 7px 10px;
    border: 1px solid var(--border);
    border-radius: 8px;
    background: var(--surface-2);
    color: var(--text);
    font-size: 13px;
  }
  .filters input { flex: 1 1 220px; }
  .banner {
    padding: 10px 14px;
    border-radius: 8px;
    margin-bottom: 12px;
    font-size: 13px;
  }
  .banner.warn { background: var(--warn-bg); color: var(--warn-fg); }
  .banner.bad { background: var(--bad-bg); color: var(--bad-fg); }
  .pill-row { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 6px; }
  details summary { cursor: pointer; font-size: 12px; color: var(--accent); margin-top: 8px; }
  .muted { color: var(--muted); font-size: 13px; }
  .empty { color: var(--muted); font-style: italic; font-size: 13px; }
</style>
</head>
<body>
<div class="wrap">
  <noscript>
    <div class="card">
      <h2>ValiseMemo Audit Snapshot (Read-Only)</h2>
      <p class="mono">Store: ${escapeHtml(snapshot.overview.store)} | Generated: ${escapeHtml(genIso)} | Mode: ${escapeHtml(snapshot.overview.mode)} | Preset: ${escapeHtml(snapshot.overview.preset.name)} | Active items: ${snapshot.overview.counts.items_active} | People: ${snapshot.overview.counts.people_total}</p>
      <p>Enable JavaScript in a local browser tab to filter memories, inspect per-turn recall traces, and view people cards.</p>
    </div>
  </noscript>
  <div id="app"></div>
</div>
<script>
(function () {
  var DATA = ${payload};
  var LIVE = ${liveCfg};
  var activeTab = 'overview';
  var filters = { text: '', visibility: 'all', status: 'active', kind: 'all' };

  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined && text !== null) n.textContent = String(text);
    return n;
  }

  function fmtTs(ts) {
    if (ts === null || ts === undefined) return '-';
    return new Date(ts * 1000).toISOString().replace('.000Z', 'Z');
  }

  function badge(text, tone) {
    return el('span', 'badge' + (tone ? ' ' + tone : ''), text);
  }

  function clear(node) {
    while (node.firstChild) node.removeChild(node.firstChild);
  }

  function addTable(parent, headers, rows) {
    var table = el('table');
    var thead = el('thead');
    var hr = el('tr');
    headers.forEach(function (h) { hr.appendChild(el('th', null, h)); });
    thead.appendChild(hr);
    table.appendChild(thead);
    var tbody = el('tbody');
    rows.forEach(function (cells) {
      var tr = el('tr');
      cells.forEach(function (cell) {
        var td = el('td');
        if (cell instanceof Node) td.appendChild(cell);
        else td.textContent = cell === undefined || cell === null ? '-' : String(cell);
        tr.appendChild(td);
      });
      tbody.appendChild(tr);
    });
    table.appendChild(tbody);
    parent.appendChild(table);
  }

  function renderHeader(root) {
    var header = el('header');
    var left = el('div');
    left.appendChild(el('h1', null, 'ValiseMemo Audit Dashboard'));
    left.appendChild(el('div', 'sub', DATA.overview.store + ' · generated ' + fmtTs(DATA.generated_ts)));
    header.appendChild(left);

    var right = el('div', 'header-actions');
    right.appendChild(badge('Read-only', 'ok'));
    right.appendChild(badge(DATA.include_private ? 'Private visible (sealed hidden)' : 'Private & sealed masked', DATA.include_private ? 'priv' : 'warn'));
    if (LIVE) {
      var btn = el('button', 'btn', 'Refresh');
      btn.type = 'button';
      btn.addEventListener('click', function () {
        btn.disabled = true;
        btn.textContent = 'Refreshing...';
        fetch(LIVE.path, { headers: { 'x-valise-token': LIVE.token }, cache: 'no-store' })
          .then(function (res) {
            if (!res.ok) throw new Error('HTTP ' + res.status);
            return res.json();
          })
          .then(function (next) {
            DATA = next;
            render();
          })
          .catch(function (err) {
            btn.disabled = false;
            btn.textContent = 'Refresh failed (' + err.message + ')';
          });
      });
      right.appendChild(btn);
    }
    header.appendChild(right);
    root.appendChild(header);
  }

  function renderKpis(root) {
    var kpis = el('div', 'kpis');
    var ov = DATA.overview;
    var cards = [
      { label: 'Service Mode', val: ov.mode.toUpperCase(), detail: ov.preset.name + (ov.preset.defaulted ? ' (default)' : '') },
      { label: 'Active Memories', val: String(ov.counts.items_active), detail: 'open ' + ov.counts.by_visibility.open + ' · priv ' + ov.counts.by_visibility.private + ' · sealed ' + ov.counts.by_visibility.sealed },
      { label: 'People Cards', val: String(ov.counts.people_total), detail: ov.counts.people_confirmed + ' confirmed · notebook ' + ov.counts.notebook },
      { label: 'Token Ledger', val: DATA.tokens.total_tokens.toLocaleString() + ' tok', detail: DATA.tokens.total_calls + ' model calls' },
      { label: 'Batch Fallbacks (last ' + DATA.batches.summary.count + ')', val: String(DATA.batches.summary.change_dropped + DATA.batches.summary.profile_id_dropped), detail: DATA.batches.summary.change_dropped + ' change_dropped · ' + DATA.batches.summary.profile_id_dropped + ' id_dropped' },
      { label: 'Pending / Queue', val: ov.compile.pending_user_turns + ' / ' + ov.counts.rewrite_queue, detail: 'pending turns / rewrite queue' },
    ];
    cards.forEach(function (c) {
      var k = el('div', 'kpi');
      k.appendChild(el('div', 'label', c.label));
      k.appendChild(el('div', 'val', c.val));
      k.appendChild(el('div', 'detail', c.detail));
      kpis.appendChild(k);
    });
    root.appendChild(kpis);
  }

  function renderOverview(root) {
    var ov = DATA.overview;
    if (ov.degraded.length) {
      var b = el('div', 'banner warn');
      b.appendChild(el('strong', null, 'Degraded notices: '));
      b.appendChild(document.createTextNode(ov.degraded.join(' | ')));
      root.appendChild(b);
    }
    if (ov.compile.high_reasoning_passes.length) {
      var w = el('div', 'banner bad');
      w.textContent = 'WARNING: reasoning_effort=high on ' + ov.compile.high_reasoning_passes.join(', ') + ' significantly increases latency and token usage (default two-tier: compile=medium, cue/use=none).';
      root.appendChild(w);
    }

    var grid = el('div', 'grid-2');

    var cCard = el('div', 'card');
    cCard.appendChild(el('h2', null, 'Compile, Tiers & Vectors'));
    addTable(cCard, ['Setting', 'Value'], [
      ['Preset', ov.preset.name + (ov.preset.overridden.length ? ' (overrides: ' + ov.preset.overridden.join(', ') + ')' : '')],
      ['Main Policy / Budgets', ov.preset.values.main_policy + ' · profile ' + ov.preset.values.profile_tokens + ' · turn ' + ov.preset.values.turn_tokens + ' · care ' + ov.preset.values.care_tokens],
      ['Compile Endpoint', ov.compile.configured ? (ov.compile.model + ' @ ' + ov.compile.host + ' (' + ov.compile.location + ')') : 'off'],
      ['Key Env Var (name only)', ov.compile.api_key_env ? (ov.compile.api_key_env + (ov.compile.api_key_set ? ' (set in env)' : ' (not set in CLI env)')) : 'none / keyless'],
      ['Two-Tier Passes', 'compile=' + ov.compile.tiers.compile.reasoning_effort + ' · cue=' + ov.compile.tiers.cue.reasoning_effort + ' · use=' + ov.compile.tiers.use.reasoning_effort],
      ['Compile State', ov.compile.state ? (ov.compile.state.state + (ov.compile.state.error ? ' (' + ov.compile.state.error + ')' : '')) : '-'],
      ['Cues / Embedding / Rerank', (ov.cues.enabled ? ov.cues.ok_count + ' items' : 'cues off') + ' · vec: ' + (ov.embedding.model || 'off') + ' · rerank: ' + (ov.rerank.model || 'off')],
    ]);
    grid.appendChild(cCard);

    var tCard = el('div', 'card');
    tCard.appendChild(el('h2', null, 'Token Ledger & Hosts'));
    addTable(tCard, ['Pass', 'Calls', 'Total Tokens'], [
      ['compile', DATA.tokens.compile.calls, DATA.tokens.compile.tokens.toLocaleString()],
      ['cue', DATA.tokens.cue.calls, DATA.tokens.cue.tokens.toLocaleString()],
      ['use', DATA.tokens.use.calls, DATA.tokens.use.tokens.toLocaleString()],
      [el('strong', null, 'total'), el('strong', null, DATA.tokens.total_calls), el('strong', null, DATA.tokens.total_tokens.toLocaleString())],
    ]);
    tCard.appendChild(el('h3', { className: '' }, 'Connected Hosts'));
    if (!ov.hosts.length) {
      tCard.appendChild(el('p', 'empty', 'No host sessions recorded yet.'));
    } else {
      addTable(tCard, ['Host', 'Mode', 'Sessions', 'Turns', 'Last Active'], ov.hosts.map(function (h) {
        return [h.agent, h.mode || 'active', h.sessions, h.turns, fmtTs(h.last_ts)];
      }));
    }
    grid.appendChild(tCard);
    root.appendChild(grid);
  }

  function renderResident(root) {
    var res = DATA.resident;
    var pCard = el('div', 'card');
    pCard.appendChild(el('h2', null, 'Resident Profile & Hard Constraints'));
    var pills = el('div', 'pill-row');
    pills.appendChild(badge('mode: ' + res.mode, res.mode === 'snapshot' ? 'ok' : 'warn'));
    if (res.dirty) pills.appendChild(badge('profile_dirty: rebuild pending', 'warn'));
    if (res.has_constraints) pills.appendChild(badge('Constraints slot active', 'ok'));
    if (res.private_excluded_count > 0) pills.appendChild(badge(res.private_excluded_count + ' private item(s) kept out of open profile', 'priv'));
    pCard.appendChild(pills);
    pCard.appendChild(el('pre', 'block', res.profile || '(empty profile)'));
    root.appendChild(pCard);

    var care = DATA.care;
    var cCard = el('div', 'card');
    cCard.appendChild(el('h2', null, 'Private Care Area'));
    if (!care.enabled) {
      cCard.appendChild(el('p', 'empty', 'Care area is disabled under the current main_policy or care_tokens=0.'));
    } else {
      cCard.appendChild(el('p', 'muted', 'Budget: ' + care.budget + ' tokens · Selected: ' + care.selected + ' of ' + care.eligible + ' eligible items.'));
      if (!care.items.length) {
        cCard.appendChild(el('p', 'empty', 'No confirmed private care items yet.'));
      } else {
        addTable(cCard, ['Item', 'Kind / Category', 'Imp', 'Gist'], care.items.map(function (it) {
          return [
            el('span', 'mono', it.item_id),
            it.kind + (it.category ? '/' + it.category : ''),
            it.importance,
            it.gist + (it.condition ? ' | if: ' + it.condition : ''),
          ];
        }));
      }
    }
    root.appendChild(cCard);
  }

  function renderInjections(root) {
    var card = el('div', 'card');
    card.appendChild(el('h2', null, 'Turn Recall Trace (' + DATA.injections.length + ' most recent)'));
    if (!DATA.injections.length) {
      card.appendChild(el('p', 'empty', 'No recall injections logged yet.'));
      root.appendChild(card);
      return;
    }
    DATA.injections.forEach(function (inj) {
      var box = el('div', 'card');
      var head = el('div', 'pill-row');
      head.appendChild(el('strong', 'mono', inj.injection_id));
      head.appendChild(badge(fmtTs(inj.ts)));
      head.appendChild(badge('session ' + inj.session_id));
      head.appendChild(badge(inj.items.length + ' item(s)'));
      head.appendChild(badge(inj.token_estimate + ' tokens'));
      if (inj.handoff_from) head.appendChild(badge('handoff from ' + inj.handoff_from, 'ok'));
      box.appendChild(head);

      if (inj.items.length) {
        addTable(box, ['Item ID', 'Trigger', 'Gate', 'Score', 'Channels / Via', 'Score Parts'], inj.items.map(function (it) {
          var parts = it.parts ? Object.keys(it.parts).map(function (k) { return k + '=' + it.parts[k]; }).join(' ') : '-';
          var ch = it.channels && it.channels.length ? it.channels.join('+') : (it.via || '-');
          return [
            el('span', 'mono', it.item_id),
            it.trigger || '-',
            it.gate || '-',
            Math.round(it.score * 1000) / 1000,
            ch,
            el('span', 'mono', parts),
          ];
        }));
      } else {
        box.appendChild(el('p', 'empty', 'No per-turn items matched on this turn.'));
      }

      var det = el('details');
      det.appendChild(el('summary', null, 'Show rendered prompt block'));
      det.appendChild(el('pre', 'block', inj.rendered || '(empty)'));
      box.appendChild(det);
      card.appendChild(box);
    });
    root.appendChild(card);
  }

  function renderMemories(root) {
    var card = el('div', 'card');
    card.appendChild(el('h2', null, 'Memories (' + DATA.items.length + ' shown)'));
    var bar = el('div', 'filters');

    var qInput = el('input');
    qInput.type = 'search';
    qInput.placeholder = 'Filter by ID, gist, kind, subject...';
    qInput.value = filters.text;
    qInput.addEventListener('input', function () {
      filters.text = qInput.value;
      updateRows();
    });
    bar.appendChild(qInput);

    var visSel = el('select');
    ['all', 'open', 'private', 'sealed'].forEach(function (v) {
      var o = el('option', null, 'visibility: ' + v);
      o.value = v;
      if (filters.visibility === v) o.selected = true;
      visSel.appendChild(o);
    });
    visSel.addEventListener('change', function () { filters.visibility = visSel.value; updateRows(); });
    bar.appendChild(visSel);

    var stSel = el('select');
    ['active', 'all', 'confirmed', 'tentative', 'candidate', 'contested', 'superseded', 'archived'].forEach(function (s) {
      var o = el('option', null, 'status: ' + s);
      o.value = s;
      if (filters.status === s) o.selected = true;
      stSel.appendChild(o);
    });
    stSel.addEventListener('change', function () { filters.status = stSel.value; updateRows(); });
    bar.appendChild(stSel);

    card.appendChild(bar);
    var tableHost = el('div');
    card.appendChild(tableHost);

    function updateRows() {
      clear(tableHost);
      var needle = filters.text.trim().toLowerCase();
      var rows = DATA.items.filter(function (it) {
        if (filters.visibility !== 'all' && it.visibility !== filters.visibility) return false;
        if (filters.status === 'active') {
          if (['candidate', 'tentative', 'confirmed', 'contested'].indexOf(it.status) === -1) return false;
        } else if (filters.status !== 'all' && it.status !== filters.status) return false;
        if (needle) {
          var hay = (it.item_id + ' ' + it.kind + ' ' + it.partition + ' ' + it.subject + ' ' + it.gist + ' ' + (it.condition || '')).toLowerCase();
          if (hay.indexOf(needle) === -1) return false;
        }
        return true;
      });
      if (!rows.length) {
        tableHost.appendChild(el('p', 'empty', 'No memories match the current filter.'));
        return;
      }
      addTable(tableHost, ['ID', 'Type', 'Vis / Status', 'Imp / Use / Cues', 'Subject', 'Gist'], rows.map(function (it) {
        var meta = el('div');
        meta.appendChild(badge(it.visibility, it.visibility === 'open' ? 'ok' : 'priv'));
        meta.appendChild(document.createTextNode(' '));
        meta.appendChild(badge(it.status));
        if (it.locked) { meta.appendChild(document.createTextNode(' ')); meta.appendChild(badge('locked', 'warn')); }
        if (it.in_notebook) { meta.appendChild(document.createTextNode(' ')); meta.appendChild(badge('notebook', 'bad')); }
        if (it.tier === 'agenda') { meta.appendChild(document.createTextNode(' ')); meta.appendChild(badge('agenda', 'warn')); }
        var gistText = it.gist + (it.condition ? ' | if: ' + it.condition : '');
        return [
          el('span', 'mono', it.item_id),
          it.partition + '/' + it.kind,
          meta,
          it.importance + ' / ' + it.use_count + ' / ' + it.cue_count,
          el('span', 'mono', it.subject),
          gistText,
        ];
      }));
    }

    updateRows();
    root.appendChild(card);
  }

  function renderPeople(root) {
    var card = el('div', 'card');
    card.appendChild(el('h2', null, 'People Cards (' + DATA.people.length + ')'));
    if (!DATA.people.length) {
      card.appendChild(el('p', 'empty', 'No person cards recorded yet.'));
      root.appendChild(card);
      return;
    }
    DATA.people.forEach(function (p) {
      var box = el('div', 'card');
      var head = el('div', 'pill-row');
      head.appendChild(el('strong', null, p.display_name + (p.relation ? ' (' + p.relation + ')' : '')));
      head.appendChild(badge(p.status, p.status === 'confirmed' ? 'ok' : 'warn'));
      if (p.in_profile_index) head.appendChild(badge('in People index', 'ok'));
      head.appendChild(badge(p.mention_count + ' mention(s)'));
      head.appendChild(badge(p.session_count + ' session(s)'));
      head.appendChild(el('span', 'mono muted', p.person_id));
      box.appendChild(head);
      if (p.aliases.length) {
        box.appendChild(el('p', 'muted', 'Aliases: ' + p.aliases.join(', ')));
      }
      if (!p.items.length) {
        box.appendChild(el('p', 'empty', 'No active items linked to this person.'));
      } else {
        addTable(box, ['Item ID', 'Kind', 'Vis', 'Status', 'Imp', 'Gist'], p.items.map(function (it) {
          return [
            el('span', 'mono', it.item_id),
            it.kind,
            badge(it.visibility, it.visibility === 'open' ? 'ok' : 'priv'),
            it.status,
            it.importance,
            it.gist + (it.condition ? ' | if: ' + it.condition : ''),
          ];
        }));
      }
      card.appendChild(box);
    });
    root.appendChild(card);
  }

  function renderBatches(root) {
    var bCard = el('div', 'card');
    bCard.appendChild(el('h2', null, 'Recent Compile Batches (' + DATA.batches.recent.length + ')'));
    if (!DATA.batches.recent.length) {
      bCard.appendChild(el('p', 'empty', 'No compile batches logged yet.'));
    } else {
      addTable(bCard, ['Time', 'Location', 'Records', 'Created', 'Superseded', 'Rewritten', 'Fallbacks (dropped)'], DATA.batches.recent.map(function (b) {
        var drops = b.fallbacks.change_dropped + b.fallbacks.profile_id_dropped;
        var fb = badge(
          'chg=' + b.fallbacks.change_dropped + ' prof=' + b.fallbacks.profile_id_dropped + ' sup->add=' + b.fallbacks.supersede_to_add,
          drops > 0 ? 'warn' : 'ok'
        );
        return [fmtTs(b.ts), b.location || '-', b.records, b.created, b.superseded, b.rewritten, fb];
      }));
    }
    root.appendChild(bCard);

    var qCard = el('div', 'card');
    qCard.appendChild(el('h2', null, 'Rewrite Queue (' + DATA.queue.length + ')'));
    if (!DATA.queue.length) {
      qCard.appendChild(el('p', 'empty', 'Rewrite queue is empty.'));
    } else {
      addTable(qCard, ['Item ID', 'Reason', 'Queued', 'Vis', 'Gist'], DATA.queue.map(function (q) {
        return [
          el('span', 'mono', q.item_id),
          badge(q.reason, q.reason === 'forget_locked' ? 'bad' : 'warn'),
          fmtTs(q.queued_ts),
          q.visibility,
          q.gist,
        ];
      }));
    }
    root.appendChild(qCard);
  }

  function render() {
    var app = document.getElementById('app');
    clear(app);
    renderHeader(app);
    renderKpis(app);

    var tabs = [
      { id: 'overview', label: 'Overview' },
      { id: 'resident', label: 'Resident & Care' },
      { id: 'injections', label: 'Recall Trace (' + DATA.injections.length + ')' },
      { id: 'memories', label: 'Memories (' + DATA.items.length + ')' },
      { id: 'people', label: 'People (' + DATA.people.length + ')' },
      { id: 'batches', label: 'Batches & Queue' },
    ];
    var nav = el('nav', 'tabs');
    tabs.forEach(function (t) {
      var b = el('button', activeTab === t.id ? 'active' : '', t.label);
      b.type = 'button';
      b.addEventListener('click', function () {
        activeTab = t.id;
        render();
      });
      nav.appendChild(b);
    });
    app.appendChild(nav);

    if (activeTab === 'overview') renderOverview(app);
    else if (activeTab === 'resident') renderResident(app);
    else if (activeTab === 'injections') renderInjections(app);
    else if (activeTab === 'memories') renderMemories(app);
    else if (activeTab === 'people') renderPeople(app);
    else if (activeTab === 'batches') renderBatches(app);
  }

  render();
})();
</script>
</body>
</html>
`;
}

export interface DashboardServerOptions extends AuditSnapshotOptions {
  port?: number;
  token?: string;
}

export interface DashboardServer {
  url: string;
  port: number;
  token: string;
  close(): Promise<void>;
}

const VALID_LOOPBACK_HOST = /^(127\.0\.0\.1|localhost)(:\d+)?$/i;

function tokensEqual(expected: string, supplied: string | undefined): boolean {
  if (!supplied) return false;
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(supplied, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function setCommonHeaders(res: ServerResponse): void {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
}

function sendText(res: ServerResponse, status: number, body: string): void {
  setCommonHeaders(res);
  res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end(body);
}

/**
 * Start a strictly loopback (`127.0.0.1`), token-authenticated read-only audit HTTP server.
 * Each request opens the store momentarily to build a fresh snapshot, then closes its handle cleanly.
 */
export async function startDashboardServer(storePath: string, opts: DashboardServerOptions = {}): Promise<DashboardServer> {
  const port = opts.port ?? 0;
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`invalid dashboard port: ${port}`);
  }
  const absStore = resolve(storePath);
  const token = opts.token ?? randomBytes(24).toString('base64url');
  const snapshotOpts: AuditSnapshotOptions = {
    includePrivate: opts.includePrivate,
    itemLimit: opts.itemLimit,
    injectionLimit: opts.injectionLimit,
    batchLimit: opts.batchLimit,
    env: opts.env,
  };

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    setCommonHeaders(res);
    if (req.method !== 'GET') {
      sendText(res, 405, 'Method Not Allowed\n');
      return;
    }
    const hostHeader = req.headers.host;
    if (hostHeader && !VALID_LOOPBACK_HOST.test(hostHeader)) {
      sendText(res, 403, 'Forbidden host\n');
      return;
    }
    const parsedUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    const headerTok = typeof req.headers['x-valise-token'] === 'string' ? req.headers['x-valise-token'] : undefined;
    const queryTok = parsedUrl.searchParams.get('token') ?? undefined;
    if (!tokensEqual(token, headerTok ?? queryTok)) {
      sendText(res, 403, 'Forbidden: invalid or missing audit token\n');
      return;
    }

    if (parsedUrl.pathname !== '/' && parsedUrl.pathname !== '/api/snapshot') {
      sendText(res, 404, 'Not Found\n');
      return;
    }

    let db: Db | undefined;
    try {
      db = openStore(absStore);
      const snap = buildAuditSnapshot(db, absStore, snapshotOpts);
      if (parsedUrl.pathname === '/api/snapshot') {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(snap));
        return;
      }
      const html = renderDashboardHtml(snap, { liveApiPath: '/api/snapshot', liveToken: token });
      res.setHeader(
        'Content-Security-Policy',
        "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; img-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
      );
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
    } catch (e) {
      sendText(res, 500, `Internal error: ${e instanceof Error ? e.message : String(e)}\n`);
    } finally {
      if (db?.isOpen) db.close();
    }
  });

  await new Promise<void>((resolveReady, rejectReady) => {
    server.once('error', rejectReady);
    server.listen(port, '127.0.0.1', () => {
      server.off('error', rejectReady);
      resolveReady();
    });
  });

  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : port;
  return {
    url: `http://127.0.0.1:${actualPort}/?token=${token}`,
    port: actualPort,
    token,
    close: () =>
      new Promise<void>((resolveClose, rejectClose) => {
        server.close((err) => (err ? rejectClose(err) : resolveClose()));
      }),
  };
}

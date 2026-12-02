// Pure, HTTP-agnostic control-plane actions for the local interactive web console (`valise ui`).
// Keeps read-only `dashboard.ts` intact while adding validated mutations, single-use delete confirmations,
// schedule.md management, and Hermes/Claude Code host setup helpers.

import { randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { redact } from '../capture/redact.ts';
import { PROFILE_DIRTY } from '../compile/profile.ts';
import { MAIN_POLICIES, type MainPolicy } from '../iam/builtin.ts';
import { validateTimezone } from '../retrieve/config.ts';
import { EMBEDDING_PRESETS, resolveEmbedding, type EmbeddingConfig, type EmbeddingPresetName } from '../retrieve/embedding.ts';
import { RERANK_PRESETS, resolveRerank, type RerankConfig, type RerankPresetName } from '../retrieve/rerank.ts';
import { formatIsoDate, parseLocalDateToNoonTs } from '../retrieve/time.ts';
import { MemoryService } from '../service/api.ts';
import { LOCAL_ROUTE_FLAG, compileRoute, localRegistration, routeFingerprint, routeProblem } from '../service/batch-compile.ts';
import { callService } from '../service/client.ts';
import {
  BUDGETS,
  MAX_CHARS_LIMIT,
  compileConfigured,
  effectiveAgenda,
  effectiveCues,
  effectivePrivateCues,
  effectiveUse,
  loadServiceConfig,
  resolveBudgets,
  saveServiceConfig,
  serviceConfigPath,
  validateBudgets,
  validateCompileRoute,
  validatePrivacy,
  type Budgets,
  type CompileRouteConfig,
  type ReasoningEffort,
  type ServiceConfig,
} from '../service/config.ts';
import { PRESETS, PRESET_NAMES, isPresetName, resolvePreset, type ForgetMode, type PresetName } from '../service/presets.ts';
import { audit } from '../store/audit.ts';
import { getFlag, nowTs, openStore, setFlag, tx, type Db } from '../store/db.ts';
import { invalidateExperienceProfiles } from '../store/experience.ts';
import {
  AGENDA_GIST_MAX_CHARS,
  GIST_MAX_CHARS,
  OCCURS_PRECISIONS,
  approveItem,
  getItem,
  gistFits,
  isAgenda,
  updateItem,
  type ItemPatch,
  type ItemRow,
  type OccursPrecision,
  type Visibility,
} from '../store/items.ts';
import { buildAuditSnapshot, type AuditItemView, type AuditSnapshot } from './dashboard.ts';
import { hermesBlock, profileStore, runDoctor, type Check } from './doctor.ts';
import { executeForget, previewForget, type ForgetPreview, type ForgetTarget } from './forget.ts';
import { forgetToNotebook, notebookDeleteTargets, notebookEntries, restoreFromNotebook, type NotebookEntry } from './notebook.ts';
import { ScheduleInputError, requireIsoDate, requireScheduleDay, requireScheduleTime } from './schedule/dates.ts';
import {
  arrangementKey,
  cleanCell,
  commitScheduleFile,
  datedEventRow,
  digest,
  loadScheduleFile,
  recurringRow,
  type DatedEvent,
  type DateOverride,
  type Recurring,
} from './schedule/file.ts';

export class ConsoleValidationError extends Error {
  override name = 'ConsoleValidationError';
  readonly field: string;
  readonly hint?: string;
  constructor(field: string, message: string, hint?: string) {
    super(message);
    this.field = field;
    this.hint = hint;
  }
}

export class ConsoleNotFoundError extends Error {
  override name = 'ConsoleNotFoundError';
}

export class ConsoleConflictError extends Error {
  override name = 'ConsoleConflictError';
}

export class ConsoleUnavailableError extends Error {
  override name = 'ConsoleUnavailableError';
}

export interface ConsoleOptions {
  includePrivate?: boolean;
  profileDir?: string;
  env?: Record<string, string | undefined>;
  skipDoctor?: boolean;
  skipDaemon?: boolean;
  now?: number;
  initHermesProfile?: (profileDir: string) => Promise<string> | string;
}

export interface HookTimingSummary {
  exists: boolean;
  path: string;
  total: number;
  recent_count: number;
  ok_count: number;
  p50_ms: number | null;
  p95_ms: number | null;
  last_ts: number | null;
  last_event: string | null;
  last_error: string | null;
}

export interface HermesHostView {
  detected_profile_dir: string | null;
  config_exists: boolean;
  mode: string | null;
  cli: boolean | null;
  telegram_chat_id: string | null;
  telegram_user_id: string | null;
  configured_store: string | null;
  bound_entries: string[];
  store_mode: string | null;
  plugin_linked: boolean;
}

export interface ConsoleItemView extends AuditItemView {
  version: number;
}

export interface ConsoleItemPage {
  items: ConsoleItemView[];
  total: number;
  has_more: boolean;
}

export interface ConsoleItemQuery {
  tier?: 'memory' | 'agenda';
  q?: string;
  status?: 'active' | 'candidate' | 'all';
  visibility?: 'all' | 'open' | 'private' | 'sealed';
  includePrivate?: boolean;
  limit?: number;
  offset?: number;
}

export interface ConsoleState {
  schema: 'valise.console.v1';
  generated_ts: number;
  include_private: boolean;
  timezone: string;
  config_error: string | null;
  snapshot: AuditSnapshot | null;
  memory_items: ConsoleItemPage;
  agenda_items: ConsoleItemPage;
  config: {
    preset: PresetName;
    preset_defaulted: boolean;
    preset_overridden: string[];
    presets: typeof PRESETS;
    main_policy: MainPolicy;
    forget_mode: ForgetMode;
    timezone: string | null;
    budgets: Budgets;
    explicit_budgets: Partial<Budgets>;
    compile: {
      configured: boolean;
      base_url: string;
      model: string;
      api_key_env: string;
      api_key_set: boolean;
      location: 'local' | 'cloud' | null;
      local_void: boolean;
      problem: string | null;
      reasoning_effort: ReasoningEffort;
      cues: boolean;
      private_cues: boolean;
      use: boolean;
      agenda: boolean;
      aux_base_url: string;
      aux_model: string;
      aux_api_key_env: string;
      aux_reasoning_effort: ReasoningEffort;
    };
    embedding: {
      enabled: boolean;
      preset: EmbeddingPresetName;
      mode: 'endpoint' | 'sidecar';
      model: string;
      dim: number;
      endpoint: string;
      python: string;
      device: string;
      dtype: string;
      open_similarity: number;
      private_similarity: number;
      cue_open_similarity: number;
      cue_private_similarity: number;
      timeout_ms: number;
      limit: number;
      presets: typeof EMBEDDING_PRESETS;
    };
    rerank: {
      enabled: boolean;
      preset: RerankPresetName;
      mode: 'endpoint' | 'sidecar';
      model: string;
      endpoint: string;
      python: string;
      device: string;
      dtype: string;
      top_k: number;
      open_threshold: number;
      private_threshold: number;
      timeout_ms: number;
      presets: typeof RERANK_PRESETS;
    };
    agents: {
      claude_code_model_location: 'cloud' | 'local';
      hermes_model_location: 'cloud' | 'local';
    };
  };
  notebook: NotebookEntry[];
  schedule: {
    exists: boolean;
    path: string;
    revision: string;
    recurring: Recurring[];
    overrides: DateOverride[];
    events: DatedEvent[];
    issues: { line: number; message: string }[];
  };
  hosts: {
    claude_code: {
      mode: string | null;
      plugin_dir: string | null;
      timing: HookTimingSummary;
    };
    hermes: HermesHostView;
  };
  doctor: Check[];
}

export type DeleteTargetKind = 'item' | 'notebook_item' | 'notebook_all';

export interface DeleteTargetSpec {
  kind: DeleteTargetKind;
  item_id?: string;
}

interface PendingDeleteToken {
  store: string;
  target: DeleteTargetSpec;
  forgetTarget: ForgetTarget;
  expiresAt: number;
}

export class DeleteTokenStore {
  private readonly tokens = new Map<string, PendingDeleteToken>();
  private readonly ttlMs: number;
  private readonly maxEntries: number;

  constructor(ttlMs = 5 * 60 * 1000, maxEntries = 100) {
    this.ttlMs = ttlMs;
    this.maxEntries = maxEntries;
  }

  private prune(now = Date.now()): void {
    for (const [k, v] of this.tokens) {
      if (v.expiresAt <= now) this.tokens.delete(k);
    }
    while (this.tokens.size >= this.maxEntries) {
      const oldest = this.tokens.keys().next().value;
      if (!oldest) break;
      this.tokens.delete(oldest);
    }
  }

  issue(store: string, target: DeleteTargetSpec, forgetTarget: ForgetTarget): { token: string; expires_at: number } {
    const now = Date.now();
    this.prune(now);
    const token = randomBytes(24).toString('base64url');
    const expiresAt = now + this.ttlMs;
    this.tokens.set(token, { store: resolve(store), target, forgetTarget, expiresAt });
    return { token, expires_at: Math.floor(expiresAt / 1000) };
  }

  consume(token: string, store: string, expected: DeleteTargetSpec): PendingDeleteToken {
    const now = Date.now();
    this.prune(now);
    if (!token || typeof token !== 'string') {
      throw new ConsoleValidationError('confirm_token', 'A preview confirmation token is required before deleting permanently');
    }
    let matchedKey: string | null = null;
    const supplied = Buffer.from(token, 'utf8');
    for (const key of this.tokens.keys()) {
      const kBuf = Buffer.from(key, 'utf8');
      if (kBuf.length === supplied.length && timingSafeEqual(kBuf, supplied)) {
        matchedKey = key;
      }
    }
    if (!matchedKey) {
      throw new ConsoleValidationError('confirm_token', 'Delete confirmation expired or is invalid. Preview the deletion again.');
    }
    const entry = this.tokens.get(matchedKey)!;
    if (entry.store !== resolve(store) || entry.target.kind !== expected.kind || (entry.target.item_id ?? '') !== (expected.item_id ?? '')) {
      throw new ConsoleValidationError('confirm_token', 'Confirmation token does not match this delete target. Preview again.');
    }
    this.tokens.delete(matchedKey);
    return entry;
  }
}

const SECRET_PREFIX_RE = /^(?:sk[-_][A-Za-z0-9_-]{6,}|pk[-_][A-Za-z0-9_-]{6,}|rk[-_][A-Za-z0-9_-]{6,}|hf_[A-Za-z0-9]{10,}|gh[pousr]_[A-Za-z0-9]{10,}|github_pat_[A-Za-z0-9_]{10,}|AIza[0-9A-Za-z_-]{10,}|xox[baprs]-[A-Za-z0-9-]{8,}|(?:AKIA|ASIA)[0-9A-Z]{12,}|glpat-[A-Za-z0-9_-]{10,}|ya29\.[0-9A-Za-z_-]{10,})$/;
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', '[::1]', 'localhost']);

function ensureStoreDir(storePath: string): string {
  const abs = resolve(storePath);
  const dir = dirname(abs);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  return abs;
}

function effectiveTimezone(cfg: ServiceConfig): string {
  const tz = cfg.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone ?? 'UTC';
  try {
    validateTimezone(tz);
    return tz;
  } catch {
    return 'UTC';
  }
}

function claudePluginHint(): string | null {
  try {
    const here = fileURLToPath(new URL('.', import.meta.url));
    const candidate = resolve(here, '..', '..', '..', 'claude-code');
    if (existsSync(join(candidate, '.claude-plugin', 'plugin.json')) || existsSync(join(candidate, 'hooks', 'hooks.json'))) {
      return candidate;
    }
  } catch {
    // ignore
  }
  return null;
}

function readHookTiming(storePath: string): HookTimingSummary {
  const path = join(dirname(resolve(storePath)), 'hook-timing.ndjson');
  if (!existsSync(path)) {
    return { exists: false, path, total: 0, recent_count: 0, ok_count: 0, p50_ms: null, p95_ms: null, last_ts: null, last_event: null, last_error: null };
  }
  try {
    const lines = readFileSync(path, 'utf8').trim().split('\n').filter(Boolean);
    const recent = lines.slice(-50).map((line) => {
      try {
        return JSON.parse(line) as { ts?: number; event?: string; ms?: number; ok?: boolean; error?: string };
      } catch {
        return null;
      }
    }).filter((x): x is NonNullable<typeof x> => x !== null);
    const times = recent.map((r) => r.ms).filter((n): n is number => typeof n === 'number' && Number.isFinite(n)).sort((a, b) => a - b);
    const pct = (p: number) => (times.length ? times[Math.min(times.length - 1, Math.max(0, Math.ceil(times.length * p) - 1))]! : null);
    const last = recent.at(-1);
    return {
      exists: true,
      path,
      total: lines.length,
      recent_count: recent.length,
      ok_count: recent.filter((r) => r.ok === true).length,
      p50_ms: pct(0.5),
      p95_ms: pct(0.95),
      last_ts: typeof last?.ts === 'number' ? last.ts : null,
      last_event: typeof last?.event === 'string' ? last.event : null,
      last_error: typeof last?.error === 'string' ? last.error : null,
    };
  } catch {
    return { exists: true, path, total: 0, recent_count: 0, ok_count: 0, p50_ms: null, p95_ms: null, last_ts: null, last_event: null, last_error: 'read_error' };
  }
}

function inferHermesProfileDir(absStore: string, explicit?: string): string | null {
  if (explicit) return resolve(explicit);
  const parent = dirname(absStore);
  if (parent.endsWith(`${join('', 'valisememo')}`) || parent.split(/[\\/]/).at(-1) === 'valisememo') {
    const candidate = dirname(parent);
    if (existsSync(join(candidate, 'config.yaml'))) return candidate;
  }
  return null;
}

function readHermesView(db: Db, absStore: string, explicitProfile?: string): HermesHostView {
  const detected = inferHermesProfileDir(absStore, explicitProfile);
  let boundEntries: string[] = [];
  const rawEntries = getFlag(db, 'host_entries:hermes');
  if (rawEntries) {
    try {
      const parsed = JSON.parse(rawEntries);
      if (Array.isArray(parsed)) boundEntries = parsed.map(String);
    } catch {
      boundEntries = [];
    }
  }
  const storeMode = getFlag(db, 'host_mode:hermes') ?? null;
  if (!detected) {
    return {
      detected_profile_dir: null,
      config_exists: false,
      mode: null,
      cli: null,
      telegram_chat_id: null,
      telegram_user_id: null,
      configured_store: null,
      bound_entries: boundEntries,
      store_mode: storeMode,
      plugin_linked: false,
    };
  }
  const { yaml } = profileStore(detected);
  const block = yaml ? hermesBlock(yaml) : {};
  let pluginLinked = false;
  try {
    const st = lstatSync(join(detected, 'plugins', 'valisememo'));
    pluginLinked = st.isSymbolicLink() || st.isDirectory();
  } catch {
    pluginLinked = false;
  }
  return {
    detected_profile_dir: detected,
    config_exists: yaml !== null,
    mode: block.mode ?? null,
    cli: block.cli === 'true' ? true : block.cli === 'false' ? false : null,
    telegram_chat_id: block.chat_id ?? null,
    telegram_user_id: block.user_id ?? null,
    configured_store: block.store ?? null,
    bound_entries: boundEntries,
    store_mode: storeMode,
    plugin_linked: pluginLinked,
  };
}

function maskNotebookEntry(entry: NotebookEntry, includePrivate: boolean): NotebookEntry {
  if (entry.visibility === 'sealed' || (!includePrivate && entry.visibility === 'private')) {
    return {
      ...entry,
      gist: entry.visibility === 'sealed' ? '[sealed memory hidden]' : '[private memory hidden]',
    };
  }
  return entry;
}

function maskConsoleItem(r: ItemRow & { cue_count: number; in_notebook: number }, includePrivate: boolean): ConsoleItemView {
  const sealed = r.visibility === 'sealed';
  const hide = sealed || (!includePrivate && r.visibility === 'private');
  const maskedText = sealed ? '[sealed memory hidden]' : '[private memory hidden — enable Show private to view]';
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
    version: r.version,
    gist: hide ? maskedText : r.gist,
    detail: hide ? (r.detail ? maskedText : null) : r.detail,
    condition: hide ? (r.condition ? maskedText : null) : r.condition,
    redacted: hide,
  };
}

function queryConsoleItems(db: Db, query: ConsoleItemQuery): ConsoleItemPage {
  const tier = query.tier === 'agenda' ? 'agenda' : 'memory';
  const status = query.status ?? 'active';
  const visibility = query.visibility ?? 'all';
  const includePrivate = !!query.includePrivate;
  const limit = Math.min(500, Math.max(1, Math.trunc(query.limit ?? 100)));
  const offset = Math.max(0, Math.trunc(query.offset ?? 0));
  const q = (query.q ?? '').trim().toLowerCase();

  const clauses: string[] = ['i.tier = ?'];
  const params: (string | number)[] = [tier];
  if (status === 'active') {
    clauses.push("i.status IN ('confirmed','tentative','candidate','contested')");
  } else if (status === 'candidate') {
    clauses.push("i.status = 'candidate'");
  }
  if (visibility === 'open' || visibility === 'private' || visibility === 'sealed') {
    clauses.push('i.visibility = ?');
    params.push(visibility);
  }
  if (q) {
    // Never probe sealed items or hidden private items through search.
    clauses.push(includePrivate ? "i.visibility IN ('open','private')" : "i.visibility = 'open'");
    clauses.push("(LOWER(i.gist) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(i.condition,'')) LIKE ? ESCAPE '\\' OR LOWER(i.item_id) LIKE ? ESCAPE '\\')");
    const pat = `%${q.replace(/[\\%_]/g, (m) => `\\${m}`)}%`;
    params.push(pat, pat, pat);
  }

  const whereSql = clauses.join(' AND ');
  const total = (db.prepare(`SELECT count(*) AS n FROM items i WHERE ${whereSql}`).get(...params) as { n: number }).n;
  const orderSql = tier === 'agenda'
    ? "ORDER BY (i.status IN ('confirmed','tentative','candidate','contested')) DESC, COALESCE(i.occurs_from_ts, 9999999999) ASC, i.rowid DESC"
    : "ORDER BY (i.status IN ('confirmed','tentative','candidate','contested')) DESC, i.importance DESC, i.updated_ts DESC, i.rowid DESC";
  const rows = db.prepare(
    `SELECT i.*,
            (SELECT count(*) FROM item_cues c WHERE c.item_id = i.item_id AND c.status = 'ok') AS cue_count,
            EXISTS (SELECT 1 FROM experience_forgotten_items f WHERE f.item_id = i.item_id) AS in_notebook
     FROM items i
     WHERE ${whereSql}
     ${orderSql}
     LIMIT ? OFFSET ?`,
  ).all(...params, limit, offset) as unknown as (ItemRow & { cue_count: number; in_notebook: number })[];
  return {
    items: rows.map((r) => maskConsoleItem(r, includePrivate)),
    total,
    has_more: offset + rows.length < total,
  };
}

export function listConsoleItems(storePath: string, query: ConsoleItemQuery = {}): ConsoleItemPage {
  const absStore = ensureStoreDir(storePath);
  const db = openStore(absStore);
  try {
    return queryConsoleItems(db, query);
  } finally {
    db.close();
  }
}

function buildConfigSummary(cfg: ServiceConfig, env: Record<string, string | undefined>, registered: string | null): ConsoleState['config'] {
  const preset = resolvePreset(cfg);
  const budgets = resolveBudgets(cfg);
  const compileCfg = cfg.compile ?? {};
  const configured = compileConfigured(cfg);
  const apiKeyEnv = typeof compileCfg.api_key_env === 'string' ? compileCfg.api_key_env : '';
  const apiKeySet = !!(apiKeyEnv && env[apiKeyEnv]?.trim());
  const fp = configured ? routeFingerprint(compileCfg) : '';
  const loc: 'local' | 'cloud' | null = !configured ? null : registered && registered === fp ? 'local' : 'cloud';
  const localVoid = !!(configured && registered && registered !== fp);
  const problem = configured ? routeProblem(compileCfg, env) : null;

  const embCfg = cfg.embedding;
  const embPreset: EmbeddingPresetName = embCfg?.preset && embCfg.preset in EMBEDDING_PRESETS ? embCfg.preset : 'jina-v5-small';
  const embBase = EMBEDDING_PRESETS[embPreset];
  let embResolved = null as ReturnType<typeof resolveEmbedding> | null;
  if (embCfg) {
    try {
      embResolved = resolveEmbedding(embCfg);
    } catch {
      embResolved = null;
    }
  }

  const rerankCfg = cfg.rerank;
  const rerankPreset: RerankPresetName = rerankCfg?.preset && rerankCfg.preset in RERANK_PRESETS ? rerankCfg.preset : 'bge-reranker-v2-m3';
  const rerankBase = RERANK_PRESETS[rerankPreset];
  let rerankResolved = null as ReturnType<typeof resolveRerank> | null;
  if (rerankCfg) {
    try {
      rerankResolved = resolveRerank(rerankCfg);
    } catch {
      rerankResolved = null;
    }
  }

  return {
    preset: preset.name,
    preset_defaulted: preset.defaulted,
    preset_overridden: [...preset.overridden],
    presets: PRESETS,
    main_policy: preset.values.main_policy,
    forget_mode: preset.values.forget_mode,
    timezone: cfg.timezone ?? null,
    budgets,
    explicit_budgets: cfg.budgets ?? {},
    compile: {
      configured,
      base_url: compileCfg.base_url ?? '',
      model: compileCfg.model ?? '',
      api_key_env: apiKeyEnv,
      api_key_set: apiKeySet,
      location: loc,
      local_void: localVoid,
      problem,
      reasoning_effort: compileCfg.reasoning_effort ?? 'medium',
      cues: effectiveCues(cfg),
      private_cues: effectivePrivateCues(cfg),
      use: effectiveUse(cfg),
      agenda: effectiveAgenda(cfg),
      aux_base_url: compileCfg.aux?.base_url ?? '',
      aux_model: compileCfg.aux?.model ?? '',
      aux_api_key_env: compileCfg.aux?.api_key_env ?? '',
      aux_reasoning_effort: compileCfg.aux?.reasoning_effort ?? 'none',
    },
    embedding: {
      enabled: !!embCfg,
      preset: embPreset,
      mode: embCfg?.sidecar ? 'sidecar' : 'endpoint',
      model: embResolved?.model ?? embCfg?.model ?? embBase.model,
      dim: embResolved?.dim ?? embCfg?.dim ?? embBase.dim,
      endpoint: embCfg?.endpoint ?? 'http://127.0.0.1:18081/v1/embeddings',
      python: embCfg?.sidecar?.python ?? '',
      device: embCfg?.sidecar?.device ?? 'cpu',
      dtype: embCfg?.sidecar?.dtype ?? 'fp32',
      open_similarity: embResolved?.open_similarity ?? embBase.open_similarity,
      private_similarity: embResolved?.private_similarity ?? embBase.private_similarity,
      cue_open_similarity: embResolved?.cue_open_similarity ?? embBase.cue_open_similarity,
      cue_private_similarity: embResolved?.cue_private_similarity ?? embBase.cue_private_similarity,
      timeout_ms: embResolved?.timeout_ms ?? embBase.timeout_ms,
      limit: embResolved?.limit ?? embBase.limit,
      presets: EMBEDDING_PRESETS,
    },
    rerank: {
      enabled: !!rerankCfg,
      preset: rerankPreset,
      mode: rerankCfg?.sidecar ? 'sidecar' : 'endpoint',
      model: rerankResolved?.model ?? rerankCfg?.model ?? rerankBase.model,
      endpoint: rerankCfg?.endpoint ?? 'http://127.0.0.1:18082/v1/rerank',
      python: rerankCfg?.sidecar?.python ?? '',
      device: rerankCfg?.sidecar?.device ?? 'cpu',
      dtype: rerankCfg?.sidecar?.dtype ?? 'fp32',
      top_k: rerankResolved?.top_k ?? rerankBase.top_k,
      open_threshold: rerankResolved?.open_threshold ?? rerankBase.open_threshold,
      private_threshold: rerankResolved?.private_threshold ?? rerankBase.private_threshold,
      timeout_ms: rerankResolved?.timeout_ms ?? rerankBase.timeout_ms,
      presets: RERANK_PRESETS,
    },
    agents: {
      claude_code_model_location: cfg.agents?.['claude-code']?.model_location ?? cfg.default_agent?.model_location ?? 'cloud',
      hermes_model_location: cfg.agents?.hermes?.model_location ?? cfg.default_agent?.model_location ?? 'cloud',
    },
  };
}

export async function getConsoleState(storePath: string, opts: ConsoleOptions = {}): Promise<ConsoleState> {
  const absStore = ensureStoreDir(storePath);
  const env = opts.env ?? process.env;
  const includePrivate = !!opts.includePrivate;
  const now = opts.now ?? nowTs();

  let cfg: ServiceConfig = {};
  let configError: string | null = null;
  try {
    cfg = loadServiceConfig(absStore);
  } catch (e) {
    configError = e instanceof Error ? e.message : String(e);
  }

  let snapshot: AuditSnapshot | null = null;
  let memoryItems: ConsoleItemPage = { items: [], total: 0, has_more: false };
  let agendaItems: ConsoleItemPage = { items: [], total: 0, has_more: false };
  let notebook: NotebookEntry[] = [];
  let registered: string | null = null;
  let claudeMode: string | null = null;
  let hermesView: HermesHostView;

  const db = openStore(absStore);
  try {
    registered = localRegistration(db);
    claudeMode = getFlag(db, 'host_mode:claude-code') ?? null;
    hermesView = readHermesView(db, absStore, opts.profileDir);
    notebook = notebookEntries(db).map((entry) => maskNotebookEntry(entry, includePrivate));
    memoryItems = queryConsoleItems(db, { tier: 'memory', status: 'active', visibility: 'all', includePrivate, limit: 100, offset: 0 });
    agendaItems = queryConsoleItems(db, { tier: 'agenda', status: 'all', visibility: 'all', includePrivate, limit: 250, offset: 0 });
    if (!configError) {
      snapshot = buildAuditSnapshot(db, absStore, {
        includePrivate,
        itemLimit: 50,
        injectionLimit: 30,
        batchLimit: 20,
        env,
        now,
      });
    }
  } finally {
    db.close();
  }

  const schedPath = join(dirname(absStore), 'schedule.md');
  const schedExists = existsSync(schedPath);
  const schedFile = loadScheduleFile(schedPath);

  const doctor = opts.skipDoctor
    ? []
    : await runDoctor({
        store: absStore,
        profileDir: hermesView.detected_profile_dir ?? undefined,
        env,
        skipDaemon: opts.skipDaemon ?? true,
      });

  return {
    schema: 'valise.console.v1',
    generated_ts: now,
    include_private: includePrivate,
    timezone: effectiveTimezone(cfg),
    config_error: configError,
    snapshot,
    memory_items: memoryItems,
    agenda_items: agendaItems,
    config: buildConfigSummary(cfg, env, registered),
    notebook,
    schedule: {
      exists: schedExists,
      path: schedPath,
      revision: schedFile.revision,
      recurring: schedFile.recurring.map((r) => r.value),
      overrides: schedFile.overrides.map((o) => o.value),
      events: schedFile.events.map((e) => e.value),
      issues: schedFile.issues,
    },
    hosts: {
      claude_code: {
        mode: claudeMode,
        plugin_dir: claudePluginHint(),
        timing: readHookTiming(absStore),
      },
      hermes: hermesView,
    },
    doctor,
  };
}

export async function runConsoleDoctor(storePath: string, opts: ConsoleOptions = {}): Promise<{ ok: boolean; checks: Check[] }> {
  const absStore = ensureStoreDir(storePath);
  const profileDir = inferHermesProfileDir(absStore, opts.profileDir) ?? undefined;
  const checks = await runDoctor({
    store: absStore,
    profileDir,
    env: opts.env ?? process.env,
    skipDaemon: opts.skipDaemon ?? false,
  });
  return { ok: !checks.some((c) => c.status === 'fail'), checks };
}

function validateEnvVarName(raw: unknown, field: string): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'string') throw new ConsoleValidationError(field, 'Must be an environment variable name string.');
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (SECRET_PREFIX_RE.test(trimmed) || redact(trimmed).text !== trimmed) {
    throw new ConsoleValidationError(
      field,
      'Do not paste an API key here — enter the environment variable NAME instead (e.g. VALISE_COMPILE_API_KEY).',
      'Export the key in your shell and enter only the variable name.',
    );
  }
  if (!ENV_NAME_RE.test(trimmed)) {
    throw new ConsoleValidationError(
      field,
      'Must be a valid environment variable name (letters, digits, underscore, starting with a letter or underscore).',
      'Example: VALISE_COMPILE_API_KEY',
    );
  }
  return trimmed;
}

function validateEndpointUrl(raw: unknown, field: string): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'string') throw new ConsoleValidationError(field, 'Endpoint URL must be a string.');
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new ConsoleValidationError(field, 'Enter a valid URL starting with https:// or http://127.0.0.1.', 'Example: https://api.openai.com/v1');
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new ConsoleValidationError(field, 'Endpoint URL must not contain credentials, query strings, or fragments.');
  }
  const allowed = url.protocol === 'https:' || (url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname));
  if (!allowed) {
    throw new ConsoleValidationError(field, 'Endpoint URL must use https://, or http:// on loopback (127.0.0.1, ::1, localhost).');
  }
  return trimmed;
}

function cleanObject<T extends Record<string, unknown>>(obj: T): Partial<T> {
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined)) as Partial<T>;
}

async function tryReloadDaemon(storePath: string): Promise<boolean> {
  try {
    await callService(storePath, 'config.reload', {}, { spawn: false, timeoutMs: 800 });
    return true;
  } catch {
    return false;
  }
}

export interface ConfigUpdatePatch {
  preset?: string;
  clear_preset_overrides?: boolean;
  main_policy?: string | null;
  forget_mode?: string | null;
  timezone?: string | null;
  budgets?: Partial<Record<keyof Budgets, number | null>>;
  compile?: {
    enabled?: boolean;
    base_url?: string;
    model?: string;
    api_key_env?: string;
    reasoning_effort?: ReasoningEffort;
    cues?: boolean;
    private_cues?: boolean;
    use?: boolean;
    agenda?: boolean;
    aux?: {
      base_url?: string;
      model?: string;
      api_key_env?: string;
      reasoning_effort?: ReasoningEffort;
    };
  };
  embedding?: {
    enabled: boolean;
    preset?: string;
    mode?: 'endpoint' | 'sidecar';
    model?: string;
    dim?: number;
    endpoint?: string;
    python?: string;
    device?: string;
    dtype?: 'bf16' | 'fp16' | 'fp32';
    open_similarity?: number;
    private_similarity?: number;
    cue_open_similarity?: number;
    cue_private_similarity?: number;
    timeout_ms?: number;
    limit?: number;
  };
  rerank?: {
    enabled: boolean;
    preset?: string;
    mode?: 'endpoint' | 'sidecar';
    model?: string;
    endpoint?: string;
    python?: string;
    device?: string;
    dtype?: 'bf16' | 'fp16' | 'fp32';
    top_k?: number;
    open_threshold?: number;
    private_threshold?: number;
    timeout_ms?: number;
  };
  agents?: {
    claude_code_model_location?: 'cloud' | 'local';
    hermes_model_location?: 'cloud' | 'local';
  };
}

export async function updateConsoleConfig(
  storePath: string,
  patch: ConfigUpdatePatch,
  opts: { env?: Record<string, string | undefined> } = {},
): Promise<{ ok: true; reloaded: boolean; config: ConsoleState['config'] }> {
  const absStore = ensureStoreDir(storePath);
  let baseCfg: ServiceConfig = {};
  try {
    baseCfg = loadServiceConfig(absStore);
  } catch {
    // Allow repairing a broken valise.json via the console.
    baseCfg = {};
  }
  const next: ServiceConfig = structuredClone(baseCfg);
  const changed: string[] = [];

  if (patch.preset !== undefined) {
    if (!isPresetName(patch.preset)) {
      throw new ConsoleValidationError('preset', `Unknown preset "${patch.preset}". Choose warm, careful, or light.`);
    }
    next.preset = patch.preset;
    changed.push('preset');
    if (patch.clear_preset_overrides) {
      if (next.privacy) delete next.privacy.main_policy;
      if (next.privacy && !Object.keys(next.privacy).length) delete next.privacy;
      if (next.forget) delete next.forget.mode;
      if (next.forget && !Object.keys(next.forget).length) delete next.forget;
      if (next.compile) {
        delete next.compile.cues;
        delete next.compile.use;
      }
      if (next.budgets) {
        delete next.budgets.care_tokens;
        delete next.budgets.profile_tokens;
        delete next.budgets.turn_tokens;
        if (!Object.keys(next.budgets).length) delete next.budgets;
      }
    }
  }

  if (patch.main_policy !== undefined) {
    if (patch.main_policy === null || patch.main_policy === '') {
      if (next.privacy) delete next.privacy.main_policy;
      if (next.privacy && !Object.keys(next.privacy).length) delete next.privacy;
    } else {
      if (!(MAIN_POLICIES as readonly string[]).includes(patch.main_policy)) {
        throw new ConsoleValidationError('main_policy', `Invalid policy "${patch.main_policy}".`);
      }
      next.privacy = { ...next.privacy, main_policy: patch.main_policy as MainPolicy };
    }
    changed.push('privacy');
  }

  if (patch.forget_mode !== undefined) {
    if (patch.forget_mode === null || patch.forget_mode === '') {
      delete next.forget;
    } else if (patch.forget_mode !== 'keepsake' && patch.forget_mode !== 'simple') {
      throw new ConsoleValidationError('forget_mode', 'Forget mode must be keepsake or simple.');
    } else {
      next.forget = { mode: patch.forget_mode };
    }
    changed.push('forget');
  }

  if (patch.timezone !== undefined) {
    const tz = patch.timezone === null ? '' : String(patch.timezone).trim();
    if (!tz) {
      delete next.timezone;
    } else {
      try {
        validateTimezone(tz);
      } catch (e) {
        throw new ConsoleValidationError('timezone', e instanceof Error ? e.message : 'Invalid IANA timezone.', 'Example: Asia/Shanghai or Europe/Berlin');
      }
      next.timezone = tz;
    }
    changed.push('timezone');
  }

  if (patch.budgets !== undefined) {
    const merged: Record<string, number> = { ...(next.budgets ?? {}) };
    for (const [k, v] of Object.entries(patch.budgets)) {
      if (v === null || v === undefined) {
        delete merged[k];
      } else {
        if (typeof v !== 'number' || !Number.isInteger(v) || v < 0) {
          throw new ConsoleValidationError(`budgets.${k}`, `${k} must be a non-negative integer.`);
        }
        if (k === 'max_chars' && v > MAX_CHARS_LIMIT) {
          throw new ConsoleValidationError('budgets.max_chars', `max_chars cannot exceed ${MAX_CHARS_LIMIT}.`);
        }
        merged[k] = v;
      }
    }
    try {
      validateBudgets(merged, 'budgets');
    } catch (e) {
      throw new ConsoleValidationError('budgets', e instanceof Error ? e.message : String(e));
    }
    if (Object.keys(merged).length) next.budgets = merged as Partial<Budgets>;
    else delete next.budgets;
    changed.push('budgets');
  }

  if (patch.compile !== undefined) {
    const c = { ...(next.compile ?? {}) } as CompileRouteConfig;
    const p = patch.compile;
    if (p.enabled === false) {
      delete c.base_url;
      delete c.model;
      delete c.api_key_env;
      delete c.reasoning_effort;
      delete c.aux;
      if (p.agenda !== undefined) {
        if (p.agenda) c.agenda = true;
        else delete c.agenda;
      }
      if (p.cues !== undefined) c.cues = p.cues;
      if (p.use !== undefined) c.use = p.use;
      if (p.private_cues !== undefined) c.private_cues = p.private_cues;
    } else {
      if (p.base_url !== undefined) {
        const u = validateEndpointUrl(p.base_url, 'compile.base_url');
        if (u) c.base_url = u;
        else delete c.base_url;
      }
      if (p.model !== undefined) {
        const m = p.model.trim();
        if (m) c.model = m;
        else delete c.model;
      }
      if (p.api_key_env !== undefined) {
        const k = validateEnvVarName(p.api_key_env, 'compile.api_key_env');
        if (k) c.api_key_env = k;
        else delete c.api_key_env;
      }
      if (c.base_url && !c.model) {
        throw new ConsoleValidationError('compile.model', 'Model name is required when an endpoint URL is set.', 'Example: gpt-4o-mini or qwen-plus');
      }
      if (c.model && !c.base_url) {
        throw new ConsoleValidationError('compile.base_url', 'Endpoint URL is required when a compile model is set.', 'Example: https://api.openai.com/v1');
      }
      if (p.reasoning_effort !== undefined) c.reasoning_effort = p.reasoning_effort;
      if (p.cues !== undefined) c.cues = p.cues;
      if (p.private_cues !== undefined) c.private_cues = p.private_cues;
      if (p.use !== undefined) c.use = p.use;
      if (p.agenda !== undefined) c.agenda = p.agenda;
      if (p.aux !== undefined) {
        const aux = cleanObject({
          base_url: validateEndpointUrl(p.aux.base_url, 'compile.aux.base_url'),
          model: p.aux.model?.trim() || undefined,
          api_key_env: validateEnvVarName(p.aux.api_key_env, 'compile.aux.api_key_env'),
          reasoning_effort: p.aux.model?.trim() || p.aux.base_url?.trim() ? p.aux.reasoning_effort : undefined,
        });
        if (Object.keys(aux).length) c.aux = aux;
        else delete c.aux;
      }
    }
    try {
      validateCompileRoute(c, 'compile');
    } catch (e) {
      throw new ConsoleValidationError('compile', e instanceof Error ? e.message : String(e));
    }
    if (Object.keys(c).length) next.compile = c;
    else delete next.compile;
    changed.push('compile');
  }

  if (patch.embedding !== undefined) {
    const p = patch.embedding;
    if (!p.enabled) {
      delete next.embedding;
    } else {
      const presetName = (p.preset ?? 'jina-v5-small') as EmbeddingPresetName;
      if (!(presetName in EMBEDDING_PRESETS)) {
        throw new ConsoleValidationError('embedding.preset', `Unknown embedding preset "${presetName}".`);
      }
      const mode = p.mode ?? (p.python?.trim() ? 'sidecar' : 'endpoint');
      const rawEmb: EmbeddingConfig = {
        preset: presetName,
        ...(p.model?.trim() && { model: p.model.trim() }),
        ...(p.dim !== undefined && { dim: Number(p.dim) }),
        ...(p.open_similarity !== undefined && { open_similarity: Number(p.open_similarity) }),
        ...(p.private_similarity !== undefined && { private_similarity: Number(p.private_similarity) }),
        ...(p.cue_open_similarity !== undefined && { cue_open_similarity: Number(p.cue_open_similarity) }),
        ...(p.cue_private_similarity !== undefined && { cue_private_similarity: Number(p.cue_private_similarity) }),
        ...(p.timeout_ms !== undefined && { timeout_ms: Number(p.timeout_ms) }),
        ...(p.limit !== undefined && { limit: Number(p.limit) }),
        ...(mode === 'endpoint'
          ? { endpoint: p.endpoint?.trim() ?? '' }
          : {
              sidecar: {
                python: p.python?.trim() ?? '',
                ...(p.device?.trim() && { device: p.device.trim() }),
                ...(p.dtype && { dtype: p.dtype }),
              },
            }),
      };
      try {
        resolveEmbedding(rawEmb, 'embedding');
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        const m = /\bembedding\.([a-z0-9_]+)/i.exec(msg);
        const sub = m?.[1] === 'sidecar' && msg.includes('.python') ? 'python' : m?.[1];
        const field = sub ? `embedding.${sub}` : 'embedding';
        throw new ConsoleValidationError(field, msg);
      }
      next.embedding = rawEmb;
    }
    changed.push('embedding');
  }

  if (patch.rerank !== undefined) {
    const p = patch.rerank;
    if (!p.enabled) {
      delete next.rerank;
    } else {
      const presetName = (p.preset ?? 'bge-reranker-v2-m3') as RerankPresetName;
      if (!(presetName in RERANK_PRESETS)) {
        throw new ConsoleValidationError('rerank.preset', `Unknown rerank preset "${presetName}".`);
      }
      const mode = p.mode ?? (p.python?.trim() ? 'sidecar' : 'endpoint');
      const rawRerank: RerankConfig = {
        preset: presetName,
        ...(p.model?.trim() && { model: p.model.trim() }),
        ...(p.top_k !== undefined && { top_k: Number(p.top_k) }),
        ...(p.open_threshold !== undefined && { open_threshold: Number(p.open_threshold) }),
        ...(p.private_threshold !== undefined && { private_threshold: Number(p.private_threshold) }),
        ...(p.timeout_ms !== undefined && { timeout_ms: Number(p.timeout_ms) }),
        ...(mode === 'endpoint'
          ? { endpoint: p.endpoint?.trim() ?? '' }
          : {
              sidecar: {
                python: p.python?.trim() ?? '',
                ...(p.device?.trim() && { device: p.device.trim() }),
                ...(p.dtype && { dtype: p.dtype }),
              },
            }),
      };
      try {
        resolveRerank(rawRerank, 'rerank');
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        const m = /\brerank\.([a-z0-9_]+)/i.exec(msg);
        const sub = m?.[1] === 'sidecar' && msg.includes('.python') ? 'python' : m?.[1];
        const field = sub ? `rerank.${sub}` : 'rerank';
        throw new ConsoleValidationError(field, msg);
      }
      next.rerank = rawRerank;
    }
    changed.push('rerank');
  }

  if (patch.agents !== undefined) {
    next.agents = { ...(next.agents ?? {}) };
    if (patch.agents.claude_code_model_location) {
      const loc = patch.agents.claude_code_model_location;
      if (loc !== 'cloud' && loc !== 'local') throw new ConsoleValidationError('agents.claude-code', 'Must be cloud or local.');
      next.agents['claude-code'] = { ...(next.agents['claude-code'] ?? {}), model_location: loc };
    }
    if (patch.agents.hermes_model_location) {
      const loc = patch.agents.hermes_model_location;
      if (loc !== 'cloud' && loc !== 'local') throw new ConsoleValidationError('agents.hermes', 'Must be cloud or local.');
      next.agents.hermes = { ...(next.agents.hermes ?? {}), model_location: loc };
    }
    validatePrivacy(next);
    changed.push('agents');
  }

  saveServiceConfig(absStore, next);

  let registered: string | null = null;
  const db = openStore(absStore);
  try {
    registered = localRegistration(db);
    tx(db, () => {
      if (patch.preset !== undefined && baseCfg.preset !== next.preset) {
        audit(db, 'user', 'preset_set', 'privacy', { preset: baseCfg.preset ?? null }, { preset: next.preset });
      }
      if (changed.length) {
        audit(db, 'user', 'console_config_update', 'config', undefined, { keys: changed });
      }
    });
  } finally {
    db.close();
  }

  const reloaded = await tryReloadDaemon(absStore);
  return {
    ok: true,
    reloaded,
    config: buildConfigSummary(next, opts.env ?? process.env, registered),
  };
}

export async function setCompileModelLocation(
  storePath: string,
  location: 'local' | 'cloud',
  confirmed: boolean,
  env: Record<string, string | undefined> = process.env,
): Promise<{ ok: true; location: 'local' | 'cloud'; reloaded: boolean; config: ConsoleState['config'] }> {
  if (location !== 'local' && location !== 'cloud') {
    throw new ConsoleValidationError('location', 'Location must be local or cloud.');
  }
  const absStore = ensureStoreDir(storePath);
  const cfg = loadServiceConfig(absStore);
  if (location === 'local') {
    if (!compileConfigured(cfg)) {
      throw new ConsoleValidationError('compile', 'Configure a compile endpoint and model before registering it as local.');
    }
    if (!confirmed) {
      throw new ConsoleValidationError('confirmed', 'Explicit confirmation is required to register this route as local.');
    }
  }
  const db = openStore(absStore);
  let registered: string | null = null;
  try {
    const prevFp = localRegistration(db);
    const fp = routeFingerprint(cfg.compile);
    tx(db, () => {
      if (location === 'local') {
        db.prepare('INSERT INTO flags(name, value) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET value = excluded.value').run(LOCAL_ROUTE_FLAG, fp);
        audit(db, 'user', 'compile_location_set', 'privacy', { local: prevFp === fp }, { local: true, model: cfg.compile?.model });
        registered = fp;
      } else {
        db.prepare('DELETE FROM flags WHERE name = ?').run(LOCAL_ROUTE_FLAG);
        audit(db, 'user', 'compile_location_set', 'privacy', { local: prevFp === fp }, { local: false });
        registered = null;
      }
    });
  } finally {
    db.close();
  }
  const reloaded = await tryReloadDaemon(absStore);
  return { ok: true, location, reloaded, config: buildConfigSummary(cfg, env, registered) };
}

export interface MemoryEditPatch {
  gist?: string;
  detail?: string | null;
  condition?: string | null;
  importance?: number;
  visibility?: Visibility;
  locked?: boolean;
  occurs_from_date?: string | null;
  occurs_to_date?: string | null;
  occurs_precision?: OccursPrecision | null;
  expected_version?: number;
}

export function editMemoryItem(storePath: string, itemId: string, patch: MemoryEditPatch): ItemRow {
  const absStore = ensureStoreDir(storePath);
  const cfg = loadServiceConfig(absStore);
  const tz = effectiveTimezone(cfg);
  const db = openStore(absStore);
  try {
    const before = getItem(db, itemId);
    if (!before) throw new ConsoleNotFoundError(`Item not found: ${itemId}`);
    if (patch.expected_version !== undefined && before.version !== patch.expected_version) {
      throw new ConsoleConflictError(`Item ${itemId} changed (expected v${patch.expected_version}, have v${before.version}). Refresh and try again.`);
    }

    const itemPatch: ItemPatch = {};
    if (patch.gist !== undefined) {
      const trimmed = patch.gist.trim();
      if (!trimmed) throw new ConsoleValidationError('gist', 'Memory text cannot be empty.');
      const cleanGist = redact(trimmed).text;
      const limit = isAgenda(before) ? AGENDA_GIST_MAX_CHARS : GIST_MAX_CHARS;
      if (!gistFits(cleanGist, limit)) {
        throw new ConsoleValidationError('gist', `Summary exceeds ${limit} CJK / ${limit * 2} Latin characters.`);
      }
      itemPatch.gist = cleanGist;
    }
    if (patch.detail !== undefined && before.kind !== 'rule') {
      itemPatch.detail = patch.detail === null || !patch.detail.trim() ? null : redact(patch.detail.trim()).text;
    }
    if (patch.condition !== undefined) {
      itemPatch.condition = patch.condition === null || !patch.condition.trim() ? null : redact(patch.condition.trim()).text;
    }
    if (patch.importance !== undefined) {
      if (!Number.isInteger(patch.importance) || patch.importance < 1 || patch.importance > 4) {
        throw new ConsoleValidationError('importance', 'Importance must be an integer between 1 and 4.');
      }
      itemPatch.importance = patch.importance;
    }
    if (patch.visibility !== undefined) {
      if (!['open', 'private', 'sealed'].includes(patch.visibility)) {
        throw new ConsoleValidationError('visibility', 'Visibility must be open, private, or sealed.');
      }
      itemPatch.visibility = patch.visibility;
    }
    if (patch.locked !== undefined) {
      itemPatch.locked = patch.locked ? 1 : 0;
    }

    let occursFrom: number | undefined;
    let occursTo: number | undefined;
    let occursPrecision: OccursPrecision | undefined;
    if (isAgenda(before)) {
      if (patch.occurs_from_date !== undefined) {
        if (typeof patch.occurs_from_date !== 'string' || !patch.occurs_from_date.trim()) {
          throw new ConsoleValidationError('occurs_from_date', 'Start date (YYYY-MM-DD) is required for timeline entries.');
        }
        try {
          requireIsoDate(patch.occurs_from_date.trim());
        } catch (e) {
          throw new ConsoleValidationError('occurs_from_date', e instanceof Error ? e.message : 'Invalid YYYY-MM-DD date.');
        }
        const ts = parseLocalDateToNoonTs(patch.occurs_from_date.trim(), tz);
        if (ts === null) throw new ConsoleValidationError('occurs_from_date', 'Invalid calendar date.');
        occursFrom = ts;
      }
      if (patch.occurs_to_date !== undefined) {
        if (typeof patch.occurs_to_date !== 'string' || !patch.occurs_to_date.trim()) {
          throw new ConsoleValidationError('occurs_to_date', 'End date (YYYY-MM-DD) is required for timeline entries.');
        }
        try {
          requireIsoDate(patch.occurs_to_date.trim());
        } catch (e) {
          throw new ConsoleValidationError('occurs_to_date', e instanceof Error ? e.message : 'Invalid YYYY-MM-DD date.');
        }
        const ts = parseLocalDateToNoonTs(patch.occurs_to_date.trim(), tz);
        if (ts === null) throw new ConsoleValidationError('occurs_to_date', 'Invalid calendar date.');
        occursTo = ts;
      }
      if (patch.occurs_precision !== undefined) {
        if (typeof patch.occurs_precision !== 'string' || !(OCCURS_PRECISIONS as readonly string[]).includes(patch.occurs_precision)) {
          throw new ConsoleValidationError('occurs_precision', `Invalid precision: ${String(patch.occurs_precision)}`);
        }
        occursPrecision = patch.occurs_precision;
      }
      const nextFrom = occursFrom !== undefined ? occursFrom : before.occurs_from_ts;
      const nextTo = occursTo !== undefined ? occursTo : (before.occurs_to_ts ?? nextFrom);
      const nextPrec = occursPrecision !== undefined ? occursPrecision : before.occurs_precision;
      if (nextFrom == null) throw new ConsoleValidationError('occurs_from_date', 'Timeline entry must have a start date.');
      if (nextTo == null) throw new ConsoleValidationError('occurs_to_date', 'Timeline entry must have an end date.');
      if (nextPrec == null) throw new ConsoleValidationError('occurs_precision', 'Timeline entry must have a date precision.');
      if (nextFrom > nextTo) {
        throw new ConsoleValidationError('occurs_to_date', 'End date must be on or after the start date.');
      }
    }

    return tx(db, () => {
      let current = before;
      if (Object.keys(itemPatch).length) {
        current = updateItem(db, itemId, before.version, itemPatch, 'user');
      }
      if (isAgenda(before) && (occursFrom !== undefined || occursTo !== undefined || occursPrecision !== undefined)) {
        const nextFrom = occursFrom !== undefined ? occursFrom : (current.occurs_from_ts ?? null);
        const nextTo = occursTo !== undefined ? occursTo : (current.occurs_to_ts ?? nextFrom);
        const nextPrec = occursPrecision !== undefined ? occursPrecision : (current.occurs_precision ?? null);
        db.prepare(
          'UPDATE items SET occurs_from_ts = ?, occurs_to_ts = ?, occurs_precision = ?, updated_ts = ?, version = version + 1 WHERE item_id = ?',
        ).run(nextFrom, nextTo, nextPrec, nowTs(), itemId);
        audit(
          db,
          'user',
          'agenda_dates_update',
          itemId,
          { occurs_from_ts: current.occurs_from_ts ?? null, occurs_to_ts: current.occurs_to_ts ?? null, occurs_precision: current.occurs_precision ?? null },
          { occurs_from_ts: nextFrom, occurs_to_ts: nextTo, occurs_precision: nextPrec },
        );
        current = getItem(db, itemId)!;
      }
      invalidateExperienceProfiles(db);
      setFlag(db, PROFILE_DIRTY, '1');
      return current;
    });
  } finally {
    db.close();
  }
}

export function approveMemoryItem(storePath: string, itemId: string, visibility?: Visibility): ItemRow {
  const absStore = ensureStoreDir(storePath);
  const db = openStore(absStore);
  try {
    const it = getItem(db, itemId);
    if (!it) throw new ConsoleNotFoundError(`Item not found: ${itemId}`);
    if (it.status !== 'candidate') {
      throw new ConsoleValidationError('status', `Only candidate items can be approved (current status: ${it.status}).`);
    }
    if (visibility !== undefined && !['open', 'private', 'sealed'].includes(visibility)) {
      throw new ConsoleValidationError('visibility', 'Visibility must be open, private, or sealed.');
    }
    return tx(db, () => {
      const after = approveItem(db, itemId, 'user', visibility);
      invalidateExperienceProfiles(db);
      setFlag(db, PROFILE_DIRTY, '1');
      return after;
    });
  } finally {
    db.close();
  }
}

export function forgetMemoryToNotebook(storePath: string, itemId: string): { items: number; records: number } {
  const absStore = ensureStoreDir(storePath);
  const db = openStore(absStore);
  try {
    const res = forgetToNotebook(db, itemId);
    if (!res) throw new ConsoleNotFoundError(`Item not found: ${itemId}`);
    return res;
  } finally {
    db.close();
  }
}

export function restoreNotebookItem(storePath: string, itemId: string): { items: number } {
  const absStore = ensureStoreDir(storePath);
  const db = openStore(absStore);
  try {
    const res = restoreFromNotebook(db, itemId);
    if (!res) throw new ConsoleNotFoundError(`Item is not in the notebook: ${itemId}`);
    return res;
  } finally {
    db.close();
  }
}

function resolveDeleteForgetTarget(db: Db, spec: DeleteTargetSpec): ForgetTarget {
  if (spec.kind === 'item') {
    const id = spec.item_id?.trim() ?? '';
    if (!id || !getItem(db, id)) throw new ConsoleNotFoundError(`Item not found: ${id || '(missing)'}`);
    return { type: 'item', itemId: id };
  }
  if (spec.kind === 'notebook_item') {
    const id = spec.item_id?.trim() ?? '';
    const ids = id ? notebookDeleteTargets(db, id) : [];
    if (!ids.length) throw new ConsoleNotFoundError(`Notebook item not found: ${id || '(missing)'}`);
    return { type: 'items', itemIds: ids };
  }
  if (spec.kind === 'notebook_all') {
    const ids = notebookDeleteTargets(db, 'all');
    if (!ids.length) throw new ConsoleNotFoundError('Notebook is empty.');
    return { type: 'items', itemIds: ids };
  }
  throw new ConsoleValidationError('kind', `Unsupported delete target: ${String(spec.kind)}`);
}

export function previewPermanentDelete(
  storePath: string,
  spec: DeleteTargetSpec,
  tokens: DeleteTokenStore,
): { preview: ForgetPreview; confirm_token: string; expires_at: number } {
  const absStore = ensureStoreDir(storePath);
  const db = openStore(absStore);
  try {
    const forgetTarget = resolveDeleteForgetTarget(db, spec);
    const preview = previewForget(db, forgetTarget);
    const issued = tokens.issue(absStore, spec, forgetTarget);
    return { preview, confirm_token: issued.token, expires_at: issued.expires_at };
  } finally {
    db.close();
  }
}

export function confirmPermanentDelete(
  storePath: string,
  confirmToken: string,
  spec: DeleteTargetSpec,
  tokens: DeleteTokenStore,
): ReturnType<typeof executeForget> {
  const absStore = ensureStoreDir(storePath);
  const entry = tokens.consume(confirmToken, absStore, spec);
  const db = openStore(absStore);
  try {
    return executeForget(db, entry.forgetTarget);
  } finally {
    db.close();
  }
}

export type ScheduleAddInput =
  | { type: 'dated_event'; title: string; date: string; time: string }
  | { type: 'recurring'; title: string; day: string; time: string; from?: string; through?: string };

export function addScheduleEntry(storePath: string, input: ScheduleAddInput): { ok: true; revision: string } {
  const absStore = ensureStoreDir(storePath);
  const schedPath = join(dirname(absStore), 'schedule.md');
  const file = loadScheduleFile(schedPath);
  let title: string;
  let time: string;
  try {
    title = cleanCell(input.title);
    time = requireScheduleTime(input.time.trim());
  } catch (e) {
    throw new ConsoleValidationError(
      e instanceof ScheduleInputError ? 'time' : 'title',
      e instanceof Error ? e.message : 'Invalid schedule entry.',
    );
  }

  let additions: Partial<Record<'Recurring' | 'Dated events', string>>;
  if (input.type === 'dated_event') {
    let date: string;
    try {
      date = requireIsoDate(input.date.trim());
    } catch (e) {
      throw new ConsoleValidationError('date', e instanceof Error ? e.message : 'Expected YYYY-MM-DD.');
    }
    const id = `evt-${digest(JSON.stringify([arrangementKey(title), date])).slice(0, 16)}`;
    const event: DatedEvent = { id, title, date, time, receipt: '' };
    additions = { 'Dated events': datedEventRow(event) };
  } else if (input.type === 'recurring') {
    let day;
    let from = '';
    let through = '';
    try {
      day = requireScheduleDay(input.day.trim());
      if (input.from?.trim()) from = requireIsoDate(input.from.trim());
      if (input.through?.trim()) through = requireIsoDate(input.through.trim());
      if (from && through && from > through) throw new ScheduleInputError('Start date must be on or before end date.');
    } catch (e) {
      throw new ConsoleValidationError('day', e instanceof Error ? e.message : 'Invalid recurring day or date bounds.');
    }
    const existing = file.recurring.find(({ value }) => arrangementKey(value.title) === arrangementKey(title))?.value;
    const id = existing?.id ?? `arr-${digest(arrangementKey(title)).slice(0, 12)}`;
    const row: Recurring = { id, title: existing?.title ?? title, day, time, from, through, receipt: '' };
    additions = { Recurring: recurringRow(row) };
  } else {
    throw new ConsoleValidationError('type', 'Schedule entry type must be dated_event or recurring.');
  }

  const ok = commitScheduleFile(schedPath, file, new Map(), additions);
  if (!ok) {
    throw new ConsoleConflictError('Could not save schedule.md (conflicting entry or concurrent edit). Check for overlapping recurring periods or duplicate dates.');
  }
  const updated = loadScheduleFile(schedPath);
  return { ok: true, revision: updated.revision };
}

export type ScheduleUpdateInput =
  | { type: 'dated_event'; id: string; title: string; date: string; time: string }
  | { type: 'recurring'; id: string; original_from?: string; title: string; day: string; time: string; from?: string; through?: string };

export type ScheduleDeleteInput =
  | { type: 'dated_event'; id: string }
  | { type: 'recurring'; id: string; from?: string };

export function updateScheduleEntry(storePath: string, input: ScheduleUpdateInput): { ok: true; revision: string } {
  const absStore = ensureStoreDir(storePath);
  const schedPath = join(dirname(absStore), 'schedule.md');
  const file = loadScheduleFile(schedPath);
  let title: string;
  let time: string;
  try {
    title = cleanCell(input.title);
    time = requireScheduleTime(String(input.time ?? '').trim());
  } catch (e) {
    throw new ConsoleValidationError(
      e instanceof ScheduleInputError ? 'time' : 'title',
      e instanceof Error ? e.message : 'Invalid schedule entry.',
    );
  }

  const replacements = new Map<number, string>();
  if (input.type === 'dated_event') {
    const existing = file.events.find(({ value }) => value.id === input.id);
    if (!existing) throw new ConsoleNotFoundError(`Dated event not found: ${input.id}`);
    let date: string;
    try {
      date = requireIsoDate(String(input.date ?? '').trim());
    } catch (e) {
      throw new ConsoleValidationError('date', e instanceof Error ? e.message : 'Expected YYYY-MM-DD.');
    }
    replacements.set(existing.index, datedEventRow({ ...existing.value, title, date, time }));
  } else if (input.type === 'recurring') {
    const matches = file.recurring.filter(({ value }) =>
      value.id === input.id && (input.original_from === undefined || value.from === input.original_from),
    );
    const existing = matches[0];
    if (!existing) throw new ConsoleNotFoundError(`Recurring entry not found: ${input.id}`);
    let day;
    let from = '';
    let through = '';
    try {
      day = requireScheduleDay(String(input.day ?? '').trim());
      if (input.from?.trim()) from = requireIsoDate(input.from.trim());
      if (input.through?.trim()) through = requireIsoDate(input.through.trim());
      if (from && through && from > through) throw new ScheduleInputError('Start date must be on or before end date.');
    } catch (e) {
      throw new ConsoleValidationError('day', e instanceof Error ? e.message : 'Invalid recurring day or date bounds.');
    }
    replacements.set(existing.index, recurringRow({ ...existing.value, title, day, time, from, through }));
    if (arrangementKey(existing.value.title) !== arrangementKey(title)) {
      for (const other of file.recurring) {
        if (other.index !== existing.index && other.value.id === existing.value.id) {
          replacements.set(other.index, recurringRow({ ...other.value, title }));
        }
      }
    }
  } else {
    throw new ConsoleValidationError('type', 'Schedule entry type must be dated_event or recurring.');
  }

  const ok = commitScheduleFile(schedPath, file, replacements, {});
  if (!ok) {
    throw new ConsoleConflictError('Could not update schedule.md (conflicting entry, duplicate date, or concurrent edit).');
  }
  const updated = loadScheduleFile(schedPath);
  return { ok: true, revision: updated.revision };
}

export function deleteScheduleEntry(storePath: string, input: ScheduleDeleteInput): { ok: true; revision: string } {
  const absStore = ensureStoreDir(storePath);
  const schedPath = join(dirname(absStore), 'schedule.md');
  const file = loadScheduleFile(schedPath);
  const removals = new Set<number>();

  if (input.type === 'dated_event') {
    const existing = file.events.find(({ value }) => value.id === input.id);
    if (!existing) throw new ConsoleNotFoundError(`Dated event not found: ${input.id}`);
    removals.add(existing.index);
  } else if (input.type === 'recurring') {
    const existing = file.recurring.find(({ value }) =>
      value.id === input.id && (input.from === undefined || value.from === input.from),
    );
    if (!existing) throw new ConsoleNotFoundError(`Recurring entry not found: ${input.id}`);
    removals.add(existing.index);
  } else {
    throw new ConsoleValidationError('type', 'Schedule entry type must be dated_event or recurring.');
  }

  const ok = commitScheduleFile(schedPath, file, new Map(), {}, removals);
  if (!ok) {
    throw new ConsoleConflictError('Could not delete schedule.md entry (date overrides may still reference this recurring occurrence, or file changed concurrently).');
  }
  const updated = loadScheduleFile(schedPath);
  return { ok: true, revision: updated.revision };
}

function assertAbsoluteDirPath(raw: unknown, field: string): string {
  if (typeof raw !== 'string' || !raw.trim() || !isAbsolute(raw.trim())) {
    throw new ConsoleValidationError(field, 'Enter an absolute directory path.', 'Example: /Users/you/hermes-valise-trial');
  }
  return resolve(raw.trim());
}

export async function inspectHermesProfile(
  profileDir: string,
  opts: { env?: Record<string, string | undefined>; skipDaemon?: boolean } = {},
): Promise<{ profile_dir: string; block: ReturnType<typeof hermesBlock>; store: string; checks: Check[]; ok: boolean }> {
  const dir = assertAbsoluteDirPath(profileDir, 'profile_dir');
  if (!existsSync(dir)) {
    throw new ConsoleNotFoundError(`Profile directory not found: ${dir}`);
  }
  const st = lstatSync(dir);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new ConsoleValidationError('profile_dir', 'Profile path must be a real directory (not a symlink).');
  }
  const { store, yaml } = profileStore(dir);
  const block = yaml ? hermesBlock(yaml) : {};
  const checks = await runDoctor({ profileDir: dir, env: opts.env ?? process.env, skipDaemon: opts.skipDaemon ?? true });
  return { profile_dir: dir, block, store, checks, ok: !checks.some((c) => c.status === 'fail') };
}

export async function initHermesProfileAction(
  profileDir: string,
  opts: { initHermesProfile?: (dir: string) => Promise<string> | string } = {},
): Promise<{ ok: true; profile_dir: string; config_path: string; store_path: string }> {
  const dir = assertAbsoluteDirPath(profileDir, 'profile_dir');
  let configPath: string;
  if (opts.initHermesProfile) {
    configPath = await opts.initHermesProfile(dir);
  } else {
    let hermes;
    try {
      hermes = await import('@valisememo/hermes/init.ts');
    } catch (e) {
      const code = (e as { code?: string }).code;
      if (code === 'ERR_MODULE_NOT_FOUND' || code === 'ERR_PACKAGE_PATH_NOT_EXPORTED') {
        throw new ConsoleUnavailableError('The @valisememo/hermes package is not installed in this workspace.');
      }
      throw e;
    }
    try {
      configPath = hermes.initProfile(dir);
    } catch (e) {
      throw new ConsoleValidationError('profile_dir', e instanceof Error ? e.message : String(e));
    }
  }
  return { ok: true, profile_dir: dir, config_path: configPath, store_path: join(dir, 'valisememo', 'memory.db') };
}

function patchValisememoYamlBlock(
  yaml: string,
  updates: { mode?: 'shadow' | 'active'; cli?: boolean; chat_id?: string; user_id?: string },
): string {
  const newline = yaml.includes('\r\n') ? '\r\n' : '\n';
  const out = yaml.split(/\r?\n/u);
  const start = out.findIndex((l) => /^valisememo:\s*(#.*)?$/u.test(l));
  if (start < 0) {
    throw new ConsoleValidationError('profile_dir', 'config.yaml does not contain a valisememo: block.');
  }
  const blockEnd = (): number => {
    for (let i = start + 1; i < out.length; i++) {
      if (/^\S/u.test(out[i]!) && !out[i]!.startsWith('#')) return i;
    }
    return out.length;
  };
  const findIn = (from: number, to: number, re: RegExp): number => {
    for (let i = from; i < to; i++) if (re.test(out[i]!)) return i;
    return -1;
  };

  if (updates.mode !== undefined) {
    const idx = findIn(start + 1, blockEnd(), /^  mode:\s*/u);
    if (idx >= 0) out[idx] = `  mode: ${updates.mode}`;
    else out.splice(start + 1, 0, `  mode: ${updates.mode}`);
  }
  if (updates.cli !== undefined) {
    const idx = findIn(start + 1, blockEnd(), /^  cli:\s*/u);
    if (idx >= 0) out[idx] = `  cli: ${updates.cli}`;
    else out.splice(start + 1, 0, `  cli: ${updates.cli}`);
  }
  if (updates.chat_id !== undefined || updates.user_id !== undefined) {
    const bEnd = blockEnd();
    let tIdx = findIn(start + 1, bEnd, /^  telegram:\s*(#.*)?$/u);
    if (tIdx < 0) {
      tIdx = start + 1;
      out.splice(tIdx, 0, '  telegram:');
    }
    const tgEnd = (): number => {
      const lim = blockEnd();
      for (let i = tIdx + 1; i < lim; i++) {
        if (/^  [a-z_]+:/u.test(out[i]!)) return i;
      }
      return lim;
    };
    if (updates.chat_id !== undefined) {
      const cIdx = findIn(tIdx + 1, tgEnd(), /^    chat_id:\s*/u);
      const val = updates.chat_id ? `"${updates.chat_id}"` : '""';
      if (cIdx >= 0) out[cIdx] = `    chat_id: ${val}`;
      else out.splice(tIdx + 1, 0, `    chat_id: ${val}`);
    }
    if (updates.user_id !== undefined) {
      const uIdx = findIn(tIdx + 1, tgEnd(), /^    user_id:\s*/u);
      const val = updates.user_id ? `"${updates.user_id}"` : '""';
      if (uIdx >= 0) out[uIdx] = `    user_id: ${val}`;
      else out.splice(tIdx + 1, 0, `    user_id: ${val}`);
    }
  }
  return out.join(newline);
}

export interface HermesConfigPatch {
  profile_dir: string;
  mode?: 'shadow' | 'active';
  cli?: boolean;
  telegram_chat_id?: string;
  telegram_user_id?: string;
  rebind?: boolean;
}

export function updateHermesProfileConfig(patch: HermesConfigPatch): {
  ok: true;
  profile_dir: string;
  block: ReturnType<typeof hermesBlock>;
  entries?: string[];
} {
  const dir = assertAbsoluteDirPath(patch.profile_dir, 'profile_dir');
  if (!existsSync(dir)) throw new ConsoleNotFoundError(`Hermes profile directory not found: ${dir}`);
  const dirSt = lstatSync(dir);
  if (dirSt.isSymbolicLink() || !dirSt.isDirectory()) {
    throw new ConsoleValidationError('profile_dir', 'Profile path must be a real directory.');
  }
  const configPath = join(dir, 'config.yaml');
  if (!existsSync(configPath) || lstatSync(configPath).isSymbolicLink()) {
    throw new ConsoleValidationError('profile_dir', 'Target directory is missing a regular config.yaml file.');
  }
  const pluginLink = join(dir, 'plugins', 'valisememo');
  if (!existsSync(pluginLink)) {
    throw new ConsoleValidationError('profile_dir', 'Target directory does not have plugins/valisememo linked.');
  }

  if (patch.mode !== undefined && patch.mode !== 'shadow' && patch.mode !== 'active') {
    throw new ConsoleValidationError('mode', 'Hermes mode must be shadow or active.');
  }
  if (patch.cli !== undefined && typeof patch.cli !== 'boolean') {
    throw new ConsoleValidationError('cli', 'cli must be true or false.');
  }
  if (patch.rebind !== undefined && typeof patch.rebind !== 'boolean') {
    throw new ConsoleValidationError('rebind', 'rebind must be true or false.');
  }
  if (patch.telegram_chat_id !== undefined && typeof patch.telegram_chat_id !== 'string') {
    throw new ConsoleValidationError('telegram_chat_id', 'Telegram chat_id must be a numeric string.');
  }
  if (patch.telegram_user_id !== undefined && typeof patch.telegram_user_id !== 'string') {
    throw new ConsoleValidationError('telegram_user_id', 'Telegram user_id must be a numeric string.');
  }
  const chatId = patch.telegram_chat_id !== undefined ? patch.telegram_chat_id.trim() : undefined;
  const userId = patch.telegram_user_id !== undefined ? patch.telegram_user_id.trim() : undefined;
  if (chatId !== undefined && chatId !== '' && !/^\d+$/u.test(chatId)) {
    throw new ConsoleValidationError('telegram_chat_id', 'Telegram chat_id must be numeric digits only.');
  }
  if (userId !== undefined && userId !== '' && !/^\d+$/u.test(userId)) {
    throw new ConsoleValidationError('telegram_user_id', 'Telegram user_id must be numeric digits only.');
  }

  const rawYaml = readFileSync(configPath, 'utf8');
  const nextYaml = patchValisememoYamlBlock(rawYaml, {
    ...(patch.mode !== undefined && { mode: patch.mode }),
    ...(patch.cli !== undefined && { cli: patch.cli }),
    ...(chatId !== undefined && { chat_id: chatId }),
    ...(userId !== undefined && { user_id: userId }),
  });

  const tmp = `${configPath}.${process.pid}.tmp`;
  writeFileSync(tmp, nextYaml, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, configPath);

  const block = hermesBlock(nextYaml);
  let entries: string[] | undefined;
  if (patch.rebind) {
    const computed: string[] = [];
    if (block.cli === 'true') computed.push('cli');
    if (block.chat_id && block.user_id) computed.push(`telegram:${block.chat_id}:${block.user_id}`);
    if (!computed.length) {
      throw new ConsoleValidationError('rebind', 'Enable CLI or provide both Telegram chat_id and user_id before binding entries.');
    }
    const { store } = profileStore(dir);
    entries = bindHermesEntries(store, computed);
  }
  return { ok: true, profile_dir: dir, block, ...(entries && { entries }) };
}

export function bindHermesEntries(storePath: string, entries: string[]): string[] {
  if (!Array.isArray(entries) || entries.length === 0) {
    throw new ConsoleValidationError('entries', 'At least one entry (cli or telegram:<chat_id>:<user_id>) is required.');
  }
  for (const e of entries) {
    if (e !== 'cli' && !/^telegram:\d+:\d+$/u.test(e)) {
      throw new ConsoleValidationError('entries', `Invalid entry "${e}". Use "cli" or "telegram:<chat_id>:<user_id>".`);
    }
  }
  const absStore = ensureStoreDir(storePath);
  const db = openStore(absStore);
  try {
    return new MemoryService(db).setEntries('hermes', entries).entries;
  } finally {
    db.close();
  }
}

export function formatIsoDateInStoreTz(ts: number | null | undefined, tz: string): string {
  if (ts == null) return '';
  return formatIsoDate(ts, tz);
}

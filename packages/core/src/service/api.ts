// The v2 host API (docs/09 §9.3): five calls, a thin layer over today's code. It follows the old Hermes worker's
// experience pipeline (`turn`, `#context`, `#autoRemember`, `#access`; HERMES-V2 ported the rest here) so recall, the
// batch compile path (compile/experience.ts) and the frozen profile share one set of semantics. Rollover, handles,
// host rules and profile freezing stay inside; hosts pass only the contract's fields.

import { createHash } from 'node:crypto';
import { type Db, getFlag, newId, nowTs, setFlag, tx } from '../store/db.ts';
import { appendRecord, closeSession, getRecord, openSession, type EndReason, type RecordRow } from '../store/records.ts';
import { audit } from '../store/audit.ts';
import { forgetGeneration } from '../store/forget.ts';
import { aliasesOf, getItem, privacyFeeds, type ItemRow } from '../store/items.ts';
import { contentKeys, isContentKey } from '../compile/content-keys.ts';
import { logInjection } from '../store/injections.ts';
import { experienceRecordPrivacy, experienceVisibleRecordText } from '../store/experience.ts';
import { checkRollover, rollover } from '../capture/rollover.ts';
import { redact } from '../capture/redact.ts';
import { detectNewSessionRequest } from '../capture/directives.ts';
import { detectExperienceRemember, markExperienceControl } from '../capture/experience.ts';
import { secrecyRequested } from '../compile/faithful.ts';
import { reconcileScheduleCalendar, runSchedule, type ScheduleCalendarEvent, type ScheduleRequest } from '../control/schedule/schedule.ts';
import { preTurn, postTurn, renderProfile, sessionInjections, type InjectionView, type ToolEvent } from './turn.ts';
import { frozenProfile, profilePicks, renderDeterministicProfile, type FrozenProfile } from '../compile/profile.ts';
import { summarizeToolRecord } from '../compile/experience.ts';
import { experienceForbiddenIds } from '../store/experience.ts';
import { formatPersonIndexLine, indexEligiblePeople, isPersonItem, matchMentionedPeople } from '../store/people.ts';
import { userIsSubject } from '../retrieve/experience-policy.ts';
import { AGENDA_GUIDE, AGENDA_PRIVATE_NOTE, HandleMap, neutralizeTags, oneLine, renderMemoryBlock, STATIC_INSTRUCTIONS } from '../retrieve/render.ts';
import { scanAgenda } from '../retrieve/agenda.ts';
import { canRead, evaluate, type Principal } from '../iam/policy.ts';
import { BUILTIN_ROLE_IDS, mainPrincipal, type MainPolicy } from '../iam/builtin.ts';
import { principalFor } from '../iam/store.ts';
import { careText, dropNoteOnlySection, mainGuide, noteTurnBlock, selectCare, stripCare, withCare } from '../retrieve/care.ts';
import { hybridTopicFrame } from '../retrieve/hybrid-policy.ts';
import { recall, type RecallObservation } from '../retrieve/recall.ts';
import { resolveConfig, type RetrieveConfig } from '../retrieve/config.ts';
import { scoreParts } from '../retrieve/score.ts';
import { estimateTokens } from '../retrieve/tokens.ts';
import { countAssistantUse } from '../retrieve/use.ts';
import { allEntries, type RecallEntry } from '../retrieve/types.ts';
import {
  correctExperience, experienceCorrectionDirectives, forgetExperience, lookupExperience, rememberExperience, type ExperienceAccess,
} from '../control/experience.ts';
import { executeForget, previewForget } from '../control/forget.ts';
import { DELETE_ASKED, forgetRequested, physicalForgetConfirmed } from '../capture/experience.ts';
import { forgetToNotebook } from '../control/notebook.ts';
import { resolvePreset } from './presets.ts';
import { agentOptions, BUDGETS, effectiveAgenda, resolveBudgets, type Budgets, type ServiceConfig } from './config.ts';
import { sessionHandle } from './handle.ts';
import { resolveEmbedding } from '../retrieve/embedding.ts';
import { resolveRerank, RerankChannel, type Reranker, type RerankOutcome } from '../retrieve/rerank.ts';
import { VectorChannel, type VectorEmbedder, type VectorOutcome } from '../retrieve/vector.ts';
import { ensurePrivacyDefault, privacyRetrieveConfig, privacyState } from './privacy.ts';

export interface SessionOpenInput {
  agent: string; host_session_id: string; now?: number;
  /** HERMES-V2: the entry point this session comes from, and every entry point the host has bound. */
  entry?: string; entries?: string[];
  /** Host run mode, recorded for `valise status` (e.g. Hermes shadow / active). */
  mode?: string;
  /** Omit the resident private care area from the returned profile (e.g. third-party or external-draft turn). */
  suppress_care?: boolean;
}
export interface SessionOpenResult { session_id: string; context: string }
export interface TurnUserInput {
  session_id: string; text: string; now?: number;
  /** HERMES-V2: the host's id for this message; a repeated id returns the same context and writes nothing. */
  host_message_id?: string;
  /** Record the turn only: no recall, no injection, no auto-remember (a host's shadow mode). */
  capture_only?: boolean;
  /** The host's current context size and window, for the size rollover triggers. */
  context_tokens?: number; context_window?: number;
  /** Omit non-profile items already shown earlier in this session (until compaction). */
  dedupe_session?: boolean;
  /**
   * AG-3 round 3: where this turn happens, declared by the host. `dm`: one-to-one with the user; anything else,
   * missing included, counts as `shared` (fail-closed). Only the <agenda> block reads it.
   */
  occasion?: 'dm' | 'shared';
}
export interface TurnControlInput {
  session_id: string;
  /** memory_view, memory_correct, memory_remember, archive_lookup, memory_forget or schedule. */
  name: string;
  args?: unknown;
  /** schedule: a calendar read the host observed in the same turn. */
  calendar?: { events: ScheduleCalendarEvent[]; complete: boolean } | null;
  /** AG-3 round 4: as on `turn.user`; schedule reads return entries only for main in `dm`. Missing counts as `shared`. */
  occasion?: 'dm' | 'shared';
}
export interface TurnToolInput { session_id: string; tool_name: string; tool_input: unknown; now?: number }
export interface TurnContextResult {
  context: string;
  injection_id: string | null;
  /** Set when max_chars, not the token budget, cut the block (also audited as `injection_cut`). */
  cut?: 'max_chars';
  /** True when the turn's frame targets another person or external audience and the care area should be suppressed. */
  suppress_care?: boolean;
}
export interface TurnAssistantInput {
  session_id: string; text: string; tool_events?: ToolEvent[]; now?: number;
  /** HERMES-V2: host ids of the messages this call records; a call whose ids are all recorded writes nothing. */
  host_message_ids?: string[];
}
export interface SessionCloseInput { session_id: string; reason: string; now?: number }

/** What the service tells its scheduler (the daemon). */
export interface ServiceEvents {
  /** A logical session ended (rollover, host close, a new host session): compile soon, forced. */
  batchRecommended?(): void;
  /** An assistant turn was recorded: (re)arm the idle compile. */
  assistantTurn?(): void;
}

export class UnknownSession extends Error {
  override name = 'UnknownSession';
}

/** HERMES-V2 owner lock: the host's bound entry points differ from the ones this store was bound to. */
export class EntryMismatch extends Error {
  override name = 'EntryMismatch';
}

/** HERMES-V2: the calling entry point is not one of the bound entry points. */
export class EntryNotBound extends Error {
  override name = 'EntryNotBound';
}

/** Rollover reasons that always carry a handoff card, and time rollovers that carry one when open loops remain. */
const HANDOFF_REASONS = new Set(['hard_tokens', 'soft_tokens', 'max_turns']);
const TIME_HANDOFF_REASONS = new Set(['idle', 'day_boundary']);
/** An `<agenda>` line whose tags (the first bracket) mark a private row or a schedule entry. */
const AGENDA_PROTECTED = /^- \[[^\]\n]*, (?:private|schedule)[,\]]/m;
const NEXT_ACTION = /(?:^|[。.!?！？]\s*)(?:下一步[，,:： ]?|接下来我会|我接下来会|Next(?: step)?[,:]\s*|I(?:'ll| will) next\s+)[^。!?！？\n]{2,150}/i;
const OPEN_LOOP = /(?:下一步|接下来(?:我会|需要|再|继续)?|待确认|待办|未完成|还没(?:有)?(?:修好|解决|定位|完成|处理|测完|查完)|尚未(?:完成|解决|确认)|明天继续|稍后继续|回头再(?:看|查|改|测)|排查中|继续排查|已排除|\b(?:next step|pending|to[- ]?do|follow[- ]?up|still investigating|unresolved|blocked on|resume tomorrow|pick up later)\b)/iu;
const TEMPORARY = /\b(?:just this time|this time only|for this (?:task|message))\b|仅此一次|这次|本次|当前任务/i;
const CONTROL_NAMES = new Set(['memory_view', 'memory_correct', 'memory_remember', 'archive_lookup', 'memory_forget', 'schedule']);

interface V2Session {
  session_id: string;
  handle: string;
  agent: string;
  host_session_id: string;
  profile: string;
  snapshot_id: string | null;
  profile_items: string;
  /** USE-1: the care-area ids inside profile_items (JSON array). */
  care_items: string;
  handles: string;
  generation: number;
}

/** Gate a logged item passed, and its score parts (for `valise inspect injections`). */
export interface InjectedItemTrace {
  item_id: string;
  score: number;
  visibility?: 'private';
  via?: string;
  agenda?: true;
  trigger: 'user_message' | 'tool';
  gate: string;
  channels?: string[];
  parts?: { importance: number; evidence: number; use: number; recency: number; relevance: number };
}

export { sessionHandle };

const TOOL_KINDS = new Set(['directive', 'boundary', 'preference']);
const CONTENT_TAGS = /<(?:handoff|directives|recalled|memory-private|corrections|memory-action|agenda)>/;

function excerpt(text: string, length: number): string {
  return [...oneLine(text).replace(/<(\/?)(corrections|temporary-override)\b/gi, '&lt;$1$2')].slice(0, length).join('');
}

/** Flattened string fields of a tool input, for a lexical query. */
function toolQuery(name: string, input: unknown): string {
  const parts: string[] = [name];
  const walk = (v: unknown, depth: number) => {
    if (depth > 3 || parts.join(' ').length > 500) return;
    if (typeof v === 'string') parts.push(v);
    else if (Array.isArray(v)) v.forEach((x) => walk(x, depth + 1));
    else if (v && typeof v === 'object') Object.values(v).forEach((x) => walk(x, depth + 1));
  };
  walk(input, 0);
  return [...parts.join(' ')].slice(0, 500).join('');
}

/** Drops trailing item lines until the block fits the token and character caps; '' if nothing fits. */
export function fitBlock(text: string, maxTokens: number, maxChars: number): string {
  return fitBlockInfo(text, maxTokens, maxChars).text;
}

/** As `fitBlock`, and says whether the character cap (not the token cap) forced a cut. */
export function fitBlockInfo(text: string, maxTokens: number, maxChars: number): { text: string; cut: 'max_chars' | 'tokens' | null } {
  const lines = text.split('\n');
  const fits = () => { const t = lines.join('\n'); return t.length <= maxChars && estimateTokens(t) <= maxTokens; };
  let cut: 'max_chars' | 'tokens' | null = null;
  while (!fits()) {
    const t = lines.join('\n');
    // The character cap is the binding one when the token cap alone would have let this text through.
    if (!cut) cut = estimateTokens(t) <= maxTokens ? 'max_chars' : 'tokens';
    let i = lines.length - 1;
    while (i >= 0 && !/^\s*- /.test(lines[i]!)) i--;
    if (i < 0) return { text: '', cut };
    lines.splice(i, 1);
  }
  // A section left with no lines is dropped with its tags; so is an <agenda> left with only its guide line.
  return { text: lines.join('\n').replace(/<([a-z-]+)>\n<\/\1>\n?/g, '').replace(/<agenda>\n[^\n]*\n<\/agenda>\n?/g, (m) => (/\n- /.test(m) ? m : '')), cut };
}

export class MemoryService {
  readonly db: Db;
  cfg: ServiceConfig;
  events: ServiceEvents;

  /** Budgets resolved from the current config (the daemon swaps `cfg` on reload). */
  get budgets(): Budgets { return resolveBudgets(this.cfg); }

  /** The local vector channel for turn.user; null when `embedding` is not configured. */
  vectors: VectorChannel | null;

  /** The local Cross-Encoder reranker for widened Top-K coarse recall; null when `rerank` is not configured. */
  reranker: RerankChannel | null;

  /** HERMES-V2: the store's schedule file (`turn.control` schedule); null disables the schedule tool. */
  schedulePath: string | null;

  constructor(
    db: Db,
    cfg: ServiceConfig = {},
    events: ServiceEvents = {},
    opts: { embedder?: VectorEmbedder; reranker?: Reranker; schedulePath?: string } = {},
  ) {
    this.db = db;
    this.cfg = cfg;
    this.events = events;
    this.schedulePath = opts.schedulePath ?? null;
    ensurePrivacyDefault(db);
    this.vectors = cfg.embedding ? new VectorChannel(db, resolveEmbedding(cfg.embedding), opts) : null;
    this.reranker = cfg.rerank ? new RerankChannel(db, resolveRerank(cfg.rerank), opts) : null;
  }

  /** The daemon swaps the channel when `embedding` changes on config.reload. */
  configureVectors(channel: VectorChannel | null): void {
    this.vectors = channel;
  }

  /** The daemon swaps the reranker when `rerank` changes on config.reload. */
  configureReranker(channel: RerankChannel | null): void {
    this.reranker = channel;
  }

  // ---- config ----

  retrieveConfig(agent: string): Partial<RetrieveConfig> {
    const opts = agentOptions(this.cfg, agent);
    const b = this.budgets;
    // Below the default turn budget the standing slice and the wrapper overhead shrink in proportion, so a small
    // budget still recalls something (at 1500 this is exactly 300 / 100, as before).
    const scale = Math.min(1, b.turn_tokens / BUDGETS.turn_tokens);
    const standing = Math.min(b.standing_tokens, Math.round(b.standing_tokens * scale), b.turn_tokens);
    const overhead = Math.round(100 * scale);
    return {
      model_location: opts.model_location,
      ...(this.cfg.timezone && { timezone: this.cfg.timezone }),
      ...privacyRetrieveConfig(privacyState(this.db).level),
      retrieval_budget_tokens: Math.max(0, b.turn_tokens - standing - overhead),
      standing_budget_tokens: standing,
      // More budget needs more candidates to fill it (the default 50 fills about 1,200 tokens).
      candidate_limit: Math.max(50, Math.ceil(50 * b.turn_tokens / BUDGETS.turn_tokens)),
    };
  }

  // ---- sessions ----

  #byHandle(handle: string): V2Session | undefined {
    return this.db.prepare(`SELECT v.* FROM v2_sessions v JOIN sessions s USING (session_id)
      WHERE v.handle = ? AND s.end_ts IS NULL ORDER BY v.rowid DESC LIMIT 1`).get(handle) as V2Session | undefined;
  }

  #current(handle: string): V2Session {
    const s = this.#byHandle(handle);
    if (!s) throw new UnknownSession('no open session for this session_id; call session.open');
    return s;
  }

  #insert(sessionId: string, agent: string, hostSessionId: string, now: number): void {
    this.db.prepare(`INSERT INTO v2_sessions (session_id, handle, agent, host_session_id, last_active_ts)
      VALUES (?, ?, ?, ?, ?)`).run(sessionId, sessionHandle(agent, hostSessionId), agent, hostSessionId, now);
  }

  #touch(sessionId: string, now: number): void {
    this.db.prepare('UPDATE v2_sessions SET last_active_ts = ? WHERE session_id = ?').run(now, sessionId);
  }

  /** Resolve the IAM principal bound to `agent` (configured role, built-in restricted role id, or main policy). */
  #principal(agent: string): Principal {
    const role = agentOptions(this.cfg, agent).role;
    if (role) return principalFor(this.db, role);
    if (BUILTIN_ROLE_IDS.has(agent)) return principalFor(this.db, agent);
    return mainPrincipal(this.#mainPolicy(agent));
  }

  /** Profile within the §9.4 budget: a valid snapshot if it fits, else a deterministic render of eligible items. */
  #profile(principal: Principal): FrozenProfile {
    const excluded = experienceForbiddenIds(this.db, true);
    const includes = (item: ItemRow) => item.partition !== 'self' && item.kind !== 'persona' && item.scope === 'global' && !excluded.has(item.item_id);
    const budget = this.budgets.profile_tokens;
    if (budget === 0) return { profile: '', snapshot_id: null, profileItemIds: [] };
    const tzConfig = this.cfg.timezone ? { timezone: this.cfg.timezone } : undefined;
    const snap = frozenProfile(this.db, budget, includes, { config: tzConfig, excludedItemIds: excluded, principal });
    if (estimateTokens(snap.profile) <= budget) return snap;
    const { lines, ids } = renderDeterministicProfile(profilePicks(this.db, nowTs(), includes, principal), budget, tzConfig?.timezone);
    const indexLine = principal.id === 'external' ? '' : formatPersonIndexLine(indexEligiblePeople(this.db, { excludedItemIds: excluded }));
    if (indexLine && estimateTokens([...lines, indexLine].join('\n')) <= budget) lines.push(indexLine);
    return { profile: lines.join('\n'), snapshot_id: null, profileItemIds: ids };
  }

  /** main's private-memory policy for this host (`privacy.main_policy`, IAM-1). */
  #mainPolicy(agent: string): MainPolicy {
    return agentOptions(this.cfg, agent).main_policy;
  }

  /** privacy_mode strict with a non-local model: the care area and topical private recall stay off. */
  #strictCloud(agent: string): boolean {
    const config = this.retrieveConfig(agent);
    return resolveConfig(config).privacy_mode === 'strict' && (config.model_location ?? 'cloud') !== 'local';
  }

  /**
   * The session's frozen profile; recomputed only after a forget or a visibility restriction (Hermes #frozen).
   * Under the `care` policy the private care area (retrieve/care.ts) is frozen with it, and its items join
   * `profile_items`, so turn recall never repeats them.
   */
  #frozen(sessionId: string, now = nowTs()): V2Session {
    const read = () => this.db.prepare('SELECT * FROM v2_sessions WHERE session_id = ?').get(sessionId) as unknown as V2Session;
    const prev = read();
    if (prev.generation === forgetGeneration(this.db)) return prev;
    const principal = this.#principal(prev.agent);
    const p = this.#profile(principal);
    let profile = p.profile.trim() ? renderProfile(neutralizeTags(p.profile)) : '';
    let ids = p.profileItemIds;
    let careIds: string[] = [];
    if (principal.id === 'main' && this.#mainPolicy(prev.agent) === 'care' && !this.#strictCloud(prev.agent)) {
      const care = selectCare(this.db, principal, now, this.budgets.care_tokens, this.cfg.timezone);
      profile = withCare(profile, careText(care));
      careIds = care.items.map((i) => i.item_id);
      ids = [...ids, ...careIds];
    }
    this.db.prepare(`UPDATE v2_sessions SET profile = ?, snapshot_id = ?, profile_items = ?, care_items = ?, generation = ? WHERE session_id = ?`)
      .run(profile, p.snapshot_id, JSON.stringify(ids), JSON.stringify(careIds), forgetGeneration(this.db), sessionId);
    return read();
  }

  sessionOpen(input: SessionOpenInput): SessionOpenResult {
    const agent = String(input.agent ?? '').trim();
    const host = String(input.host_session_id ?? '').trim();
    if (!agent || !host) throw new Error('session.open needs agent and host_session_id');
    const now = input.now ?? nowTs();
    let ended = false;
    let activated = false;
    const s = tx(this.db, () => {
      if (input.entries !== undefined) this.#checkEntries(agent, input.entries, input.entry);
      if (input.mode !== undefined) {
        // Leaving shadow lifts the compile hold (batch-compile.ts `shadowHold`): compile the backlog soon.
        activated = getFlag(this.db, `host_mode:${agent}`) === 'shadow' && String(input.mode) !== 'shadow';
        setFlag(this.db, `host_mode:${agent}`, String(input.mode));
      }
      const handle = sessionHandle(agent, host);
      let cur = this.#byHandle(handle);
      if (!cur) {
        const id = openSession(this.db, host, now);
        this.#insert(id, agent, host, now);
        cur = this.#byHandle(handle)!;
        ended = !!this.db.prepare(`SELECT 1 FROM sessions s JOIN v2_sessions v USING (session_id)
          WHERE v.agent = ? AND s.end_ts IS NOT NULL AND s.compiled = 0 LIMIT 1`).get(agent);
      }
      this.#touch(cur.session_id, now);
      return this.#frozen(cur.session_id, now);
    });
    if (ended || activated) this.events.batchRecommended?.();
    const principal = this.#principal(s.agent);
    const profile = input.suppress_care || principal.id !== 'main' ? stripCare(s.profile) : s.profile;
    // profile_tokens 0 means no resident profile and no guide; only a care area (when there is one) is sent then.
    const guide = principal.id === 'main' ? mainGuide(this.#mainPolicy(s.agent)) : STATIC_INSTRUCTIONS;
    const context = this.budgets.profile_tokens === 0 ? profile : [guide, profile].filter(Boolean).join('\n\n');
    return { session_id: s.handle, context };
  }

  /**
   * HERMES-V2 owner lock over a list: the first bound list is kept in the store; a host whose list differs is
   * refused (EntryMismatch), and so is an entry outside the list (EntryNotBound). `setEntries` rebinds on purpose.
   */
  #checkEntries(agent: string, entries: unknown, entry: unknown): void {
    const list = this.#entryList(entries);
    const key = `host_entries:${agent}`;
    const stored = getFlag(this.db, key);
    if (!stored) setFlag(this.db, key, JSON.stringify(list));
    else if (stored !== JSON.stringify(list)) throw new EntryMismatch('the bound entry points differ from the ones this store was bound to');
    if (entry !== undefined && !list.includes(String(entry))) throw new EntryNotBound('this entry point is not bound to the store');
  }

  #entryList(entries: unknown): string[] {
    if (!Array.isArray(entries) || !entries.length || entries.some((e) => typeof e !== 'string' || !e.trim())) {
      throw new Error('entries must be a non-empty list of strings');
    }
    return [...new Set((entries as string[]).map((e) => e.trim()))].sort();
  }

  /** Rebinds an agent's entry points (`valise hermes bind`); audited, content-free. */
  setEntries(agent: string, entries: unknown): { entries: string[] } {
    const list = this.#entryList(entries);
    tx(this.db, () => {
      const key = `host_entries:${String(agent)}`;
      const before = getFlag(this.db, key);
      setFlag(this.db, key, JSON.stringify(list));
      audit(this.db, 'user', 'host_entries_set', String(agent), before ? JSON.parse(before) : null, list);
    });
    return { entries: list };
  }

  sessionClose(input: SessionCloseInput): Record<string, never> {
    const now = input.now ?? nowTs();
    const closed = tx(this.db, () => {
      const s = this.#byHandle(String(input.session_id));
      if (!s) return false;
      const reason: EndReason = input.reason === 'clear' ? 'user_new' : 'host_new';
      closeSession(this.db, s.session_id, reason, undefined, true, now);
      this.db.prepare('DELETE FROM flags WHERE name = ?').run(`compact_after_inj:${s.session_id}`);
      return true;
    });
    if (closed) this.events.batchRecommended?.();
    return {};
  }

  #sessionShownIds(sessionId: string): string[] {
    const afterRowid = Number(getFlag(this.db, `compact_after_inj:${sessionId}`) ?? 0) || 0;
    const rows = this.db.prepare(
      `SELECT DISTINCT json_extract(j.value, '$.item_id') AS id
       FROM injections i, json_each(i.item_ids) j
       WHERE i.session_id = ? AND i.rowid > ?`,
    ).all(sessionId, afterRowid) as { id: string | null }[];
    return rows.map((r) => r.id).filter((id): id is string => typeof id === 'string' && id.length > 0);
  }

  /** Resets per-session recall deduplication after a host context compaction. */
  markCompacted(handle: string): void {
    const s = this.#byHandle(String(handle));
    if (!s) return;
    const maxRowid = (this.db.prepare('SELECT coalesce(max(rowid), 0) AS m FROM injections WHERE session_id = ?').get(s.session_id) as { m: number }).m;
    setFlag(this.db, `compact_after_inj:${s.session_id}`, String(maxRowid));
  }

  /**
   * What the host session was shown, turn by turn, across its rollovers (a host's own viewer, e.g. Pi `/memory`).
   * The owner's own TUI only: the rendered blocks are what the model saw. Unknown handles give an empty list.
   */
  sessionInjections(handle: string): InjectionView[] {
    const ids = (this.db.prepare('SELECT session_id FROM v2_sessions WHERE handle = ? ORDER BY rowid').all(handle) as { session_id: string }[])
      .map((r) => r.session_id);
    return ids.flatMap((id) => sessionInjections(this.db, id)).map((v, i) => ({ ...v, turn: i + 1 }));
  }

  // ---- turns ----

  #lastUserRecord(sessionId: string): string | undefined {
    return (this.db.prepare(`SELECT t.record_id FROM v2_turns t JOIN records r USING (record_id)
      WHERE t.session_id = ? ORDER BY r.rowid DESC LIMIT 1`).get(sessionId) as { record_id: string } | undefined)?.record_id;
  }

  #access(s: V2Session, recordId: string): ExperienceAccess {
    const prev = this.db.prepare(`SELECT t.record_id FROM v2_turns t JOIN records r USING (record_id)
      WHERE t.session_id = ? AND r.rowid < (SELECT rowid FROM records WHERE record_id = ?)
      ORDER BY r.rowid DESC LIMIT 1`).get(s.session_id, recordId) as { record_id: string } | undefined;
    const archive = this.db.prepare('SELECT DISTINCT session_id FROM v2_sessions').all() as { session_id: string }[];
    const profileItems = JSON.parse(s.profile_items) as string[];
    return {
      authorized: true, session_id: s.session_id, record_id: recordId,
      handles: HandleMap.from(JSON.parse(s.handles) as string[]),
      profileItemIds: profileItems,
      previousProfileItemIds: prev ? profileItems : [],
      ...(prev && { previousUserRecordId: prev.record_id }),
      archiveSessionIds: archive.map((r) => r.session_id),
      config: this.retrieveConfig(s.agent),
      forgetMode: resolvePreset(this.cfg).values.forget_mode,
    };
  }

  #autoRemember(s: V2Session, record: RecordRow): string | null {
    const candidate = detectExperienceRemember(experienceVisibleRecordText(this.db, record));
    if (!candidate) return null;
    let status: string;
    try {
      status = tx(this.db, () => rememberExperience(this.db, this.#access(this.#frozen(s.session_id), record.record_id), candidate).status);
    } catch {
      status = 'unavailable';
    }
    this.db.prepare('UPDATE v2_turns SET remember_status = ? WHERE record_id = ?').run(status, record.record_id);
    return status;
  }

  #finish(agent: string, block: string, now: number, injectionId: string | null, persist = true): TurnContextResult {
    const opts = agentOptions(this.cfg, agent);
    const budgets = this.budgets;
    if (budgets.turn_tokens === 0) return { context: '', injection_id: injectionId };
    if (!CONTENT_TAGS.test(block)) {
      const empty = opts.empty_time_line ? renderMemoryBlock({ now, config: resolveConfig(this.retrieveConfig(agent)), handles: new HandleMap() }).text : '';
      return { context: empty, injection_id: injectionId };
    }
    // AG-2: <agenda> has its own budget on top of turn_tokens, so recall keeps exactly what it had without it.
    const agendaBlock = /\n<agenda>\n[\s\S]*?\n<\/agenda>/.exec(block)?.[0];
    const turnTokens = agendaBlock ? budgets.turn_tokens + estimateTokens(agendaBlock) : budgets.turn_tokens;
    const { text: fitted, cut } = fitBlockInfo(block, turnTokens, budgets.max_chars);
    if (fitted !== block && injectionId && persist) {
      this.db.prepare('UPDATE injections SET rendered = ?, token_estimate = ? WHERE injection_id = ?').run(fitted, estimateTokens(fitted), injectionId);
      if (cut === 'max_chars') audit(this.db, 'compiler', 'injection_cut', injectionId, null, { budget_tokens: budgets.turn_tokens, chars: block.length });
    }
    const kept = dropNoteOnlySection(fitted);
    return { context: CONTENT_TAGS.test(kept) ? kept : '', injection_id: injectionId, ...(cut === 'max_chars' && { cut }) };
  }

  /** Score parts and gate for each logged item, from what recall observed before use counts changed. */
  #trace(injectionId: string, trigger: InjectedItemTrace['trigger'], seen: Map<string, { item: ItemRow; tick: number; channels: Set<string>; gate?: string }>, cfg: RetrieveConfig, privateGate = 'private:owner-topic'): void {
    const row = this.db.prepare('SELECT item_ids FROM injections WHERE injection_id = ?').get(injectionId) as { item_ids: string } | undefined;
    if (!row) return;
    const items = (JSON.parse(row.item_ids) as InjectedItemTrace[]).map((x): InjectedItemTrace => {
      if (x.agenda) return { ...x, trigger, gate: 'agenda' };
      const s = seen.get(x.item_id);
      if (!s) return { ...x, trigger, gate: x.via ? 'sibling' : 'standing' };
      const p = scoreParts(s.item, 0, s.tick, cfg);
      const rest = cfg.w_imp * p.importance + cfg.w_ev * p.evidence + cfg.w_use * p.use + cfg.w_rec * p.recency;
      const rawScore = isPersonItem(s.item) && cfg.person_gain > 0 ? x.score / cfg.person_gain : x.score;
      const relevance = cfg.w_rel > 0 ? Math.max(0, Math.min(1, (rawScore - rest) / cfg.w_rel)) : 0;
      const round = (n: number) => Math.round(n * 1000) / 1000;
      return {
        ...x, trigger,
        gate: x.visibility === 'private' ? privateGate : 'open:relevance',
        channels: [...s.channels],
        parts: { importance: round(p.importance), evidence: round(p.evidence), use: round(p.use), recency: round(p.recency), relevance: round(relevance) },
      };
    });
    this.db.prepare('UPDATE injections SET item_ids = ? WHERE injection_id = ?').run(JSON.stringify(items), injectionId);
  }

  #observer(seen: Map<string, { item: ItemRow; tick: number; channels: Set<string>; gate?: string }>, tick: () => number) {
    return (o: RecallObservation) => {
      let s = seen.get(o.item_id);
      if (!s) {
        const item = getItem(this.db, o.item_id);
        if (!item) return;
        s = { item, tick: tick(), channels: new Set() };
        seen.set(o.item_id, s);
      }
      if (o.stage === 'candidate') {
        // `semantic:cue` = matched through a cue vector; `cue` = the lexical topic test passed only via cue keys.
        s.channels.add(o.channel);
        if (o.channel === 'semantic' && o.via === 'cue') s.channels.add('semantic:cue');
      }
      else s.gate = o.decision;
    };
  }

  /**
   * turn.user with the local vector and/or Cross-Encoder reranker channels: query scoring runs before the synchronous
   * transaction and feeds fail-open `extraCandidates` into `turnUser`. Without either channel this is `turnUser`.
   */
  async turnUserAsync(input: TurnUserInput): Promise<TurnContextResult> {
    if (!this.vectors && !this.reranker) return this.turnUser(input);
    const s = this.#byHandle(String(input.session_id));
    if (!s) return this.turnUser(input); // throws UnknownSession as before
    // The current profile is a hint only: if the turn rolls over or re-freezes, recall's own exclusion wins.
    const baseExclude = JSON.parse(s.profile_items) as string[];
    const exclude = input.dedupe_session ? [...baseExclude, ...this.#sessionShownIds(s.session_id)] : baseExclude;
    const text = String(input.text ?? '');
    const now = input.now ?? nowTs();
    const vec = this.vectors ? await this.vectors.candidates(text, { now, exclude }) : undefined;
    const rr = this.reranker ? await this.reranker.rerank(text, { now, exclude, vectorCandidates: vec?.candidates }) : undefined;
    return this.turnUser(input, vec, rr);
  }

  /** HERMES-V2: the agent's earlier record for this host message id, if any (undefined: never seen). */
  #hostMessage(agent: string, hostId: string): { record_id: string | null } | undefined {
    return this.db.prepare('SELECT record_id FROM host_messages WHERE agent = ? AND host_message_id = ?').get(agent, hostId) as
      { record_id: string | null } | undefined;
  }

  /** Rollover check for a user turn; returns the (possibly new) session and the handoff source record. */
  #rollover(s: V2Session, text: string, now: number, input: TurnUserInput): { s: V2Session; handoff: string | null; rolled: boolean } {
    const config = this.retrieveConfig(s.agent);
    const reason = checkRollover(this.db, s.session_id, {
      now, config, requestedNew: detectNewSessionRequest(text),
      ...(Number.isFinite(input.context_tokens) && { contextTokens: Number(input.context_tokens) }),
      ...(Number.isFinite(input.context_window) && { contextWindow: Number(input.context_window) }),
    });
    if (!reason) return { s, handoff: null, rolled: false };
    // Only carry a handoff on idle/day rollovers when unresolved work or tool failures remain.
    let handoff: string | null = null;
    if (HANDOFF_REASONS.has(reason) || TIME_HANDOFF_REASONS.has(reason)) {
      const lastUser = this.db.prepare(`SELECT * FROM records
        WHERE session_id = ? AND source = 'user' AND content <> '' ORDER BY rowid DESC LIMIT 1`).get(s.session_id) as RecordRow | undefined;
      if (lastUser && (HANDOFF_REASONS.has(reason) || this.#hasOpenLoop(s.session_id, lastUser))) {
        handoff = lastUser.record_id;
      }
    }
    const next = rollover(this.db, s.session_id, reason, now);
    this.#insert(next, s.agent, s.host_session_id, now);
    return { s: this.db.prepare('SELECT * FROM v2_sessions WHERE session_id = ?').get(next) as unknown as V2Session, handoff, rolled: true };
  }

  #suppressCare(text: string): boolean {
    const clean = redact(text).text;
    const frame = hybridTopicFrame(clean);
    if (frame.suppressCare) return true;
    const mentioned = matchMentionedPeople(this.db, clean);
    return mentioned.length > 0 && !userIsSubject(clean);
  }

  /**
   * A repeated host message: the context of its first call, recomputed from the stored turn. AG-3: only for the
   * principal the turn was rendered for (a NULL principal, from before migration 17, never replays); the stored
   * `<agenda>` is only narrowed to what the retry's occasion and principal allow, never widened (round 6). The stored
   * injection is never written; the only write is the stricter private-delivery mark (set only).
   */
  #replay(recordId: string | null, now: number, agent: string, occasion: unknown): TurnContextResult {
    if (!recordId) return { context: '', injection_id: null };
    const turn = this.db.prepare('SELECT session_id, injection_id, remember_status, principal FROM v2_turns WHERE record_id = ?').get(recordId) as
      { session_id: string; injection_id: string | null; remember_status: string | null; principal: string | null } | undefined;
    const record = getRecord(this.db, recordId);
    if (!turn?.injection_id || !record) return { context: '', injection_id: null };
    if (!turn.principal || turn.principal !== this.#principal(agent).id) return { context: '', injection_id: null };
    const suppressCare = this.#suppressCare(record.content);
    return tx(this.db, () => this.#context(turn.session_id, record, turn.injection_id!, turn.remember_status, now, suppressCare,
      { agent, occasion: occasion === 'dm' ? 'dm' : 'shared' }));
  }

  turnUser(input: TurnUserInput, vec?: VectorOutcome, rr?: RerankOutcome): TurnContextResult {
    const now = input.now ?? nowTs();
    const text = String(input.text ?? '');
    const hostId = input.host_message_id ? String(input.host_message_id) : null;
    if (hostId) {
      const cur = this.#byHandle(String(input.session_id));
      const seen = cur && this.#hostMessage(cur.agent, hostId);
      if (seen) return this.#replay(seen.record_id, now, cur.agent, input.occasion);
    }
    if (input.capture_only) return this.#captureUser(input, text, now, hostId);
    let batch = false;
    const out = tx(this.db, () => {
      const rolled = this.#rollover(this.#current(String(input.session_id)), text, now, input);
      let s = rolled.s;
      batch = rolled.rolled;
      const config = this.retrieveConfig(s.agent);
      this.#touch(s.session_id, now);
      s = this.#frozen(s.session_id, now);
      const policy = this.#mainPolicy(s.agent);
      const principal = this.#principal(s.agent);
      const suppressCare = principal.id !== 'main' || this.#suppressCare(text);
      const handles = HandleMap.from(JSON.parse(s.handles) as string[]);
      const profileItemIds = JSON.parse(s.profile_items) as string[];
      const excludeItemIds = input.dedupe_session ? this.#sessionShownIds(s.session_id) : [];
      const previousUserRecordId = this.#lastUserRecord(s.session_id);
      const seen = new Map<string, { item: ItemRow; tick: number; channels: Set<string>; gate?: string }>();
      const tickNow = () => (this.db.prepare('SELECT tick FROM clock WHERE id = 1').get() as { tick: number }).tick;
      const extraCandidates = [...(vec?.candidates ?? []), ...(rr?.candidates ?? [])];
      const result = preTurn(this.db, {
        session_id: s.session_id, text, now, snapshot_id: s.snapshot_id, profileItemIds,
        ...(excludeItemIds.length && { excludeItemIds }),
        handles, config,
        skipRolloverCheck: true,
        ...(effectiveAgenda(this.cfg) && { agenda: { budgetTokens: this.budgets.agenda_tokens, ownBudgetTokens: this.budgets.agenda_own_tokens, schedulePath: this.schedulePath, occasion: input.occasion === 'dm' ? 'dm' : 'shared' } }),
        recallOptions: {
          hybrid: { ...(this.vectors ? this.vectors.hybrid : {}), ...(this.reranker ? this.reranker.hybrid : {}) },
          ...(extraCandidates.length && { extraCandidates }),
          observe: this.#observer(seen, tickNow),
          experience: { authorized: true, modelLocation: config.model_location ?? 'cloud', ...(previousUserRecordId && { previousUserRecordId }) },
          // §11.8: under topic and care, main reads private memory on topicality; restricted roles use their bound principal.
          principal,
          ...(principal.id === 'main' && policy !== 'legacy' && { ownerTaskRewrite: false }),
        },
      });
      this.db.prepare('UPDATE v2_sessions SET handles = ? WHERE session_id = ?').run(JSON.stringify(handles.export()), s.session_id);
      this.db.prepare('UPDATE records SET source_agent = ? WHERE record_id = ?').run(s.agent, result.record.record_id);
      // USE-1: what the turn was shown besides its recall block, for the use pass (ids only).
      const careIds = new Set(JSON.parse(s.care_items ?? '[]') as string[]);
      const frozenIds = { profile: profileItemIds.filter((id) => !careIds.has(id)), care: suppressCare ? [] : profileItemIds.filter((id) => careIds.has(id)) };
      this.db.prepare('INSERT INTO v2_turns (record_id, session_id, injection_id, frozen_ids, handoff_record, principal) VALUES (?, ?, ?, ?, ?, ?)')
        .run(result.record.record_id, s.session_id, result.injection_id, JSON.stringify(frozenIds), rolled.handoff, principal.id);
      if (hostId) this.db.prepare('INSERT INTO host_messages (agent, host_message_id, session_id, record_id) VALUES (?, ?, ?, ?)')
        .run(s.agent, hostId, s.session_id, result.record.record_id);
      this.#trace(result.injection_id, 'user_message', seen, resolveConfig(config), policy === 'legacy' ? 'private:owner-topic' : 'private:topic');
      if (vec) {
        // Turn-level vector state for the recall trace (no content: state, timing, counts).
        const accepted = [...seen.values()].filter((x) => x.channels.has('semantic')).length;
        const viaCue = vec.candidates.filter((c) => c.via === 'cue').length;
        audit(this.db, 'compiler', 'recall_vector', result.injection_id, undefined,
          { state: vec.state, ms: vec.ms, candidates: vec.candidates.length, accepted, missing: vec.missing, ...(viaCue && { via_cue: viaCue }) });
      }
      if (rr) {
        const accepted = [...seen.values()].filter((x) => x.channels.has('rerank')).length;
        audit(this.db, 'compiler', 'recall_rerank', result.injection_id, undefined, {
          state: rr.state, ms: rr.ms, coarse: rr.coarse, candidates: rr.candidates.length, accepted,
        });
      }
      return { s, record: result.record, injection_id: result.injection_id, suppressCare };
    });
    if (batch) this.events.batchRecommended?.();
    const remember = this.#autoRemember(out.s, out.record);
    return tx(this.db, () => this.#context(out.s.session_id, out.record, out.injection_id, remember, now, out.suppressCare));
  }

  /** Shadow mode: the user record only. No recall, no injection, no auto-remember; the use pass skips the turn. */
  #captureUser(input: TurnUserInput, text: string, now: number, hostId: string | null): TurnContextResult {
    let batch = false;
    tx(this.db, () => {
      const rolled = this.#rollover(this.#current(String(input.session_id)), text, now, input);
      batch = rolled.rolled;
      const s = rolled.s;
      this.#touch(s.session_id, now);
      const record = appendRecord(this.db, { session_id: s.session_id, role: 'user', source: 'user', content: text, ts: now });
      this.db.prepare('UPDATE records SET source_agent = ? WHERE record_id = ?').run(s.agent, record.record_id);
      this.db.prepare('INSERT INTO v2_turns (record_id, session_id, injection_id, principal) VALUES (?, ?, NULL, ?)').run(record.record_id, s.session_id, this.#principal(s.agent).id);
      if (hostId) this.db.prepare('INSERT INTO host_messages (agent, host_message_id, session_id, record_id) VALUES (?, ?, ?, ?)')
        .run(s.agent, hostId, s.session_id, record.record_id);
    });
    if (batch) this.events.batchRecommended?.();
    return { context: '', injection_id: null };
  }

  /** A record may travel in a handoff card: open, not sensitive, no secrecy request, no restricted item. */
  #canCarry(record: Pick<RecordRow, 'record_id' | 'sensitivity' | 'content'>): boolean {
    if (record.sensitivity === 'sensitive' || secrecyRequested([record.content])) return false;
    const source = getRecord(this.db, record.record_id);
    if (!source || experienceRecordPrivacy(this.db, source) !== 'open') return false;
    return !this.db.prepare(`SELECT 1 FROM item_evidence e JOIN items i USING (item_id)
      WHERE e.record_id = ? AND ${privacyFeeds('i')} AND (i.visibility <> 'open' OR i.scope <> 'global' OR i.suppressed = 1
        OR i.item_id IN (SELECT item_id FROM rewrite_queue)) LIMIT 1`).get(record.record_id);
  }

  #hasOpenLoop(sessionId: string, lastUser: RecordRow): boolean {
    if (this.#canCarry(lastUser)) {
      const text = experienceVisibleRecordText(this.db, lastUser);
      if (NEXT_ACTION.test(text) || OPEN_LOOP.test(text)) return true;
    }
    const replies = this.db.prepare(`SELECT record_id, content, sensitivity FROM records
      WHERE session_id = ? AND role = 'assistant' AND rowid > (SELECT rowid FROM records WHERE record_id = ?)
      ORDER BY rowid DESC LIMIT 4`).all(sessionId, lastUser.record_id) as Pick<RecordRow, 'record_id' | 'content' | 'sensitivity'>[];
    for (const row of replies) {
      if (!this.#canCarry(row)) continue;
      const text = experienceVisibleRecordText(this.db, row);
      if (NEXT_ACTION.test(text) || OPEN_LOOP.test(text)) return true;
    }
    const toolErrors = this.db.prepare(`SELECT record_id, content, sensitivity, meta FROM records
      WHERE session_id = ? AND role = 'tool' AND rowid > (SELECT rowid FROM records WHERE record_id = ?)
      ORDER BY rowid DESC LIMIT 4`).all(sessionId, lastUser.record_id) as Pick<RecordRow, 'record_id' | 'content' | 'sensitivity' | 'meta'>[];
    return toolErrors.some((row) => {
      if (!this.#canCarry(row)) return false;
      try { return (JSON.parse(row.meta ?? 'null') as { is_error?: unknown } | null)?.is_error === true; } catch { return false; }
    });
  }

  /** The rollover handoff card: last request, next action or open loop, recent tool outcomes, active instructions. */
  #renderHandoff(record: RecordRow): string {
    const rows = this.db.prepare(`SELECT r.record_id, r.content, r.sensitivity FROM records r
      WHERE r.session_id = ? AND r.role = 'assistant' AND r.rowid > (SELECT rowid FROM records WHERE record_id = ?)
      ORDER BY r.rowid DESC LIMIT 4`).all(record.session_id, record.record_id) as Pick<RecordRow, 'record_id' | 'content' | 'sensitivity'>[];
    const tools = (this.db.prepare(`SELECT r.record_id, r.source, r.content, r.sensitivity, r.meta FROM records r
      WHERE r.session_id = ? AND r.role = 'tool' AND r.rowid > (SELECT rowid FROM records WHERE record_id = ?)
      ORDER BY r.rowid DESC LIMIT 2`).all(record.session_id, record.record_id) as Pick<RecordRow, 'record_id' | 'source' | 'content' | 'sensitivity' | 'meta'>[]).reverse();
    const directives = this.db.prepare(`SELECT s.record_id, s.directive, r.content, r.sensitivity FROM staging s JOIN records r USING (record_id)
      WHERE s.session_id = ? AND s.compiled = 0 ORDER BY s.rowid DESC LIMIT 4`).all(record.session_id) as
      (Pick<RecordRow, 'record_id' | 'content' | 'sensitivity'> & { directive: string })[];
    const lines = [`Last user request [${record.record_id}]: ${excerpt(experienceVisibleRecordText(this.db, record), 220)}`];
    for (const row of rows) {
      if (!this.#canCarry(row)) continue;
      const visible = experienceVisibleRecordText(this.db, row);
      const next = NEXT_ACTION.exec(visible)?.[0];
      if (next) {
        lines.push(`Previously stated next action [${row.record_id}]: ${excerpt(next, 140)}`);
        break;
      }
      const openLoop = visible.split(/(?<=[。！？!?\n])/u).find((sentence) => OPEN_LOOP.test(sentence));
      if (openLoop) {
        lines.push(`Open loop [${row.record_id}]: ${excerpt(openLoop, 140)}`);
        break;
      }
    }
    for (const t of tools) {
      if (!this.#canCarry(t)) continue;
      lines.push(`Last tool outcome [${t.record_id}]: ${summarizeToolRecord({ ...t, content: experienceVisibleRecordText(this.db, t) }, 140)}`);
    }
    for (const d of directives.filter((row) =>
      !TEMPORARY.test(row.directive) && this.#canCarry(row) && experienceVisibleRecordText(this.db, row).includes(row.directive),
    ).slice(0, 3).reverse()) {
      lines.push(`Active instruction [${d.record_id}]: ${excerpt(d.directive, 100)}`);
    }
    return '<handoff>\n' + lines.join('\n') + '\n</handoff>\n';
  }

  /** Hermes `#context`: the injection, the rollover handoff card (HERMES-V2), corrections and the remember receipt. */
  /**
   * AG-3 round 6: a replay only narrows. The stored `<agenda>` lines are kept when the current occasion and principal
   * still allow them (the same scan, unbudgeted, on the record's own text and time); nothing the first delivery did not
   * show is ever added. Returns the narrowed block, or '' when no line is left.
   */
  #narrowAgenda(stored: string, sessionId: string, record: RecordRow, agent: string, occasion: 'dm' | 'shared'): string {
    if (!effectiveAgenda(this.cfg)) return '';
    const config = resolveConfig(this.retrieveConfig(agent));
    const principal = this.#principal(agent);
    const previous = (this.db.prepare(`SELECT t.record_id FROM v2_turns t JOIN records r USING (record_id)
      WHERE t.session_id = ? AND r.rowid < (SELECT rowid FROM records WHERE record_id = ?) ORDER BY r.rowid DESC LIMIT 1`)
      .get(sessionId, record.record_id) as { record_id: string } | undefined)?.record_id;
    const scan = scanAgenda(this.db, {
      query: record.content, now: record.ts, tick: record.tick, config, principal,
      experience: { authorized: true, modelLocation: config.model_location ?? 'cloud', sessionId, ...(previous && { previousUserRecordId: previous }) },
      hybrid: true,
      ...(principal.id === 'main' && this.#mainPolicy(agent) !== 'legacy' && { ownerTaskRewrite: false }),
      schedulePath: this.schedulePath, occasion,
    });
    const allowed = new Map(scan.lines.map((l) => [`- ${oneLine(l.text)}`, l]));
    const kept = stored.split('\n').filter((line) => line.startsWith('- ') && allowed.has(line));
    if (!kept.length) return '';
    const priv = kept.some((line) => allowed.get(line)!.private);
    return ['<agenda>', AGENDA_GUIDE + (priv ? AGENDA_PRIVATE_NOTE : ''), ...kept, '</agenda>'].join('\n');
  }

  #context(sessionId: string, record: RecordRow, injectionId: string, remember: string | null, now: number, suppressCare = false,
    replay?: { agent: string; occasion: 'dm' | 'shared' }): TurnContextResult {
    const s = this.#frozen(sessionId);
    const injection = this.db.prepare('SELECT rendered FROM injections WHERE injection_id = ?').get(injectionId) as { rendered: string } | undefined;
    const corrections = experienceCorrectionDirectives(this.db, this.#access(s, record.record_id));
    const notes = corrections.length ? '<corrections>\n' + corrections.map((d) => (
      `- ${excerpt(d.text, 300)}${d.condition ? ` | if: ${excerpt(d.condition, 160)}` : ''}`
    )).join('\n') + '\n</corrections>\n' : '';
    const receipt = remember === 'remembered' ? '<memory-action>Explicit remember was saved.</memory-action>\n' :
      remember ? '<memory-action>Explicit remember is unconfirmed. Use memory_remember if the request is unambiguous.</memory-action>\n' : '';
    const handoffId = (this.db.prepare('SELECT handoff_record FROM v2_turns WHERE record_id = ?').get(record.record_id) as { handoff_record: string | null } | undefined)?.handoff_record;
    const handoff = handoffId ? getRecord(this.db, handoffId) : undefined;
    const carry = handoff && this.#canCarry(handoff) ? this.#renderHandoff(handoff) : '';
    const stored = injection?.rendered ?? '';
    // A replay only narrows the stored `<agenda>` to what the retry's occasion and principal still allow (round 6).
    const rendered = replay && stored.includes('\n<agenda>\n')
      ? stored.replace(/\n<agenda>\n[\s\S]*?\n<\/agenda>/, (m) => { const kept = this.#narrowAgenda(m, sessionId, record, replay.agent, replay.occasion); return kept ? `\n${kept}` : ''; })
      : stored;
    // Under `care` the usage note heads the turn's private section (the lab R2 placement).
    const raw = this.#principal(s.agent).id === 'main' && this.#mainPolicy(s.agent) === 'care' ? noteTurnBlock(rendered) : rendered;
    const block = raw ? raw.replace('</memory>', `${carry}${notes}${receipt}</memory>`) : '';
    // A replay never writes back to the stored injection (round 6).
    const res = this.#finish(s.agent, block, now, injection ? injectionId : null, !replay);
    // AG-3 rounds 5–6: the mark follows what is delivered. A private agenda row or a schedule line that survives the
    // final budget and max_chars makes the turn's echo private (set only; fresh turns and replays alike).
    if (AGENDA_PROTECTED.test(/<agenda>\n[\s\S]*?\n<\/agenda>/.exec(res.context)?.[0] ?? '')) {
      this.db.prepare("UPDATE records SET meta = json_set(coalesce(meta, '{}'), '$.experience_private_injected', 1) WHERE record_id = ?").run(record.record_id);
    }
    return suppressCare ? { ...res, suppress_care: true } : res;
  }

  turnTool(input: TurnToolInput): TurnContextResult {
    const now = input.now ?? nowTs();
    return tx(this.db, () => {
      const cur = this.#byHandle(String(input.session_id));
      if (!cur) return { context: '', injection_id: null };
      const s = this.#frozen(cur.session_id);
      const recordId = this.#lastUserRecord(s.session_id);
      if (!recordId) return { context: '', injection_id: null };
      const config = this.retrieveConfig(s.agent);
      const cfg = resolveConfig(config);
      const profileItemIds = JSON.parse(s.profile_items) as string[];
      const shown = new Set((this.db.prepare(`SELECT json_extract(j.value, '$.item_id') AS id
        FROM injections i, json_each(i.item_ids) j WHERE i.session_id = ?`).all(s.session_id) as { id: string }[]).map((r) => r.id));
      const seen = new Map<string, { item: ItemRow; tick: number; channels: Set<string>; gate?: string }>();
      const tick = (this.db.prepare('SELECT tick FROM clock WHERE id = 1').get() as { tick: number }).tick;
      const principal = this.#principal(s.agent);
      const recalled = recall(this.db, {
        query: toolQuery(String(input.tool_name ?? ''), input.tool_input), trigger: 'other', now, config,
        exclude: profileItemIds, hybrid: {}, principal, observe: this.#observer(seen, () => tick),
        experience: { authorized: true, modelLocation: cfg.model_location, sessionId: s.session_id, previousUserRecordId: recordId },
      });
      const keep = (e: RecallEntry) => TOOL_KINDS.has(e.item.kind) && canRead(principal, e.item, { surface: 'tool' }) && !shown.has(e.item.item_id);
      recalled.entries = recalled.entries.filter(keep).map((e) => ({ ...e, children: e.children.filter(keep) }));
      if (!recalled.entries.length) return { context: '', injection_id: null };
      const handles = HandleMap.from(JSON.parse(s.handles) as string[]);
      const block = renderMemoryBlock({ now, config: cfg, handles, recalled, includeReason: true });
      const scores = new Map(allEntries(recalled).map((e) => [e.item.item_id, e.score]));
      const injectionId = logInjection(this.db, {
        session_id: s.session_id, record_id: recordId, rendered: block.text,
        items: block.itemIds.map((item_id) => ({ item_id, score: scores.get(item_id) ?? 0 })), token_estimate: block.tokens,
      });
      this.db.prepare('UPDATE v2_sessions SET handles = ? WHERE session_id = ?').run(JSON.stringify(handles.export()), s.session_id);
      this.#trace(injectionId, 'tool', seen, cfg);
      return this.#finish(s.agent, block.text, now, injectionId);
    });
  }

  turnAssistant(input: TurnAssistantInput): Record<string, never> {
    const now = input.now ?? nowTs();
    const hostIds = (input.host_message_ids ?? []).map(String).filter(Boolean);
    const wrote = tx(this.db, () => {
      const s = this.#byHandle(String(input.session_id));
      if (!s) return false;
      // HERMES-V2: a host that resends a reply (gateway retry, replayed history) writes it once.
      if (hostIds.some((id) => this.#hostMessage(s.agent, id))) return false;
      const rows = postTurn(this.db, { session_id: s.session_id, assistantText: String(input.text ?? ''), ...(input.tool_events && { toolEvents: input.tool_events }), now });
      for (const r of rows) this.db.prepare('UPDATE records SET source_agent = ? WHERE record_id = ?').run(s.agent, r.record_id);
      const reply = [...rows].reverse().find((r) => r.role === 'assistant') ?? rows.at(-1);
      for (const id of hostIds) this.db.prepare('INSERT OR IGNORE INTO host_messages (agent, host_message_id, session_id, record_id) VALUES (?, ?, ?, ?)')
        .run(s.agent, id, s.session_id, reply?.record_id ?? null);
      this.#touch(s.session_id, now);
      return true;
    });
    if (wrote) this.events.assistantTurn?.();
    return {};
  }

  // ---- in-turn memory tools (HERMES-V2; host-neutral, ported from the Hermes worker) ----

  /**
   * One in-turn tool call on behalf of the session's latest user turn. Shadow mode and unknown sessions are denied.
   * memory_view hides `<memory-private>` unless the model is local and the current turn is asked for.
   */
  control(input: TurnControlInput): unknown {
    const name = String(input.name ?? '');
    if (!CONTROL_NAMES.has(name)) return { status: 'denied' };
    const args = (input.args ?? {}) as Record<string, unknown>;
    const prepared = tx(this.db, () => {
      const cur = this.#byHandle(String(input.session_id));
      if (!cur || getFlag(this.db, `host_mode:${cur.agent}`) === 'shadow') return null;
      const s = this.#frozen(cur.session_id);
      const turns = this.db.prepare(`SELECT t.record_id, t.injection_id, t.remember_status, i.rendered FROM v2_turns t
        JOIN records r USING (record_id) LEFT JOIN injections i ON i.injection_id = t.injection_id
        WHERE t.session_id = ? ORDER BY r.rowid DESC LIMIT 2`).all(s.session_id) as
        { record_id: string; injection_id: string | null; remember_status: string | null; rendered: string | null }[];
      if (!turns.length || !turns[0]!.injection_id) return null;
      const access: ExperienceAccess = { ...this.#access(s, turns[0]!.record_id), injectionIds: turns.flatMap((t) => t.injection_id ? [t.injection_id] : []) };
      return { s, turns, access };
    });
    if (!prepared) return { status: 'denied' };
    const { s, turns, access } = prepared;
    const location = access.config?.model_location ?? 'cloud';
    const out = ((): unknown => {
      switch (name) {
        case 'memory_view': {
          const previous = args.turn === 'previous';
          const hit = previous ? turns[1] : turns[0];
          if (!hit?.rendered) return { status: 'empty' };
          // AG-3 round 4: `<agenda>` is per time question and was gated by that turn's occasion: never shown again here.
          const shown = hit.rendered.replace(/<agenda>[\s\S]*?<\/agenda>\n?/g, '');
          const memory = previous || location !== 'local' ? shown.replace(/<memory-private>[\s\S]*?<\/memory-private>\n?/g, '') : shown;
          return { status: 'found', memory };
        }
        case 'memory_correct': return correctExperience(this.db, access, args as unknown as Parameters<typeof correctExperience>[2]);
        case 'memory_remember':
          if (turns[0]!.remember_status === 'remembered') return { status: 'remembered', scope: 'exact_current_user_words' };
          return rememberExperience(this.db, access, args as unknown as Parameters<typeof rememberExperience>[2]);
        case 'archive_lookup': return lookupExperience(this.db, access, args as unknown as Parameters<typeof lookupExperience>[2]);
        case 'memory_forget': return forgetExperience(this.db, access, args as unknown as Parameters<typeof forgetExperience>[2]);
        case 'schedule': return this.#schedule(s, access, args as unknown as ScheduleRequest, input.calendar ?? undefined, input.occasion === 'dm' ? 'dm' : 'shared');
        default: return { status: 'denied' };
      }
    })();
    audit(this.db, 'assistant', 'host_control', s.session_id, undefined, { name, status: (out as { status?: string } | null)?.status ?? null });
    return out;
  }

  #schedule(s: V2Session, access: ExperienceAccess, request: ScheduleRequest, calendar: { events: ScheduleCalendarEvent[]; complete: boolean } | undefined, occasion: 'dm' | 'shared') {
    if (!this.schedulePath) return { status: 'unavailable' };
    // AG-3 round 4: the same gate as the agenda block. Roles never read or write the schedule. Reads (list, history)
    // return entries only in `dm`: schedule.md has no level column yet, so no entry counts as c1 (revisit with docs/14).
    if (this.#principal(s.agent).kind === 'role') return { status: 'denied' };
    const read = request?.action === 'list' || request?.action === 'history';
    if (read && occasion !== 'dm') return { status: 'restricted', entries: [] };
    const record = getRecord(this.db, access.record_id);
    if (!record || record.session_id !== s.session_id) return { status: 'unauthorized' };
    const result = runSchedule(this.schedulePath, {
      authorized: true, recordId: record.record_id, text: experienceVisibleRecordText(this.db, record),
      timestamp: record.ts, timezone: resolveConfig(this.retrieveConfig(s.agent)).timezone,
    }, request);
    if ((result.status === 'updated' || result.status === 'unchanged') &&
        (request.action === 'set_recurring' || request.action === 'set_override' || request.action === 'add_event')) {
      tx(this.db, () => markExperienceControl(this.db, record, 'scheduled', request.evidence));
    }
    return reconcileScheduleCalendar(result, calendar, record.record_id);
  }

  /** What the host must hide from its own transcript: forgotten spans and erased host messages, across rollovers. */
  historyMasks(sessionId: string): { spans: string[]; erased: string[] } {
    const cur = this.#byHandle(String(sessionId));
    if (!cur) return { spans: [], erased: [] };
    const spans = this.db.prepare(`SELECT r.content, f.start, f.end FROM experience_forgotten_spans f JOIN records r USING (record_id)
      JOIN v2_sessions v ON v.session_id = r.session_id WHERE v.agent = ? AND v.host_session_id = ?`)
      .all(cur.agent, cur.host_session_id) as { content: string; start: number; end: number }[];
    const erased = this.db.prepare(`SELECT m.host_message_id FROM host_messages m JOIN v2_sessions v ON v.session_id = m.session_id
      WHERE m.record_id IS NULL AND v.agent = ? AND v.host_session_id = ?`).all(cur.agent, cur.host_session_id) as { host_message_id: string }[];
    return {
      spans: [...new Set(spans.map((row) => row.content.slice(row.start, row.end).trim()).filter(Boolean))],
      erased: erased.map((row) => row.host_message_id),
    };
  }

  // ---- MCP side (docs/09 §9.3 tools) ----

  /** host pid → host session, registered by every hook call so a per-session MCP server can find its session. */
  bind(agent: string, hostPid: number, hostSessionId: string, now = nowTs()): void {
    if (!Number.isSafeInteger(hostPid) || hostPid <= 1) return;
    this.db.prepare(`INSERT INTO v2_bindings (agent, host_pid, host_session_id, updated_ts) VALUES (?, ?, ?, ?)
      ON CONFLICT(agent, host_pid) DO UPDATE SET host_session_id = excluded.host_session_id, updated_ts = excluded.updated_ts`)
      .run(agent, hostPid, hostSessionId, now);
  }

  /** The MCP caller's session: by its host pid, else the most recently active open session of the agent. */
  resolve(agent: string, hostPid: number | undefined): { session: V2Session; binding: 'pid' | 'fallback' } | null {
    const bound = hostPid ? this.db.prepare('SELECT host_session_id FROM v2_bindings WHERE agent = ? AND host_pid = ?').get(agent, hostPid) as { host_session_id: string } | undefined : undefined;
    const viaPid = bound && this.#byHandle(sessionHandle(agent, bound.host_session_id));
    if (viaPid) return { session: this.#frozen(viaPid.session_id), binding: 'pid' };
    const recent = this.db.prepare(`SELECT v.* FROM v2_sessions v JOIN sessions s USING (session_id)
      WHERE v.agent = ? AND s.end_ts IS NULL ORDER BY v.last_active_ts DESC, v.rowid DESC LIMIT 1`).get(agent) as V2Session | undefined;
    return recent ? { session: this.#frozen(recent.session_id), binding: 'fallback' } : null;
  }

  #mcpAudit(action: string, s: V2Session | null, binding: string, extra: Record<string, unknown> = {}): void {
    audit(this.db, 'assistant', action, s?.session_id ?? 'mcp', undefined, { binding, ...extra });
  }

  search(agent: string, hostPid: number | undefined, query: string, now = nowTs()) {
    return tx(this.db, () => {
      const r = this.resolve(agent, hostPid);
      if (!r) return { status: 'no_session' as const, binding: 'none' as const, results: [] };
      const { session: s, binding } = r;
      const config = this.retrieveConfig(s.agent);
      const principal = this.#principal(s.agent);
      const handles = HandleMap.from(JSON.parse(s.handles) as string[]);
      const q = [...String(query ?? '').trim()].slice(0, 300).join('');
      const recalled = q ? recall(this.db, { query: q, trigger: 'other', now, config, hybrid: {}, principal }) : { entries: [] as RecallEntry[] };
      // Private and sealed items never answer an agent's own query in P1 (`standard` injects them only on the user's
      // topic): main's policy allows only open items on the mcp surface.
      const hits = allEntries(recalled).filter((e) => canRead(principal, e.item, { surface: 'mcp' }));
      const ids = hits.map((e) => e.item.item_id);
      countAssistantUse(this.db, ids, 'search');
      const results = hits.map((e) => ({ handle: handles.assign(e.item.item_id), kind: e.item.kind, text: oneLine(e.item.gist), ...(e.item.condition && { condition: oneLine(e.item.condition) }) }));
      this.db.prepare('UPDATE v2_sessions SET handles = ? WHERE session_id = ?').run(JSON.stringify(handles.export()), s.session_id);
      this.#mcpAudit('mcp_search', s, binding, { item_ids: ids });
      return { status: 'ok' as const, binding, results };
    });
  }

  remember(agent: string, hostPid: number | undefined, text: string) {
    return tx(this.db, () => {
      const r = this.resolve(agent, hostPid);
      if (!r) return { status: 'no_session', binding: 'none' };
      const { session: s, binding } = r;
      const recordId = this.#lastUserRecord(s.session_id);
      const record = recordId && getRecord(this.db, recordId);
      const command = record && detectExperienceRemember(experienceVisibleRecordText(this.db, record));
      const result = record && command
        ? rememberExperience(this.db, this.#access(s, record.record_id), { evidence: command.evidence, memory: String(text ?? '').trim() })
        : { status: 'clarify' as const };
      this.#mcpAudit('mcp_remember', s, binding, { status: result.status, ...('item_id' in result && { item_id: result.item_id }) });
      return { status: result.status, binding, ...('item_id' in result && { item_id: result.item_id }) };
    });
  }

  /**
   * Two steps, like the CLI: a preview returns a confirmation id; the deletion runs only when it is called again
   * with that id after a newer user turn that confirms, and the impact is unchanged.
   */
  forget(agent: string, hostPid: number | undefined, itemRef: string, confirmationId?: string) {
    return tx(this.db, () => {
      const r = this.resolve(agent, hostPid);
      if (!r) return { status: 'no_session', binding: 'none' };
      const { session: s, binding } = r;
      const recordId = this.#lastUserRecord(s.session_id);
      const record = recordId ? getRecord(this.db, recordId) : undefined;
      if (!record) return { status: 'denied', binding };
      const handles = HandleMap.from(JSON.parse(s.handles) as string[]);
      const ref = String(itemRef ?? '').trim();
      const itemId = handles.resolve(ref) ?? ref;
      const item = getItem(this.db, itemId);
      const principal = this.#principal(s.agent);
      if (!item || !evaluate(principal, 'memory:Forget', item, { surface: 'forget-preview' }).allow) {
        this.#mcpAudit('mcp_forget', s, binding, { status: 'not_found' });
        return { status: 'not_found', binding };
      }
      // C5: in keepsake mode a forget without "delete" words goes to the user's notebook at once (reversible); only the
      // user's own latest message can ask for it. Delete words, or simple mode, take the preview-and-confirm path below.
      if (!confirmationId && resolvePreset(this.cfg).values.forget_mode === 'keepsake' && !DELETE_ASKED.test(record.content)) {
        if (!forgetRequested(record.content, record.content)) {
          this.#mcpAudit('mcp_forget', s, binding, { status: 'clarify', item_id: itemId });
          return { status: 'clarify', binding, next: 'Forget only when the user asks for it in their latest message.' };
        }
        if (!namedIn(record.content, item)) {
          this.#mcpAudit('mcp_forget', s, binding, { status: 'clarify', item_id: itemId });
          return { status: 'clarify', binding, next: 'The user\'s message does not name this memory. Ask which memory they mean.' };
        }
        forgetToNotebook(this.db, itemId);
        this.#mcpAudit('mcp_forget', s, binding, { status: 'notebook', item_id: itemId });
        return {
          status: 'forgotten', binding, kept_in_notebook: true,
          forgot: canRead(principal, item, { surface: 'forget-preview' }) ? oneLine(item.gist) : '[private memory]',
          next: 'Tell the user it is forgotten: kept in their notebook, which only they can open (valise notebook). To remove it for good they can say "delete" it.',
        };
      }
      const target = { type: 'item' as const, itemId };
      const preview = previewForget(this.db, target);
      const fingerprint = createHash('sha256').update(JSON.stringify({ item: [itemId, item.version], result: preview.result,
        deleted: preview.deleted.map((d) => d.item_id).sort(), queued: [...preview.queuedForRewrite, ...preview.queuedForUser].map((d) => d.item_id).sort() })).digest('hex');
      if (!confirmationId) {
        const id = newId('forget');
        this.db.prepare('DELETE FROM experience_forget_confirmations WHERE session_id = ?').run(s.session_id);
        this.db.prepare(`INSERT INTO experience_forget_confirmations (confirmation_id, session_id, item_ids, impact_hash, request_tick)
          VALUES (?, ?, ?, ?, ?)`).run(id, s.session_id, JSON.stringify([itemId]), fingerprint, record.tick);
        this.#mcpAudit('mcp_forget', s, binding, { status: 'confirm_required', item_id: itemId });
        const show = (b: { item_id: string; gist: string }) => {
          const it = getItem(this.db, b.item_id);
          return { handle: handles.assign(b.item_id), text: it && canRead(principal, it, { surface: 'forget-preview' }) ? oneLine(b.gist) : '[private memory]' };
        };
        // AG-1c: agenda rows never reach the model, not even here: a count only, with no gist and no handle.
        const agendaRow = (id: string) => getItem(this.db, id)?.tier === 'agenda';
        const memoryDeletes = preview.deleted.filter((d) => !agendaRow(d.item_id));
        const agendaDeletes = preview.deleted.length - memoryDeletes.length;
        const queued = [...preview.queuedForRewrite, ...preview.queuedForUser];
        const preview_ = {
          deletes: memoryDeletes.map(show), queued_for_rewrite: queued.filter((d) => !agendaRow(d.item_id)).length, records: preview.result.records,
          ...(agendaDeletes && { timeline_entries: agendaDeletes }),
        };
        this.db.prepare('UPDATE v2_sessions SET handles = ? WHERE session_id = ?').run(JSON.stringify(handles.export()), s.session_id);
        return {
          status: 'confirm_required', binding, confirmation_id: id,
          preview: preview_,
          next: 'Show the user what will be deleted. Deletion runs only after the user replies "确认删除" or "I confirm deletion"; then call memory_forget again with confirmation_id.',
        };
      }
      const row = this.db.prepare(`SELECT item_ids, impact_hash, request_tick FROM experience_forget_confirmations
        WHERE confirmation_id = ? AND session_id = ?`).get(confirmationId, s.session_id) as { item_ids: string; impact_hash: string; request_tick: number } | undefined;
      const confirmed = !!row && record.tick > row.request_tick && physicalForgetConfirmed(record.content, record.content) &&
        JSON.parse(row.item_ids)[0] === itemId && row.impact_hash === fingerprint;
      if (!confirmed) {
        this.#mcpAudit('mcp_forget', s, binding, { status: 'clarify', item_id: itemId });
        return { status: 'clarify', binding, next: 'The user has not confirmed in a newer message, or the memory changed. Preview again.' };
      }
      this.db.prepare('DELETE FROM experience_forget_confirmations WHERE confirmation_id = ?').run(confirmationId);
      const result = executeForget(this.db, target);
      this.#mcpAudit('mcp_forget', s, binding, { status: 'forgotten', item_id: itemId });
      return { status: 'forgotten', binding, items_deleted: result.itemsDeleted };
    });
  }

  #mcpControl(
    agent: string,
    hostPid: number | undefined,
    tool: 'memory_correct' | 'memory_view' | 'archive_lookup',
    auditAction: string,
    args: Record<string, unknown>,
  ): Record<string, unknown> {
    const r = this.resolve(agent, hostPid);
    if (!r) return { status: 'no_session', binding: 'none' };
    const out = this.control({ session_id: r.session.handle, name: tool, args });
    if (Array.isArray(out)) {
      this.#mcpAudit(auditAction, r.session, r.binding, { count: out.length });
      return { status: 'ok', binding: r.binding, results: out };
    }
    const obj = (out && typeof out === 'object' ? out : { status: 'denied' }) as Record<string, unknown>;
    this.#mcpAudit(auditAction, r.session, r.binding, { ...(obj.status !== undefined && { status: obj.status }) });
    return { ...obj, binding: r.binding };
  }

  correct(agent: string, hostPid: number | undefined, args: Record<string, unknown>) {
    return this.#mcpControl(agent, hostPid, 'memory_correct', 'mcp_correct', args);
  }

  view(agent: string, hostPid: number | undefined, args: Record<string, unknown>) {
    return this.#mcpControl(agent, hostPid, 'memory_view', 'mcp_view', args);
  }

  lookup(agent: string, hostPid: number | undefined, args: Record<string, unknown>) {
    return this.#mcpControl(agent, hostPid, 'archive_lookup', 'mcp_lookup', args);
  }

  /** Read-only summary for `valise status`. */
  summary() {
    const open = (this.db.prepare(`SELECT count(*) n FROM v2_sessions v JOIN sessions s USING (session_id) WHERE s.end_ts IS NULL`).get() as { n: number }).n;
    return {
      open_sessions: open, privacy: privacyState(this.db), compile_state: getFlag(this.db, 'service_compile_state') ?? null,
      ...(this.vectors && { embedding: this.vectors.status() }),
      ...(this.reranker && { rerank: this.reranker.status() }),
      hosts: this.#hosts(),
    };
  }

  /** HERMES-V2: per agent, the bound entry list and the host mode (flags `host_entries:<agent>`, `host_mode:<agent>`). */
  #hosts(): Record<string, { entries: string[] | null; mode: string | null }> {
    const rows = this.db.prepare(`SELECT name AS key, value FROM flags WHERE name LIKE 'host_entries:%' OR name LIKE 'host_mode:%'`).all() as { key: string; value: string }[];
    const out: Record<string, { entries: string[] | null; mode: string | null }> = {};
    for (const { key, value } of rows) {
      const [kind, agent] = [key.slice(0, key.indexOf(':')), key.slice(key.indexOf(':') + 1)];
      const h = out[agent] ??= { entries: null, mode: null };
      if (kind === 'host_entries') h.entries = JSON.parse(value) as string[]; else h.mode = value;
    }
    return out;
  }
}

/**
 * C5: the user's message names the memory: one of its aliases, or at least two content keys of its gist once the
 * forget instruction itself is taken out (one shared "喜欢" or "my" is not a name).
 */
const FORGET_WORDS = /请|帮我|忘(?:掉|记)|删(?:掉|除)|彻底|记忆|这件事|这条|关于|\b(?:please|forget|delete|remove|erase|about|memory|the)\b/giu;
function namedIn(text: string, item: ItemRow): boolean {
  const t = text.toLowerCase().replace(FORGET_WORDS, ' ');
  if (aliasesOf(item).some((a) => [...a].length >= 2 && t.includes(a.toLowerCase()))) return true;
  const gist = contentKeys(item.gist);
  return [...contentKeys(t)].filter((k) => isContentKey(k) && gist.has(k)).length >= 2;
}

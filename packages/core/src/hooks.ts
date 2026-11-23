// Host-agnostic turn hooks (03 §3.4): session_start, pre_turn, post_turn.
// Adapters (packages/pi, packages/hermes) call these; they never write SQL themselves.
// Retrieval and rendering are M1-2's (retrieve/); host text, directives and rollover are capture/ (M1-3).
// Profile snapshots and handoff cards come from compile (M2).

import { type Db, tx, nowTs } from './store/db.ts';
import { addStaging, appendRecord, closeSession, getRecord, openSession, sessionDirectives, type EndReason, type RecordRow } from './store/records.ts';
import { detectExperienceRemember } from './capture/experience.ts';
import { secrecyRequested } from './compile/faithful.ts';
import { classifyIncoming, type HostRule } from './capture/host.ts';
import { detectDirective, detectNewSessionRequest } from './capture/directives.ts';
import { checkRollover, rollover, type RolloverConfig } from './capture/rollover.ts';
import { logInjection } from './store/injections.ts';
import { experienceForbiddenIds, experienceVisibleRecordText } from './store/experience.ts';
import { forgetGeneration } from './store/forget.ts';
import { frozenProfile, type FrozenProfile } from './compile/profile.ts';
import { HandleMap, renderEntryLines, renderMemoryBlock } from './retrieve/render.ts';
import { resolveConfig, type RetrieveConfig } from './retrieve/config.ts';
import { recall, type RecallOptions } from './retrieve/recall.ts';
import { countUserTopicUse } from './retrieve/use.ts';
import { estimateTokens } from './retrieve/tokens.ts';
import { allEntries, type RecallEntry, type RecallResult } from './retrieve/types.ts';
import type { ItemRow } from './store/items.ts';
import { canRead } from './iam/policy.ts';
import { MAIN } from './iam/builtin.ts';
import type { ModelClient } from './compile/model.ts';
import { compile, compiledThrough, recordCompileError, uncompiledUserTurns, type CompileOptions, type CompileResult } from './compile/compile.ts';

export interface SessionProfile extends FrozenProfile {
  /** Store generation at which this profile was selected. */
  profileForgetGeneration: number;
}

export interface SessionStartResult extends SessionProfile {
  session_id: string;
  /** Handoff card from the previous logical session; always null until M2. */
  handoff: string | null;
  /** Short handles (#a3) for this logical session. */
  handles: HandleMap;
}

/**
 * A new host session ends every logical session still open (end_reason host_new, 05 §5.11): one host
 * conversation at a time, and yesterday's session must not stay open forever (M-final F1).
 */
function closeOpenSessions(db: Db, now: number): string[] {
  const open = db.prepare('SELECT session_id, start_ts FROM sessions WHERE end_ts IS NULL').all() as { session_id: string; start_ts: number }[];
  for (const s of open) closeSession(db, s.session_id, 'host_new', undefined, true, Math.max(now, s.start_ts));
  return open.map((s) => s.session_id);
}

function openFresh(db: Db, hostSessionId: string | undefined, now: number): SessionStartResult {
  const session_id = openSession(db, hostSessionId, now);
  // A stale or missing snapshot gives a deterministic render of the current items (M-fix-12).
  return {
    session_id,
    ...frozenProfile(db),
    profileForgetGeneration: forgetGeneration(db),
    handoff: null,
    handles: new HandleMap(),
  };
}

/**
 * Synchronous start for hosts without a compiler: closes open sessions, opens one, reads the snapshot. It
 * never compiles, so the new session's profile does not hold what was said in the closed one. Prefer
 * `startSession` with a compiler; `turn()` with a compiler catches up on the next message.
 */
export function sessionStart(db: Db, opts: { hostSessionId?: string; now?: number } = {}): SessionStartResult {
  const now = opts.now ?? nowTs();
  return tx(db, () => {
    closeOpenSessions(db, now);
    return openFresh(db, opts.hostSessionId, now);
  });
}

/**
 * Start with compile: close the open logical sessions, compile them, then open the new one and read the
 * snapshot, so the new session's frozen profile already holds what was said before. A compile failure is
 * audited and the session still starts (with the older profile).
 */
export async function startSession(
  db: Db,
  input: { hostSessionId?: string; now?: number } = {},
  opts: { compiler?: ModelClient; compileOptions?: CompileOptions } = {},
): Promise<SessionStartResult> {
  const now = input.now ?? nowTs();
  const closed = tx(db, () => closeOpenSessions(db, now));
  // Also a session closed earlier without a compile (a host shutdown whose compile failed, M-pi-1).
  if (opts.compiler && (closed.length || closedUncompiled(db))) {
    await inflight.get(db);
    await safeCompile(db, opts.compiler, { now, ...opts.compileOptions });
  }
  return tx(db, () => openFresh(db, input.hostSessionId, now));
}

/** Body of the frozen system-prompt section. Hosts that wrap sections themselves use the body only. */
export function renderProfile(profile: string): string {
  return `<memory-profile>\n${profile.trim()}\n</memory-profile>`;
}

export interface PreTurnInput {
  session_id: string;
  text: string;
  /** Unix seconds; defaults to now. Also the record's ts, so a fake clock drives rollover. */
  now?: number;
  /** Retrieval parameters (timezone, budget, weights); defaults from parameters.md. */
  config?: Partial<RetrieveConfig>;
  /** Host opt-in retrieval policy and prebuilt semantic candidates. */
  recallOptions?: RecallOptions;
  /** Snapshot the session's profile came from, for the injection log. */
  snapshot_id?: string | null;
  /** Items already in the frozen profile; excluded from recall. */
  profileItemIds?: string[];
  /** Handles of the current logical session; replaced by a fresh map on rollover. */
  handles?: HandleMap;
  /** Adapter rules that mark host text or unwrap it (05 §5.1). */
  hostRules?: readonly HostRule[];
  /** Rollover parameters (parameters.md defaults). */
  rollover?: Partial<RolloverConfig>;
  /** The host's own "new conversation" signal (e.g. /new). */
  explicitNew?: boolean;
  /** Current context size and window from the host, for the size triggers. */
  contextTokens?: number;
  contextWindow?: number;
  /** Set by `turn()`, which has already checked (and done) the rollover before compiling. */
  skipRolloverCheck?: boolean;
}

export interface PreTurnResult {
  /** The logical session this turn belongs to; differs from the input after a rollover. */
  session_id: string;
  handles: HandleMap;
  rolledOver: { from: string; reason: EndReason } | null;
  source: 'user' | 'host';
  record: RecordRow;
  directive: { staging_id: string; text: string; rule: string } | null;
  rendered: string;
  injection_id: string;
}

/**
 * One incoming message (05 §5.1, §5.11): classify host text, roll the logical session over if a trigger
 * fires, record the message (the tick moves only for the user), stage a directive, recall, render the block
 * with this session's directives, and log the injection.
 */
export function preTurn(db: Db, input: PreTurnInput): PreTurnResult {
  return tx(db, () => {
    const now = input.now ?? nowTs();
    const config = resolveConfig(input.config);
    const incoming = classifyIncoming(input.text, input.hostRules);
    const isUser = incoming.source === 'user';

    // Rollover is decided by the user's activity only, and before the message is recorded.
    let sessionId = input.session_id;
    let handles = input.handles ?? new HandleMap();
    let rolledOver: PreTurnResult['rolledOver'] = null;
    if (isUser && !input.skipRolloverCheck) {
      const reason = checkRollover(db, sessionId, {
        now,
        config,
        ...(input.rollover && { rollover: input.rollover }),
        ...(input.explicitNew !== undefined && { explicitNew: input.explicitNew }),
        requestedNew: detectNewSessionRequest(incoming.content),
        ...(input.contextTokens !== undefined && { contextTokens: input.contextTokens }),
        ...(input.contextWindow !== undefined && { contextWindow: input.contextWindow }),
      });
      if (reason) {
        const next = rollover(db, sessionId, reason, now);
        rolledOver = { from: sessionId, reason };
        sessionId = next;
        handles = new HandleMap();
      }
    }

    const record = appendRecord(db, {
      session_id: sessionId,
      role: 'user',
      source: incoming.source,
      content: incoming.content,
      ts: now,
      ...(incoming.rule && { meta: { host_rule: incoming.rule } }),
    });

    // Only the user's own words can become a directive (05 §5.1, 06 §6.3).
    let directive: PreTurnResult['directive'] = null;
    if (isUser) {
      const d = detectDirective(record.content);
      if (d) directive = { staging_id: addStaging(db, record.record_id, d.directive), text: d.directive, rule: d.rule };
    }

    const experience = input.recallOptions?.experience;
    // Recall on the stored (redacted) text, so a secret in the message is never a search term.
    const recalled = recall(db, {
      ...input.recallOptions,
      ...(experience && { experience: { ...experience, sessionId } }),
      query: record.content,
      trigger: isUser ? 'user_message' : 'other',
      now,
      tick: record.tick,
      config,
      exclude: input.profileItemIds ?? [],
    });
    if (isUser) countUserTopicUse(db, recalled, config);
    const hybrid = !!input.recallOptions?.hybrid;
    addStanding(db, recalled, sessionId, now, config, input.profileItemIds ?? [], hybrid, !!experience);

    const staged = sessionDirectives(db, sessionId).filter((entry) => {
      if (!experience) return true;
      const source = db.prepare('SELECT record_id FROM staging WHERE staging_id = ?').get(entry.staging_id) as { record_id: string } | undefined;
      const row = source && getRecord(db, source.record_id);
      return experience.authorized && !!row && row.sensitivity !== 'sensitive' && !detectExperienceRemember(row.content)?.private &&
        !secrecyRequested([row.content]) && experienceVisibleRecordText(db, row).includes(entry.directive);
    });
    const block = renderMemoryBlock({
      now, config, handles, recalled, includeReason: hybrid, directives: staged.map((d) => d.directive),
    });
    if (experience && block.privateIds.length) {
      db.prepare("UPDATE records SET meta = json_set(coalesce(meta, '{}'), '$.experience_private_injected', 1) WHERE record_id = ?").run(record.record_id);
    }
    const scores = new Map(allEntries(recalled).map((e) => [e.item.item_id, e.score]));
    const via = new Map(recalled.entries.filter((e) => e.via).map((e) => [e.item.item_id, `sibling of ${e.via}`]));
    const injection_id = logInjection(db, {
      session_id: sessionId,
      record_id: record.record_id,
      ...(input.snapshot_id && { snapshot_id: input.snapshot_id }),
      rendered: block.text,
      staging_ids: staged.map((d) => d.staging_id),
      // Which private items were shown is visible in the log (M-priv-1).
      items: block.itemIds.map((item_id) => ({ item_id, score: scores.get(item_id) ?? 0, ...(block.privateIds.includes(item_id) && { visibility: 'private' as const }), ...(via.has(item_id) && { via: via.get(item_id)! }) })),
      token_estimate: block.tokens,
    });
    return { session_id: sessionId, handles, rolledOver, source: incoming.source, record, directive, rendered: block.text, injection_id };
  });
}

/**
 * Standing instructions for the first K injections of a logical session (M-final F2). They are added to the
 * recalled entries (not counted as use), so the injection log lists them and forgetting still reaches them.
 */
function addStanding(
  db: Db, recalled: RecallResult, sessionId: string, now: number, config: RetrieveConfig, profileIds: string[],
  hybrid: boolean, experience: boolean,
): void {
  if (config.standing_injections <= 0) return;
  // Only the user's own turns use up the slots; host text (cron, notifications) does not (M-final-2 N2).
  const shown = (
    db.prepare("SELECT count(*) n FROM injections i JOIN records r ON r.record_id = i.record_id WHERE i.session_id = ? AND r.source = 'user'").get(sessionId) as { n: number }
  ).n;
  if (shown >= config.standing_injections) return;
  const skip = new Set([...profileIds, ...allEntries(recalled).map((e) => e.item.item_id), ...(experience ? experienceForbiddenIds(db, true) : [])]);
  // Same filters as recall (status, validity, scope: only global, since preTurn passes no topic scopes), then
  // newest first, capped by count and by their own token budget (M-final-2 N1).
  const pool = (
    db
      .prepare(
        `SELECT * FROM items WHERE kind IN ('directive', 'boundary') AND status = 'confirmed' AND importance >= 3
           AND suppressed = 0 AND scope = 'global' AND (valid_to_ts IS NULL OR valid_to_ts >= ?)
           ${hybrid ? 'AND (valid_from_ts IS NULL OR valid_from_ts <= ?)' : ''}
           AND item_id NOT IN (SELECT item_id FROM rewrite_queue)
         ORDER BY updated_ts DESC, created_tick DESC`,
      )
      .all(...(hybrid ? [now, now] : [now])) as unknown as ItemRow[]
  ).filter((i) => !skip.has(i.item_id) && canRead(MAIN, i, { surface: 'standing' }));
  const standing: RecallEntry[] = [];
  let tokens = 0;
  for (const item of pool) {
    if (standing.length >= config.standing_max) break;
    const entry = { item, score: 1, relevance: 0, children: [], ruleToday: null, counterclaim: null };
    const line = hybrid
      ? renderEntryLines(entry, () => '#a00', { now, config, includeReason: true }).join('\n')
      : `- #a00 [${item.kind}] ${item.gist}${item.condition ? ` | if: ${item.condition}` : ''}`;
    const t = estimateTokens(line);
    if (tokens + t > config.standing_budget_tokens) break;
    standing.push(entry);
    tokens += t;
  }
  if (!standing.length) return;
  recalled.entries = [...standing, ...recalled.entries];
  recalled.tokens += tokens;
}

export interface ToolEvent {
  name: string;
  input?: unknown;
  output?: string;
  isError?: boolean;
}

/** Records the assistant reply and tool events of one turn. Never advances the tick. */
export function postTurn(db: Db, input: { session_id: string; assistantText?: string; toolEvents?: ToolEvent[]; now?: number }): RecordRow[] {
  return tx(db, () => {
    const out: RecordRow[] = [];
    for (const t of input.toolEvents ?? []) {
      out.push(
        appendRecord(db, {
          session_id: input.session_id,
          role: 'tool',
          source: `tool:${t.name}`,
          content: t.output ?? '',
          meta: { input: t.input ?? null, is_error: !!t.isError },
          ...(input.now !== undefined && { ts: input.now }),
        }),
      );
    }
    if (input.assistantText?.trim()) {
      out.push(
        appendRecord(db, {
          session_id: input.session_id,
          role: 'assistant',
          source: 'assistant',
          content: input.assistantText,
          ...(input.now !== undefined && { ts: input.now }),
        }),
      );
    }
    return out;
  });
}

export interface InjectionView {
  injection_id: string;
  turn: number;
  tick: number;
  trigger: string;
  rendered: string;
}

/** For viewers (/memory last, /memory turn <n>): injections of a session in turn order, 1-based. */
export function sessionInjections(db: Db, sessionId: string): InjectionView[] {
  const rows = db
    .prepare(
      `SELECT i.injection_id, r.tick, r.content AS trigger, i.rendered
       FROM injections i JOIN records r ON r.record_id = i.record_id
       WHERE i.session_id = ? ORDER BY r.tick, i.rowid`,
    )
    .all(sessionId) as { injection_id: string; tick: number; trigger: string; rendered: string }[];
  return rows.map((r, i) => ({ ...r, turn: i + 1 }));
}

// ---- turn(): preTurn with compile (M2-min-1, 05 §5.11) ----

export interface TurnInput extends PreTurnInput {
  /** Pass the generation returned with the current profile, even when its snapshot_id is null. */
  profileForgetGeneration?: number;
}

export interface TurnOptions {
  /** Optional compiler for rollover, catch-up and background compilation. */
  compiler?: ModelClient;
  compileOptions?: CompileOptions;
  /** parameters.md compile_every_turns: background compile once this many user messages are uncompiled. */
  compileEveryTurns?: number;
}

export interface TurnResult extends PreTurnResult {
  /** The compile that ran on rollover, before the new session's first injection. */
  compiled: CompileResult | null;
  /**
   * The replacement system profile on rollover or invalidation by forgetting or a tier change.
   * The adapter puts it in this turn's system prompt; null means keep the current one.
   */
  profile: SessionProfile | null;
  /** A background incremental compile started after this turn, or null. It never rejects. */
  background: Promise<void> | null;
}

/** A closed logical session still has records past the compile watermark. */
function closedUncompiled(db: Db): boolean {
  return !!db
    .prepare(
      `SELECT 1 FROM sessions s WHERE s.end_ts IS NOT NULL AND s.compiled = 0
         AND EXISTS (SELECT 1 FROM records r WHERE r.session_id = s.session_id AND r.rowid > ?) LIMIT 1`,
    )
    .get(compiledThrough(db));
}

/** One compile at a time per database: a rollover compile waits for a running background one. */
const inflight = new WeakMap<Db, Promise<void>>();

/** Runs compile and turns any failure into an audit row (error class only); the watermark stays put. */
async function safeCompile(db: Db, client: ModelClient, opts: CompileOptions | undefined): Promise<CompileResult | null> {
  try {
    return await compile(db, client, opts);
  } catch (err) {
    try {
      recordCompileError(db, err);
    } catch {
      // The database itself is gone (closed under us); there is nowhere left to write.
    }
    return null;
  }
}

/**
 * preTurn with compile: if this user message rolls the logical session over, the closed session is compiled
 * first, so its directives and facts are items the new session's first injection can recall. After the turn,
 * an incremental compile starts in the background when enough user messages are uncompiled. Compile failures
 * never reach the host.
 */
export async function turn(db: Db, input: TurnInput, opts: TurnOptions = {}): Promise<TurnResult> {
  const now = input.now ?? nowTs();
  const incoming = classifyIncoming(input.text, input.hostRules);
  let sessionId = input.session_id;
  let handles = input.handles;
  let rolledOver: PreTurnResult['rolledOver'] = null;
  let compiled: CompileResult | null = null;

  if (incoming.source === 'user') {
    const reason = checkRollover(db, sessionId, {
      now,
      config: resolveConfig(input.config),
      ...(input.rollover && { rollover: input.rollover }),
      ...(input.explicitNew !== undefined && { explicitNew: input.explicitNew }),
      requestedNew: detectNewSessionRequest(incoming.content),
      ...(input.contextTokens !== undefined && { contextTokens: input.contextTokens }),
      ...(input.contextWindow !== undefined && { contextWindow: input.contextWindow }),
    });
    if (reason) {
      const next = tx(db, () => rollover(db, sessionId, reason, now));
      rolledOver = { from: sessionId, reason };
      sessionId = next;
      handles = new HandleMap();
      if (opts.compiler) {
        await inflight.get(db);
        compiled = await safeCompile(db, opts.compiler, { now, ...opts.compileOptions });
      }
    }
  }

  // A session closed without compiling (sync sessionStart, or a failed rollover compile) is compiled before
  // this turn's injection, so yesterday is not left waiting for compile_every_turns (M-final-2 N4).
  if (opts.compiler && !compiled && closedUncompiled(db)) {
    await inflight.get(db);
    compiled = await safeCompile(db, opts.compiler, { now, ...opts.compileOptions });
  }

  // Select the profile and write the injection in one transaction. Another connection may have forgotten
  // memory or restricted its visibility during a compile await.
  const { res, profile } = tx(db, () => {
    const generation = forgetGeneration(db);
    const frozenItemIds = input.profileItemIds ?? [];
    const invalidated =
      (input.profileForgetGeneration !== undefined && input.profileForgetGeneration !== generation) ||
      (!!input.snapshot_id && !db.prepare('SELECT 1 FROM profile_snapshots WHERE snapshot_id = ?').get(input.snapshot_id)) ||
      (frozenItemIds.length > 0 && (db.prepare(
        'SELECT * FROM items WHERE item_id IN (SELECT value FROM json_each(?))',
      ).all(JSON.stringify(frozenItemIds)) as unknown as ItemRow[]).some((i) => !canRead(MAIN, i, { surface: 'profile' })));
    const profile = rolledOver || invalidated ? { ...frozenProfile(db), profileForgetGeneration: generation } : null;

    const res = preTurn(db, {
      ...input,
      now,
      session_id: sessionId,
      ...(handles && { handles }),
      ...(profile && {
        snapshot_id: profile.snapshot_id,
        // An ordinary rollover keeps the existing overlap rule for hosts switching profiles at the boundary.
        // A refresh replaces the old profile on this turn, so recall uses its exact exclusion IDs.
        profileItemIds: invalidated
          ? profile.profileItemIds
          : frozenItemIds.filter((id) => profile.profileItemIds.includes(id)),
      }),
      skipRolloverCheck: true,
    });
    return { res, profile };
  });

  let background: Promise<void> | null = null;
  if (opts.compiler && !inflight.has(db) && uncompiledUserTurns(db) >= (opts.compileEveryTurns ?? 20)) {
    const client = opts.compiler;
    background = (async () => {
      await safeCompile(db, client, opts.compileOptions);
    })().finally(() => inflight.delete(db));
    inflight.set(db, background);
  }
  return { ...res, rolledOver, compiled, profile, background };
}

/**
 * Idle compile (M-perf-1): the host calls this when the user has been idle for a while after a reply. Starts an
 * incremental compile in the background when at least `minTurns` user messages are uncompiled and no compile is
 * running on this database (the same one-at-a-time rule as turn(); endSession and rollovers wait for it).
 * Returns the running compile, or null when nothing was started. It never rejects.
 */
export function idleCompile(db: Db, client: ModelClient, opts: { compileOptions?: CompileOptions; minTurns?: number } = {}): Promise<void> | null {
  if (inflight.has(db) || uncompiledUserTurns(db) < (opts.minTurns ?? 2)) return null;
  const p = (async () => {
    await safeCompile(db, client, opts.compileOptions);
  })().finally(() => inflight.delete(db));
  inflight.set(db, p);
  return p;
}

/**
 * Host shutdown (Pi session_shutdown): close the open logical sessions and, with a compiler, compile them now,
 * after any background compile, so the next start needs no catch-up. Best effort: a failure is audited
 * like any compile failure, and the next startSession / turn() compiles instead.
 */
export async function endSession(
  db: Db,
  input: { now?: number } = {},
  opts: { compiler?: ModelClient; compileOptions?: CompileOptions } = {},
): Promise<CompileResult | null> {
  const now = input.now ?? nowTs();
  await inflight.get(db);
  const closed = tx(db, () => closeOpenSessions(db, now));
  if (!opts.compiler || !closed.length) return null;
  return safeCompile(db, opts.compiler, { now, ...opts.compileOptions });
}

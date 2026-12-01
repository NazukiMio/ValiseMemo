// Host-agnostic turn steps used by the v2 service (`service/api.ts`): pre_turn (record, stage, recall, render, log)
// and post_turn (assistant text and tool events), the frozen-profile wrapper and the injection viewer.
// Moved verbatim from the v1 `hooks.ts` by RETIRE-1; logic unchanged.

import { type Db, tx, nowTs } from '../store/db.ts';
import { appendRecord, addStaging, getRecord, sessionDirectives, type EndReason, type RecordRow } from '../store/records.ts';
import { recordPersonMentionsForTurn } from '../store/people.ts';
import { detectExperienceRemember } from '../capture/experience.ts';
import { secrecyRequested } from '../compile/faithful.ts';
import { classifyIncoming, type HostRule } from '../capture/host.ts';
import { detectDirective, detectNewSessionRequest } from '../capture/directives.ts';
import { checkRollover, rollover, type RolloverConfig } from '../capture/rollover.ts';
import { logInjection } from '../store/injections.ts';
import { experienceForbiddenIds, experienceVisibleRecordText } from '../store/experience.ts';
import { HandleMap, renderEntryLines, renderMemoryBlock } from '../retrieve/render.ts';
import { resolveConfig, type RetrieveConfig } from '../retrieve/config.ts';
import { recall, type RecallOptions } from '../retrieve/recall.ts';
import { countUserTopicUse } from '../retrieve/use.ts';
import { estimateTokens } from '../retrieve/tokens.ts';
import { allEntries, type RecallEntry, type RecallResult } from '../retrieve/types.ts';
import { scanAgenda } from '../retrieve/agenda.ts';
import type { ItemRow } from '../store/items.ts';
import { canRead } from '../iam/policy.ts';
import { MAIN } from '../iam/builtin.ts';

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
  /** Additional item ids already shown in this session; excluded from recall without entering standing skip. */
  excludeItemIds?: string[];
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
  /**
   * AG-2 (`compile.agenda`): scan the timeline on a user turn that asks about time and render `<agenda>`. Absent:
   * nothing is scanned and the block is exactly what it was before AG-2.
   */
  agenda?: { budgetTokens: number; ownBudgetTokens?: number; schedulePath?: string | null; occasion?: 'dm' | 'shared' };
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
      recordPersonMentionsForTurn(db, record.content, { session_id: sessionId, now, tick: record.tick, config });
      const d = detectDirective(record.content);
      if (d) directive = { staging_id: addStaging(db, record.record_id, d.directive), text: d.directive, rule: d.rule };
    }

    const experience = input.recallOptions?.experience;
    const recallExclude = input.excludeItemIds?.length
      ? [...(input.profileItemIds ?? []), ...input.excludeItemIds]
      : (input.profileItemIds ?? []);
    // Recall on the stored (redacted) text, so a secret in the message is never a search term.
    const recalled = recall(db, {
      ...input.recallOptions,
      ...(experience && { experience: { ...experience, sessionId } }),
      query: record.content,
      trigger: isUser ? 'user_message' : 'other',
      now,
      tick: record.tick,
      config,
      exclude: recallExclude,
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
    const agenda = isUser && input.agenda ? scanAgenda(db, {
      query: record.content, now, tick: record.tick, config,
      principal: input.recallOptions?.principal ?? MAIN,
      ...(experience && { experience: { ...experience, sessionId } }),
      hybrid,
      ...(input.recallOptions?.ownerTaskRewrite !== undefined && { ownerTaskRewrite: input.recallOptions.ownerTaskRewrite }),
      schedulePath: input.agenda.schedulePath ?? null,
      occasion: input.agenda.occasion === 'dm' ? 'dm' : 'shared',
    }) : null;
    const block = renderMemoryBlock({
      now, config, handles, recalled, includeReason: hybrid, directives: staged.map((d) => d.directive),
      ...(agenda?.lines.length && { agenda: { lines: agenda.lines, budgetTokens: agenda.wide ? input.agenda!.ownBudgetTokens ?? input.agenda!.budgetTokens : input.agenda!.budgetTokens } }),
    });
    // A private recalled memory makes the reply's echo private. Agenda rows and schedule lines mark the turn in the
    // service, after the final budget, only when they survive into the delivered context (AG-3 round 6).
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
      items: [
        ...block.itemIds.map((item_id) => ({ item_id, score: scores.get(item_id) ?? 0, ...(block.privateIds.includes(item_id) && { visibility: 'private' as const }), ...(via.has(item_id) && { via: via.get(item_id)! }) })),
        // AG-2: shown timeline rows, so forgetting reaches this copy like any injected item. Never counted as use.
        ...(block.agendaIds ?? []).map((item_id) => ({
          item_id, score: agenda?.lines.find((l) => l.item_id === item_id)?.score ?? 0, agenda: true as const,
          ...(block.agendaPrivateIds?.includes(item_id) && { visibility: 'private' as const }),
        })),
      ],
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
        `SELECT * FROM items WHERE tier = 'memory' AND kind IN ('directive', 'boundary') AND status = 'confirmed' AND importance >= 3
           AND suppressed = 0 AND scope = 'global' AND (valid_to_ts IS NULL OR valid_to_ts >= ?)
           AND (valid_from_ts IS NULL OR valid_from_ts <= ?)
           AND item_id NOT IN (SELECT item_id FROM rewrite_queue)
         ORDER BY updated_ts DESC, created_tick DESC`,
      )
      .all(now, now) as unknown as ItemRow[]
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

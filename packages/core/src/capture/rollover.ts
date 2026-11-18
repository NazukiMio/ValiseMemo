// Logical-session rollover (05 §5.11). The memory layer keeps its own session boundary instead of relying
// on the host. M1: a rollover closes the logical session (end_reason, end_tick, handoff NULL) and opens a
// new one; compile and the handoff card are M2. Trigger checks run before the user message is recorded,
// because §5.11 rolls "before replying to this message".

import type { Db } from '../store/db.ts';
import { closeSession, openSession, type EndReason } from '../store/records.ts';
import { localDayNumber } from '../retrieve/time.ts';
import { validateBoundaryHour, validateTimezone } from '../retrieve/config.ts';

export interface RolloverConfig {
  idle_rollover_seconds: number;
  /** Fractions of the host context window (parameters.md: 40% / 60%). */
  rollover_soft_fraction: number;
  rollover_hard_fraction: number;
  rollover_max_turns: number;
  pause_seconds: number;
  day_boundary_hour: number;
}

export const DEFAULT_ROLLOVER: RolloverConfig = {
  idle_rollover_seconds: 14_400,
  rollover_soft_fraction: 0.4,
  rollover_hard_fraction: 0.6,
  rollover_max_turns: 150,
  pause_seconds: 600,
  day_boundary_hour: 4,
};

export interface RolloverContext {
  /** Unix seconds. */
  now: number;
  /** Retrieval config carries the timezone; rollover reads only `timezone`. */
  config?: { timezone?: string };
  rollover?: Partial<RolloverConfig>;
  /** The host says the user asked for a new conversation (e.g. /new). */
  explicitNew?: boolean;
  /** The incoming user text, checked for an explicit request ("换个话题"). */
  requestedNew?: boolean;
  /** Current context size and window, from the host; size triggers are skipped without them. */
  contextTokens?: number;
  contextWindow?: number;
}

/** Local calendar day, shifted so that hours before day_boundary_hour belong to the previous day. */
function dayKey(ts: number, tz: string, boundaryHour: number): string {
  return String(localDayNumber(ts, tz, boundaryHour));
}

/** Which trigger fires for the next user message of this session, or null. Read-only. */
export function checkRollover(db: Db, sessionId: string, ctx: RolloverContext): EndReason | null {
  const cfg = { ...DEFAULT_ROLLOVER, ...ctx.rollover };
  const tz = ctx.config?.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  validateTimezone(tz);
  validateBoundaryHour(cfg.day_boundary_hour, 'rollover.day_boundary_hour');
  const stats = db
    .prepare(
      `SELECT max(CASE WHEN source = 'user' THEN ts END) AS last_user_ts,
              max(CASE WHEN role = 'assistant' THEN ts END) AS last_reply_ts,
              sum(CASE WHEN source = 'user' THEN 1 ELSE 0 END) AS user_turns
       FROM records WHERE session_id = ?`,
    )
    .get(sessionId) as { last_user_ts: number | null; last_reply_ts: number | null; user_turns: number | null };
  // A session the user has not spoken in yet has nothing to roll over.
  if (stats.last_user_ts === null) return null;
  if (ctx.explicitNew || ctx.requestedNew) return 'user_new';
  if (ctx.now - stats.last_user_ts > cfg.idle_rollover_seconds) return 'idle';
  if (dayKey(ctx.now, tz, cfg.day_boundary_hour) !== dayKey(stats.last_user_ts, tz, cfg.day_boundary_hour)) return 'day_boundary';
  const window = ctx.contextWindow ?? 0;
  const tokens = ctx.contextTokens ?? 0;
  if (window > 0 && tokens >= cfg.rollover_hard_fraction * window) return 'hard_tokens';
  if ((stats.user_turns ?? 0) >= cfg.rollover_max_turns) return 'max_turns';
  if (
    window > 0 &&
    tokens >= cfg.rollover_soft_fraction * window &&
    stats.last_reply_ts !== null &&
    stats.last_reply_ts >= stats.last_user_ts &&
    ctx.now - stats.last_reply_ts >= cfg.pause_seconds
  ) {
    return 'soft_tokens';
  }
  return null;
}

/** Closes the logical session and opens the next one under the same host session. Returns the new id. */
export function rollover(db: Db, sessionId: string, reason: EndReason, now: number): string {
  const host = (db.prepare('SELECT host_session_id FROM sessions WHERE session_id = ?').get(sessionId) as { host_session_id: string | null } | undefined)
    ?.host_session_id;
  closeSession(db, sessionId, reason, undefined, false, now);
  return openSession(db, host ?? undefined, now);
}

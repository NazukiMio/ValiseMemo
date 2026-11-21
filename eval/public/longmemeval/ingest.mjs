// Replays a question's haystack through the core API into a fresh in-memory store, then asks the question phase.
import { openStore } from '../../../packages/core/src/store/db.ts';
import { startSession, preTurn, postTurn, endSession, renderProfile } from '../../../packages/core/src/hooks.ts';
import { archiveLookup } from '../../../packages/core/src/retrieve/archive.ts';
import { parseDate } from './dataset.mjs';

/** No rollover inside a dataset session: the dataset's own session boundaries are the logical sessions. */
export const NO_ROLLOVER = Object.freeze({
  idle_rollover_seconds: Infinity, rollover_max_turns: Infinity, rollover_soft_fraction: 2, rollover_hard_fraction: 2, pause_seconds: Infinity,
});

export function sessionOrder(q) {
  return q.haystack_sessions
    .map((turns, i) => ({ turns, id: q.haystack_session_ids[i], ts: parseDate(q.haystack_dates[i]), i }))
    .sort((a, b) => a.ts - b.ts || a.i - b.i);
}

/**
 * @returns {{db, stats}}; the caller owns db.
 * Assistant turns go through postTurn; user turns through preTurn (which also recalls and logs an injection).
 */
export async function ingestHaystack(q, { compiler, privacyMode = 'balanced', timezone = 'UTC', onSession }) {
  const db = openStore(':memory:');
  const config = { timezone, privacy_mode: privacyMode };
  const stats = { sessions: 0, userTurns: 0, assistantTurns: 0, rollovers: 0 };
  const order = sessionOrder(q);
  for (const s of order) {
    const start = await startSession(db, { hostSessionId: s.id, now: s.ts }, { compiler });
    let sessionId = start.session_id;
    let handles = start.handles;
    let n = 0;
    for (const t of s.turns) {
      if (!String(t.content).trim()) continue; // 12 empty turns in the real S file
      const now = s.ts + n++;
      if (t.role === 'user') {
        const r = preTurn(db, {
          session_id: sessionId, text: t.content, now, config, rollover: NO_ROLLOVER,
          profileItemIds: start.profileItemIds, snapshot_id: start.snapshot_id, handles,
        });
        if (r.rolledOver) stats.rollovers++;
        sessionId = r.session_id;
        handles = r.handles;
        stats.userTurns++;
      } else {
        postTurn(db, { session_id: sessionId, assistantText: t.content, now });
        stats.assistantTurns++;
      }
    }
    stats.sessions++;
    onSession?.(stats.sessions, order.length);
  }
  await endSession(db, { now: parseDate(q.haystack_dates.at(-1) ?? q.question_date) + 3600 }, { compiler });
  return { db, stats };
}

const fmtDate = (ts) => new Date(ts * 1000).toISOString().slice(0, 10);

/**
 * Question phase: a new session at question_date (frozen profile), archive lookup (optional) before the question
 * is recorded, then preTurn with the question. Returns exactly what the answer model may see, plus observations.
 */
export async function askPhase(db, q, { compiler, privacyMode = 'balanced', timezone = 'UTC', archive = true }) {
  // Some haystack sessions (same calendar day) are stamped hours after question_date: the question phase never runs before them.
  const latest = Math.max(0, ...q.haystack_dates.map(parseDate));
  const now = Math.max(parseDate(q.question_date), latest + 3600);
  const config = { timezone, privacy_mode: privacyMode };
  const start = await startSession(db, { hostSessionId: 'question', now }, { compiler });
  const archiveHits = archive ? archiveLookup(db, q.question, { time_range: { to: now }, limit: 5, max_chars: 400 }) : [];
  const observations = [];
  const r = preTurn(db, {
    session_id: start.session_id, text: q.question, now, config, rollover: NO_ROLLOVER,
    profileItemIds: start.profileItemIds, snapshot_id: start.snapshot_id, handles: start.handles,
    recallOptions: { observe: (o) => observations.push(o) },
  });
  const archiveText = archiveHits.map((h) => `- [${fmtDate(h.ts)} ${h.role}] ${h.excerpt}`).join('\n');
  const parts = [renderProfile(start.profile), r.rendered];
  if (archive) parts.push(`<archive-lookup>\n${archiveText || '(no hits)'}\n</archive-lookup>`);
  return {
    context: parts.join('\n\n'),
    profileItemIds: start.profileItemIds,
    injectionId: r.injection_id,
    observations,
    archiveUsed: archive,
    archiveHits: archiveHits.length,
  };
}

export function answerPrompt(q, context) {
  return {
    system: 'You answer questions about the user from the memory context supplied. If the context does not contain the answer, say you do not know.',
    user: `${context}\n\nQuestion date: ${q.question_date}\nQuestion: ${q.question}`,
  };
}

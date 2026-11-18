// Host-agnostic turn hooks (03 §3.4): session_start, pre_turn, post_turn.
// Adapters (adapters/pi, later others) call these; they never write SQL themselves.
// Rendering is M1-2's (retrieve/render.ts). M1-1 scope: pre_turn records the message, renders the block
// with whatever recall result the caller passes (none yet), and logs the injection. Profile snapshots come
// from compile (M2); handoff and directives from M1-3 / M2.

import { type Db, tx, nowTs } from './store/db.ts';
import { appendRecord, openSession, type RecordRow } from './store/records.ts';
import { latestSnapshot, logInjection } from './store/injections.ts';
import { HandleMap, renderMemoryBlock } from './retrieve/render.ts';
import { DEFAULT_CONFIG } from './retrieve/config.ts';
import { allEntries, type RecallResult } from './retrieve/types.ts';

export interface SessionStartResult {
  session_id: string;
  /** Frozen for the whole session (05 §5.2 slot 2). Empty string until compile writes a snapshot. */
  profile: string;
  snapshot_id: string | null;
  /** Handoff card from the previous logical session; always null until M2. */
  handoff: string | null;
  /** Short handles (#a3) for this logical session. */
  handles: HandleMap;
}

export function sessionStart(db: Db, opts: { hostSessionId?: string } = {}): SessionStartResult {
  const session_id = openSession(db, opts.hostSessionId);
  const snap = latestSnapshot(db);
  return { session_id, profile: snap?.content ?? '', snapshot_id: snap?.snapshot_id ?? null, handoff: null, handles: new HandleMap() };
}

/** Body of the frozen system-prompt section. Hosts that wrap sections themselves use the body only. */
export function renderProfile(profile: string): string {
  return `<memory-profile>\n${profile.trim()}\n</memory-profile>`;
}

export interface PreTurnInput {
  session_id: string;
  text: string;
  /** Unix seconds; defaults to now. */
  now?: number;
  /** IANA zone for <memory now="…">; defaults to the process zone. */
  timeZone?: string;
  /** Snapshot the session's profile came from, for the injection log. */
  snapshot_id?: string | null;
  handles?: HandleMap;
  /** Recall result from retrieve/recall (M1-2); none in M1-1. */
  recalled?: RecallResult | null;
}

export interface PreTurnResult {
  record: RecordRow;
  rendered: string;
  injection_id: string;
}

/** Records the user message (advances the tick), renders this turn's block and logs the injection. */
export function preTurn(db: Db, input: PreTurnInput): PreTurnResult {
  return tx(db, () => {
    const record = appendRecord(db, { session_id: input.session_id, role: 'user', source: 'user', content: input.text });
    const block = renderMemoryBlock({
      now: input.now ?? nowTs(),
      config: { timezone: input.timeZone ?? DEFAULT_CONFIG.timezone },
      handles: input.handles ?? new HandleMap(),
      recalled: input.recalled ?? null,
    });
    const scores = new Map(input.recalled ? allEntries(input.recalled).map((e) => [e.item.item_id, e.score]) : []);
    const injection_id = logInjection(db, {
      session_id: input.session_id,
      record_id: record.record_id,
      ...(input.snapshot_id && { snapshot_id: input.snapshot_id }),
      rendered: block.text,
      staging_ids: [],
      items: block.itemIds.map((item_id) => ({ item_id, score: scores.get(item_id) ?? 0 })),
      token_estimate: block.tokens,
    });
    return { record, rendered: block.text, injection_id };
  });
}

export interface ToolEvent {
  name: string;
  input?: unknown;
  output?: string;
  isError?: boolean;
}

/** Records the assistant reply and tool events of one turn. Never advances the tick. */
export function postTurn(db: Db, input: { session_id: string; assistantText?: string; toolEvents?: ToolEvent[] }): RecordRow[] {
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
        }),
      );
    }
    if (input.assistantText?.trim()) {
      out.push(appendRecord(db, { session_id: input.session_id, role: 'assistant', source: 'assistant', content: input.assistantText }));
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

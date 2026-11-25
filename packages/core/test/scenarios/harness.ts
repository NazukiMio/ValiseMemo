// Shared driver for the synthetic M1 scenarios (handoff/tasks/M1-4.md). Everything here is invented
// content; nothing is read from or modelled on eval/datasets/. The scenarios talk to core the way an
// adapter does: preTurn() for the user's message (rollover, directive staging, recall, render, injection log)
// and postTurn() for the reply. No model is called. (RETIRE-1: was the v1 turn(), which is preTurn plus a compile
// these scenarios never asked for.)

import assert from 'node:assert/strict';
import { HandleMap } from '../../src/retrieve/render.ts';
import { type Db } from '../../src/store/db.ts';
import { createItem, type CreateItemInput, type ItemRow } from '../../src/store/items.ts';
import { openSession } from '../../src/store/records.ts';
import { postTurn, preTurn, sessionInjections, type PreTurnResult } from '../../src/service/turn.ts';
import { freshStore } from '../helpers.ts';

export const TZ = 'Europe/Madrid';

/** Unix seconds from a Madrid wall-clock time. Winter dates only (UTC+1), which is all the scenarios use. */
export function madrid(y: number, mo: number, d: number, h = 12, mi = 0): number {
  return Date.UTC(y, mo - 1, d, h - 1, mi) / 1000;
}

export interface Chat {
  db: Db;
  /** The current logical session; changes when a turn rolls the session over. */
  sid(): string;
  /** Sends one user message at `now` (Unix seconds) and optionally records the assistant reply 5 s later. */
  say(text: string, now: number, opts?: SayOptions): Promise<PreTurnResult>;
  /** Rendered `<memory>` blocks of the given (default: current) logical session, in turn order. */
  blocks(sessionId?: string): string[];
}

export interface SayOptions {
  reply?: string;
  /** Extra preTurn() input, e.g. { rollover: { idle_rollover_seconds: 60 } }. */
  input?: Record<string, unknown>;
}

/** A fresh database with one host session opened at `start`. */
export function startChat(start: number, config: { timezone?: string } = { timezone: TZ }): Chat {
  const { db } = freshStore();
  let sid = openSession(db, 'pi-scenario', start);
  let handles = new HandleMap();
  return {
    db,
    sid: () => sid,
    async say(text, now, opts = {}) {
      const r = preTurn(db, { session_id: sid, text, now, config, handles, ...opts.input });
      sid = r.session_id;
      handles = r.handles;
      if (opts.reply) postTurn(db, { session_id: sid, assistantText: opts.reply, now: now + 5 });
      return r;
    },
    blocks(sessionId) {
      return sessionInjections(db, sessionId ?? sid).map((v) => v.rendered);
    },
  };
}

/** Seeds an item the way a finished compile would have left it (actor 'user' skips evidence rules; these scenarios test retrieval and rendering, not provenance). */
export function seed(db: Db, kind: ItemRow['kind'], gist: string, extra: Partial<CreateItemInput> = {}): ItemRow {
  return createItem(db, { partition: 'user', kind, gist, source_type: 'user_stated', ...extra }, 'user');
}

/** Lines of one section (`directives`, `recalled`, `handoff`) of a rendered block; null if the section is absent. */
export function section(block: string, name: string): string[] | null {
  const lines = block.split('\n');
  const from = lines.indexOf(`<${name}>`);
  if (from === -1) return null;
  const to = lines.indexOf(`</${name}>`, from);
  assert.ok(to > from, `<${name}> is closed in the block`);
  return lines.slice(from + 1, to);
}

/** The `now="..."` stamp of a rendered block. */
export function nowStamp(block: string): string {
  const m = /^<memory now="([^"]+)">/.exec(block);
  assert.ok(m, 'block opens with <memory now="...">');
  return m[1]!;
}

/** Every block must be well formed: one open, one close, sections in the 05 §5.2 order. */
export function assertWellFormed(block: string): void {
  const lines = block.split('\n');
  assert.match(lines[0]!, /^<memory now="[^"]+">$/);
  assert.equal(lines.at(-1), '</memory>');
  assert.equal(lines.filter((l) => l === '</memory>').length, 1);
  const order = ['handoff', 'directives', 'recalled'];
  const at = order.map((n) => lines.indexOf(`<${n}>`)).filter((i) => i !== -1);
  assert.deepEqual(at, [...at].sort((a, b) => a - b), 'sections appear in handoff, directives, recalled order');
}

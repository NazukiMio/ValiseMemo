// P4-cue-1: one cue call after a successful experience batch. A separate pass: it never changes the experience
// compile prompt, its validation, its state or its retries. A failure leaves items without cues; each item is
// retried at most CUE_MAX_ATTEMPTS times per row key (a changed row starts again).
//
// Private-text rule: the same one compile applies to the route (compile/experience.ts rangeRecords and
// pendingRewrites): only global, unsuppressed, non-sealed items not queued for rewrite and not forgotten are sent;
// private items only to a local route outside strict-cloud privacy; items with sensitive evidence never to a cloud
// route. Only gist and condition are sent, redacted.

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { redact } from '../capture/redact.ts';
import { audit } from '../store/audit.ts';
import { nowTs, setFlag, tx, type Db } from '../store/db.ts';
import { experienceForbiddenIds } from '../store/experience.ts';
import type { ItemRow } from '../store/items.ts';
import { cueRows, markCueFailure, pruneCues, writeCues } from '../store/cues.ts';
import { currentRecallRows } from '../retrieve/eligible.ts';
import { rowKey } from '../retrieve/hybrid.ts';
import type { ModelLocation } from '../retrieve/config.ts';

export const CUE_PROMPT_VERSION = 'cue-v1';
export const CUE_STATE_FLAG = 'service_cue_state';
export const CUE_BATCH_ITEMS = 40;
export const CUE_MAX_ATTEMPTS = 2;
const MAX_CUES = 10;
const CUE_MIN_CHARS = 2;
const CUE_MAX_CHARS = 80;

const TEMPLATE = readFileSync(new URL(import.meta.resolve('@valisememo/prompts/cue.md')), 'utf8');
/** First 12 hex of sha256 over the template file: recorded with every stored cue row. */
export const CUE_PROMPT_HASH = createHash('sha256').update(TEMPLATE).digest('hex').slice(0, 12);
const [CUE_SYSTEM = '', CUE_USER = ''] = TEMPLATE.split(/\n?---USER---\n/);

export class CueReplyError extends Error {
  override name = 'CueReplyError';
}

export interface CueRouteInfo {
  location: ModelLocation;
  /** privacy_mode === 'strict' */
  strict?: boolean;
  /** Opt-in: allow cue generation for private items on non-strict cloud routes when compile already sent them. */
  includePrivate?: boolean;
}

/** Items the route may see, by the compile privacy rule above. */
export function cueEligibleItems(db: Db, route: CueRouteInfo, now = nowTs()): ItemRow[] {
  const local = route.location === 'local';
  const forbidden = experienceForbiddenIds(db, !local);
  return currentRecallRows(db, now, [], true).filter((i) => i.scope === 'global' && !i.suppressed && i.visibility !== 'sealed' &&
    (i.visibility === 'open' || (i.visibility === 'private' && (local || route.includePrivate) && !route.strict)) && !forbidden.has(i.item_id));
}

/** Eligible items with no usable cues for their current row and attempts left; newest first. */
export function dueCueItems(db: Db, route: CueRouteInfo, now = nowTs()): ItemRow[] {
  const rows = cueRows(db);
  return cueEligibleItems(db, route, now).filter((i) => {
    const r = rows.get(i.item_id);
    if (!r || r.row_key !== rowKey(i)) return true;
    return r.status === 'failed' && r.attempts < CUE_MAX_ATTEMPTS;
  }).sort((a, b) => b.created_tick - a.created_tick || a.gist.localeCompare(b.gist) || a.item_id.localeCompare(b.item_id));
}

function line(text: string | null): string {
  return redact(String(text ?? '')).text.replace(/\s+/g, ' ').trim();
}

export function cueRequest(items: readonly Pick<ItemRow, 'gist' | 'condition'>[]): { system: string; user: string } {
  const list = items.map((i, k) => `${k + 1}. ${line(i.gist)}${i.condition ? ` (when: ${line(i.condition)})` : ''}`).join('\n');
  return { system: CUE_SYSTEM.trim(), user: CUE_USER.replace('{{items}}', list).trim() };
}

/** Validated cues per 1-based item number. Throws CueReplyError on a reply that is not the asked-for shape. */
export function parseCueReply(reply: unknown, n: number): Map<number, string[]> {
  const items = (reply as { items?: unknown })?.items;
  if (!Array.isArray(items)) throw new CueReplyError('items');
  const out = new Map<number, string[]>();
  for (const it of items) {
    const { n: k, cues } = (it ?? {}) as { n?: unknown; cues?: unknown };
    if (!Number.isInteger(k) || (k as number) < 1 || (k as number) > n || !Array.isArray(cues)) continue;
    out.set(k as number, cues.filter((c): c is string => typeof c === 'string'));
  }
  if (!out.size) throw new CueReplyError('no item');
  return out;
}

/** Redacted, trimmed, de-duplicated cues; a cue redaction touched is dropped, as for aliases. */
export function cleanCues(cues: readonly string[], item: Pick<ItemRow, 'gist'>): string[] {
  const out: string[] = [];
  const seen = new Set<string>([item.gist.trim()]);
  for (const raw of cues) {
    const c = raw.replace(/\s+/g, ' ').trim();
    if ([...c].length < CUE_MIN_CHARS || [...c].length > CUE_MAX_CHARS) continue;
    const r = redact(c);
    if (Object.keys(r.hits ?? {}).length || r.text !== c || seen.has(c)) continue;
    seen.add(c);
    out.push(c);
    if (out.length >= MAX_CUES) break;
  }
  return out;
}

export type CueCaller = (request: { system: string; user: string }) => Promise<{ reply: unknown; usage?: Record<string, number> }>;

export interface CuePassResult {
  state: 'idle' | 'ok' | 'partial' | 'failed';
  items: number;
  /** Model calls made by this pass (0, 1 or 2 with the parse retry). */
  calls: number;
  cued: number;
  failed: number;
  ms: number;
  usage?: Record<string, number>;
  error?: string;
  /** Eligible items still due after this pass. */
  remaining: number;
  pruned: number;
}

/**
 * One cue call (plus one retry on an unparseable reply) for up to CUE_BATCH_ITEMS due items. Never throws.
 * Rows that change while the call is out are not written.
 */
export async function runCuePass(db: Db, route: CueRouteInfo, call: CueCaller, opts: { now?: () => number; maxItems?: number } = {}): Promise<CuePassResult> {
  const t0 = Date.now();
  const now = opts.now ?? nowTs;
  let calls = 0;
  let pruned = 0;
  const usage: Record<string, number> = {};
  const done = (r: Omit<CuePassResult, 'ms' | 'calls' | 'remaining' | 'pruned' | 'usage'>): CuePassResult => {
    let remaining = 0;
    try { remaining = dueCueItems(db, route, now()).length; } catch { remaining = 0; }
    return { ...r, calls, ms: Date.now() - t0, remaining, pruned, ...(Object.keys(usage).length && { usage }) };
  };
  try {
    const live = new Map(currentRecallRows(db, now(), [], true).map((i) => [i.item_id, rowKey(i)]));
    pruned = tx(db, () => pruneCues(db, live));
    const due = dueCueItems(db, route, now()).slice(0, opts.maxItems ?? CUE_BATCH_ITEMS);
    if (!due.length) return done({ state: 'idle', items: 0, cued: 0, failed: 0 });
    const keys = due.map(rowKey);
    const request = cueRequest(due);
    let parsed: Map<number, string[]> | null = null;
    let error: string | undefined;
    for (let attempt = 0; attempt < 2 && !parsed; attempt++) {
      const req = attempt ? { ...request, user: `${request.user}\n\n(The previous output was not valid JSON in the asked-for shape. Output only the JSON object.)` } : request;
      calls++;
      try {
        const r = await call(req);
        for (const [k, v] of Object.entries(r.usage ?? {})) usage[k] = (usage[k] ?? 0) + v;
        parsed = parseCueReply(r.reply, due.length);
      } catch (e) {
        const name = e instanceof Error ? e.name : 'Error';
        error = /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) ? name : 'Error';
        // Only a reply that arrived but did not parse is retried here; transport errors wait for a later pass.
        if (!(e instanceof SyntaxError || e instanceof CueReplyError)) break;
      }
    }
    const result = tx(db, () => {
      const current = new Map(currentRecallRows(db, now(), [], true).map((i) => [i.item_id, i]));
      let cued = 0;
      let failed = 0;
      due.forEach((item, idx) => {
        const cur = current.get(item.item_id);
        if (!cur || rowKey(cur) !== keys[idx]) return; // changed or forgotten during the call: due again later
        const cues = parsed ? cleanCues(parsed.get(idx + 1) ?? [], item) : [];
        if (cues.length) {
          writeCues(db, item.item_id, keys[idx]!, cues, CUE_PROMPT_HASH);
          cued++;
        } else {
          markCueFailure(db, item.item_id, keys[idx]!, CUE_PROMPT_HASH);
          failed++;
        }
      });
      return { cued, failed };
    });
    return done({ state: !parsed ? 'failed' : result.failed ? 'partial' : 'ok', items: due.length, ...result, ...(!parsed && error && { error }) });
  } catch (e) {
    const name = e instanceof Error ? e.name : 'Error';
    return done({ state: 'failed', items: 0, cued: 0, failed: 0, error: /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) ? name : 'Error' });
  }
}

/** Content-free record of a pass: the state flag and an audit row. */
export function recordCuePass(db: Db, r: CuePassResult): void {
  try {
    const { state, items, calls, cued, failed, ms, usage, error, remaining, pruned } = r;
    const row = { state, items, calls, cued, failed, ms, remaining, pruned, prompt: CUE_PROMPT_VERSION, prompt_hash: CUE_PROMPT_HASH, ...(usage && { usage }), ...(error && { error }) };
    setFlag(db, CUE_STATE_FLAG, JSON.stringify({ ...row, ts: nowTs() }));
    if (state !== 'idle') audit(db, 'compiler', 'cue_pass', 'cues', undefined, row);
  } catch {
    // The store is gone; nothing to record.
  }
}

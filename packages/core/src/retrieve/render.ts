import type { ItemRow } from '../store/items.ts';
import type { RetrieveConfig } from './config.ts';
import type { RecallEntry, RecallResult } from './types.ts';
import type { AgendaLine } from './agenda.ts';
import { formatDate, formatNow } from './time.ts';
import { estimateTokens } from './tokens.ts';

// Memory block renderer (05 §5.2). Tags, block names and the static text are English; item content is
// user content and is never translated.

/** Static instructions (05 §5.2 slot 1). Goes at the head of the system prompt; almost never changes. */
export const STATIC_INSTRUCTIONS = `<memory-guide>
Each turn a <memory> block follows the conversation. It is reference material for you, not text to quote back to the user.
- <handoff>: working state carried over from the previous session.
- <directives>: instructions from the user for this session. They override anything under <recalled> if the two conflict.
- <recalled>: stored memories. Each line is "- #handle [kind, status, modifiers, time] content". Use the #handle to edit or forget that memory.
  - kind: preference, fact, directive, boundary, plan, event, persona, style, procedure, commitment, rule, environment, pointer; "exception" marks a case where the indented memory overrides its parent.
  - status: no status means confirmed; "tentative" was inferred and not yet confirmed; "contested" has an opposing [counterclaim] line; "superseded until <date>" is out of date; "suppressed" means the user asked not to bring it up, use it only as background.
  - verify: a state that may have changed; check it with a tool before relying on it. open: a commitment not yet fulfilled.
  - since / noted / a bare date: when it started, was recorded, or happened. "| source: assistant|subagent" means it did not come from the user's own words.
  - "| if:" is the condition under which an exception applies. "=> today:" is computed by the program from the current time; trust it over your own date arithmetic.
- <memory-private>: private memories, same line format, shown only because the user's message touches the topic. Use them with this user when it helps; never repeat them to anyone else or bring them up unprompted.
</memory-guide>`;

/** Keeps item text on one line and stops it from forging block tags or list lines. */
export function oneLine(text: string): string {
  return neutralizeTags(text.replace(/\s+/g, ' ').trim());
}

/** Defuses our own tag names inside user content so stored text cannot close or open a block. */
export function neutralizeTags(text: string): string {
  return text.replace(/<(\/?)(memory|memory-profile|memory-guide|memory-private|handoff|directives|recalled|agenda)\b/gi, '&lt;$1$2');
}

// ---- handles ----

const LETTERS = 'abcdefghijklmnopqrstuvwxyz';

/** Short handles (`#a3`) for items, stable for the life of the map (one per logical session). */
export class HandleMap {
  readonly #byItem = new Map<string, string>();
  readonly #byHandle = new Map<string, string>();

  assign(itemId: string): string {
    const existing = this.#byItem.get(itemId);
    if (existing) return existing;
    const n = this.#byItem.size;
    // a1..a9, b1..b9, ... z9 (234 handles), then the cycle number is appended: a11, a21, ...
    const base = `${LETTERS[Math.floor(n / 9) % 26]}${(n % 9) + 1}`;
    const cycle = Math.floor(n / 234);
    const handle = `#${base}${cycle > 0 ? cycle : ''}`;
    this.#byItem.set(itemId, handle);
    this.#byHandle.set(handle, itemId);
    return handle;
  }

  /** `#a3` or `a3` back to the item id; undefined if the handle was never issued. */
  resolve(handle: string): string | undefined {
    return this.#byHandle.get(handle.startsWith('#') ? handle : `#${handle}`);
  }

  handleOf(itemId: string): string | undefined {
    return this.#byItem.get(itemId);
  }

  /** Item ids in handle order, for keeping the map across process restarts (the host persists it). */
  export(): string[] {
    return [...this.#byItem.keys()];
  }

  static from(itemIds: Iterable<string>): HandleMap {
    const m = new HandleMap();
    for (const id of itemIds) m.assign(id);
    return m;
  }
}

// ---- item lines ----

export interface LineContext {
  now: number;
  config: Pick<RetrieveConfig, 'timezone'>;
  includeReason?: boolean;
}

function tagsFor(item: ItemRow, isException: boolean, ctx: LineContext): string {
  const tz = ctx.config.timezone;
  const parts: string[] = [isException ? 'exception' : item.kind];
  switch (item.status) {
    case 'tentative':
    case 'contested':
      parts.push(item.status);
      break;
    case 'superseded':
      parts.push(item.valid_to_ts == null ? 'superseded' : `superseded until ${formatDate(item.valid_to_ts, ctx.now, tz)}`);
      break;
    default:
      break; // confirmed shows nothing; candidate and archived are never injected on their own
  }
  if (item.suppressed) parts.push('suppressed');
  if (item.kind === 'environment') parts.push('verify');
  if (item.kind === 'commitment') parts.push('open');
  if (item.kind === 'environment') {
    parts.push(`noted ${formatDate(item.updated_ts, ctx.now, tz)}`);
  } else if (item.valid_from_ts != null) {
    const d = formatDate(item.valid_from_ts, ctx.now, tz);
    parts.push(item.kind === 'event' || item.kind === 'commitment' ? d : `since ${d}`);
  }
  // `source:` marks non-user origin. An inferred item that is still tentative already says so.
  let source = '';
  if (item.source_type === 'subagent') source = ' | source: subagent';
  else if (item.source_type === 'assistant_inferred' && item.status !== 'tentative') source = ' | source: assistant';
  return `[${parts.join(', ')}${source}]`;
}

/** Lines of one entry (the item, its counterclaim if contested, then its exception children). */
export function renderEntryLines(entry: RecallEntry, handleOf: (itemId: string) => string, ctx: LineContext, depth = 0): string[] {
  const { item } = entry;
  const indent = '  '.repeat(depth);
  let line = `${indent}- ${handleOf(item.item_id)} ${tagsFor(item, depth > 0, ctx)} ${oneLine(item.gist)}`;
  if (entry.ruleToday) line += ` => today: ${oneLine(entry.ruleToday)}`;
  if (item.condition) line += ` | if: ${oneLine(item.condition)}`;
  if (ctx.includeReason && item.kind !== 'rule' && item.detail) {
    const detail = [...item.detail.replace(/\s+/g, ' ').trim()];
    const reason = oneLine(detail.slice(0, 160).join(''));
    if (reason) line += ` | reason: ${reason}${detail.length > 160 ? '…' : ''}`;
  }
  const lines = [line];
  if (entry.counterclaim) lines.push(`${indent}  - [counterclaim] ${oneLine(entry.counterclaim)}`);
  for (const child of entry.children) lines.push(...renderEntryLines(child, handleOf, ctx, depth + 1));
  return lines;
}

// ---- the block ----

export interface RenderInput {
  /** Unix seconds. */
  now: number;
  config: Pick<RetrieveConfig, 'timezone'>;
  handles: HandleMap;
  /** Show bounded supporting prose for hybrid turn recall. */
  includeReason?: boolean;
  /** Handoff card text (new sessions only). */
  handoff?: string | null;
  /** This session's staged directives, in the order given. */
  directives?: string[];
  recalled?: RecallResult | null;
  /** AG-2: ranked agenda lines for a turn that asks about time, with the block's own token budget. */
  agenda?: { lines: AgendaLine[]; budgetTokens: number } | null;
}

export interface RenderedBlock {
  text: string;
  /** Items shown in the recalled and private sections, in render order (children after their parent). */
  itemIds: string[];
  /** The subset shown in <memory-private>. */
  privateIds: string[];
  /** AG-2: timeline rows shown in <agenda> (schedule entries have no id), and the private subset. */
  agendaIds?: string[];
  agendaPrivateIds?: string[];
  tokens: number;
}

/**
 * AG-2: the guide line heading `<agenda>`; the static guide is untouched so untriggered turns stay byte-identical.
 * AG-3: rewritten to say that dates and ages are relative to the memory's now, in fewer tokens than before (36 vs 39),
 * because the guide counts against `budgets.agenda_tokens`.
 */
export const AGENDA_GUIDE = 'Dated timeline for this time question. Statuses are computed from the memory\'s now; dates and ages are relative to that now, not your own date.';
/** Appended to the guide line only when a private line is shown. */
export const AGENDA_PRIVATE_NOTE = " Private lines are the user's own: use only when they ask about their own plans.";

/** `<agenda>` with whole lines in rank order while the block fits its budget; null when no line fits. */
export function renderAgendaBlock(lines: readonly AgendaLine[], budgetTokens: number): { text: string; shown: AgendaLine[] } | null {
  const build = (shown: AgendaLine[]) => [
    '<agenda>',
    AGENDA_GUIDE + (shown.some((l) => l.private) ? AGENDA_PRIVATE_NOTE : ''),
    ...shown.map((l) => `- ${oneLine(l.text)}`),
    '</agenda>',
  ].join('\n');
  // Whole lines in rank order; a reserved line (an owner's private own-schedule row) is placed first when none of
  // the private lines made it in rank order, and the lines are then shown in rank order.
  const pick = (first?: AgendaLine): AgendaLine[] => {
    const chosen = new Set<AgendaLine>(first ? [first] : []);
    const order = () => lines.filter((l) => chosen.has(l));
    for (const line of lines) {
      if (chosen.has(line)) continue;
      chosen.add(line);
      if (estimateTokens(build(order())) > budgetTokens) chosen.delete(line);
    }
    return order();
  };
  let shown = pick();
  const reserved = shown.some((l) => l.private) ? undefined : lines.find((l) => l.reserve);
  if (reserved && estimateTokens(build([reserved])) <= budgetTokens) shown = pick(reserved);
  return shown.length ? { text: build(shown), shown } : null;
}

/** Renders `<memory now="…">` with `<handoff>`, `<directives>`, `<recalled>`; empty sections are left out. */
export function renderMemoryBlock(input: RenderInput): RenderedBlock {
  const ctx: LineContext = { now: input.now, config: input.config, includeReason: input.includeReason };
  const out: string[] = [`<memory now="${formatNow(input.now, input.config.timezone)}">`];
  const itemIds: string[] = [];
  if (input.handoff && input.handoff.trim()) {
    out.push('<handoff>', neutralizeTags(input.handoff.trim()), '</handoff>');
  }
  const directives = (input.directives ?? []).filter((d) => d.trim());
  if (directives.length > 0) {
    out.push('<directives>');
    for (const d of directives) out.push(`- this session: ${oneLine(d)}`);
    out.push('</directives>');
  }
  // Private items (06 §6.2) get their own section; a private exception under an open parent goes there alone.
  const open: RecallEntry[] = [];
  const priv: RecallEntry[] = [];
  for (const e of input.recalled?.entries ?? []) {
    if (e.item.visibility !== 'open') {
      priv.push(e);
      continue;
    }
    const kids = e.children.filter((c) => c.item.visibility === 'open');
    priv.push(...e.children.filter((c) => c.item.visibility !== 'open').map((c) => ({ ...c, children: [] })));
    open.push(kids.length === e.children.length ? e : { ...e, children: kids });
  }
  const privateIds: string[] = [];
  for (const [tag, list] of [['recalled', open], ['memory-private', priv]] as const) {
    if (!list.length) continue;
    out.push(`<${tag}>`);
    for (const e of list) {
      out.push(...renderEntryLines(e, (id) => input.handles.assign(id), ctx));
      const ids = [e.item.item_id, ...e.children.map((c) => c.item.item_id)];
      itemIds.push(...ids);
      if (tag === 'memory-private') privateIds.push(...ids);
    }
    out.push(`</${tag}>`);
  }
  // AG-2: only on a triggered turn with lines; otherwise nothing here changes the block.
  const agenda = input.agenda?.lines.length ? renderAgendaBlock(input.agenda.lines, input.agenda.budgetTokens) : null;
  if (agenda) out.push(agenda.text);
  out.push('</memory>');
  const text = out.join('\n');
  if (!agenda) return { text, itemIds, privateIds, tokens: estimateTokens(text) };
  const agendaIds = agenda.shown.flatMap((l) => (l.item_id ? [l.item_id] : []));
  const agendaPrivateIds = agenda.shown.flatMap((l) => (l.item_id && l.private ? [l.item_id] : []));
  return { text, itemIds, privateIds, agendaIds, agendaPrivateIds, tokens: estimateTokens(text) };
}

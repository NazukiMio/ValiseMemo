import {
  correctionDuration, detectExperienceRemember, exactQuote, experienceControl, EXPERIENCE_PARTITION,
  forgetRequested, markExperienceControl, negativeCorrectionRequested, physicalForgetConfirmed, physicalForgetRequested, shortCorrectionRequested, DELETE_ASKED,
} from '../capture/experience.ts';
import { redact } from '../capture/redact.ts';
import { detectDirective } from '../capture/directives.ts';
import { PROFILE_DIRTY } from '../compile/profile.ts';
import { secrecyRequested } from '../compile/faithful.ts';
import { archiveLookup, type ArchiveHit } from '../retrieve/archive.ts';
import { resolveConfig, type RetrieveConfig } from '../retrieve/config.ts';
import { experiencePersonalTask, experiencePriorUserText } from '../retrieve/experience-policy.ts';
import { type HandleMap, oneLine } from '../retrieve/render.ts';
import { analyze, topicMatch } from '../retrieve/tokenize.ts';
import { type Db, newId, setFlag, truncateWal, tx } from '../store/db.ts';
import { createHash } from 'node:crypto';
import { experienceHasMarkedSource, experienceRecordPrivacy, experienceVisibleRecordText, invalidateExperienceInjections, invalidateExperienceProfiles, isExperienceForgotten } from '../store/experience.ts';
import type { ForgetResult } from '../store/forget.ts';
import { addEvidence, aliasesOf, createItem, getItem, GIST_MAX_RAW_CHARS, gistFits, feedsPrivacy, isAgenda, isInjectable, PENDING_REWRITE, setStatus, supersede, updateItem, type CreateItemInput, type ItemRow, type Kind } from '../store/items.ts';
import { getRecord, type RecordRow } from '../store/records.ts';
import { executeForget, previewForget, type ForgetPreview } from './forget.ts';
import { applyLogicalForget, experienceLineage, lineageSources } from './experience-forget.ts';
import { canRead } from '../iam/policy.ts';
import { MAIN } from '../iam/builtin.ts';

/** Trusted host context. Never use model/tool arguments to populate these fields. */
export interface ExperienceAccess {
  authorized: boolean;
  /** C5, from the resolved preset: simple turns every forget into the delete flow (preview, then "确认删除"). */
  forgetMode?: 'keepsake' | 'simple';
  session_id: string;
  record_id: string;
  handles?: HandleMap;
  profileItemIds?: readonly string[];
  /** Frozen IDs that actually went out on the preceding user turn, when established by the host. */
  previousProfileItemIds?: readonly string[];
  previousUserRecordId?: string;
  /** Actual outgoing requests, if the host can distinguish them from unsent prepares. */
  injectionIds?: readonly string[];
  scopes?: readonly string[];
  /** Historical sessions authorized for raw record access, in addition to the active session. */
  archiveSessionIds?: readonly string[];
  config?: Partial<RetrieveConfig>;
}

export interface ExperienceDirective {
  item_id: string;
  text: string;
  condition: string | null;
  record_id: string;
  session_id: string;
}

export interface ExperienceRememberInput {
  evidence: string;
  memory: string;
  kind?: Kind;
}

export type ExperienceRememberResult =
  | { status: 'remembered'; item_id: string; directive: ExperienceDirective }
  | { status: 'clarify' | 'denied' };

export interface ExperienceCorrectionInput {
  target?: string;
  mode: 'long_term' | 'temporary' | 'ambiguous';
  evidence: string;
  replacement?: string;
  condition?: string;
}

export type ExperienceCorrectionResult =
  | { status: 'corrected'; item_id: string; superseded_id: string; directive: ExperienceDirective }
  | { status: 'temporary'; directive: ExperienceDirective }
  | { status: 'retracted'; item_id: string }
  | { status: 'clarify' | 'denied' };

export interface ExperienceLookupInput {
  handle?: string;
  query?: string;
  time_range?: { from?: number; to?: number };
  limit?: number;
  max_chars?: number;
}

export interface ExperienceForgetInput {
  target?: string;
  evidence: string;
  mode?: 'logical' | 'preview' | 'confirm';
  confirmation_id?: string;
}

export interface ExperienceForgetImpact {
  records: number;
  items: number;
  otherItems: number;
  queuedItems: number;
}

export type ExperienceForgetResult =
  | { status: 'forgotten'; mode: 'logical'; result: { suppressedItems: number; maskedRecords: number } }
  | { status: 'forgotten'; mode: 'physical'; result: ForgetResult }
  | { status: 'confirm_required'; confirmation_id: string; impact: ExperienceForgetImpact }
  | { status: 'clarify' | 'denied' };

interface LiveAccess {
  record: RecordRow;
  config: RetrieveConfig;
  scopes: Set<string>;
  sessions: Set<string>;
  personal: ReturnType<typeof experiencePersonalTask>;
}

function liveAccess(db: Db, access: ExperienceAccess): LiveAccess | null {
  if (access.authorized !== true) return null;
  const record = db.prepare(`SELECT r.* FROM records r JOIN sessions s USING (session_id)
    WHERE r.session_id = ? AND r.role = 'user' AND r.source = 'user' AND s.end_ts IS NULL
    ORDER BY r.tick DESC, r.rowid DESC LIMIT 1`).get(access.session_id) as RecordRow | undefined;
  if (!record || record.record_id !== access.record_id) return null;
  return {
    record,
    config: resolveConfig(access.config),
    scopes: new Set(['global', ...access.scopes ?? []]),
    sessions: new Set([access.session_id, ...access.archiveSessionIds ?? []]),
    personal: experiencePersonalTask(record.content, experiencePriorUserText(db, record.tick, {
      authorized: true, modelLocation: access.config?.model_location ?? 'cloud',
      sessionId: access.session_id, previousUserRecordId: access.previousUserRecordId,
    })),
  };
}

function normalize(text: string): string {
  return text.normalize('NFKC').toLowerCase().trim();
}

function includesTopic(text: string, term: string): boolean {
  if (/^[a-z0-9]+$/u.test(term)) return (text.match(/[a-z0-9]+/gu)?.includes(term) ?? false);
  return text.includes(term);
}

function matchesTopic(text: string, item: ItemRow, config: RetrieveConfig): boolean {
  const query = normalize(text);
  const itemText = [item.gist, item.condition].filter(Boolean).join(' ');
  const aliases = aliasesOf(item);
  return (query.length >= 2 && [item.gist, ...aliases].some((anchor) => {
    const term = normalize(anchor);
    return [...term].length >= 2 && (includesTopic(query, term) || includesTopic(term, query));
  })) || topicMatch(analyze(query), analyze(itemText), config.use_relevance_threshold, aliases.map(analyze));
}

function pendingRewrite(db: Db, itemId: string): boolean {
  return !!db.prepare('SELECT 1 FROM rewrite_queue WHERE item_id = ?').get(itemId);
}

function canAccessItem(db: Db, live: LiveAccess, item: ItemRow): boolean {
  if (!live.scopes.has(item.scope) || item.suppressed || pendingRewrite(db, item.item_id) || isExperienceForgotten(db, item.item_id)) return false;
  // The read decision is main's policy on the lookup surface (iam/builtin.ts): open items unless their evidence is
  // marked; a protected item only on a local route with a proved owner task on its topic.
  const markedSource = experienceHasMarkedSource(db, item.item_id);
  const local = live.config.model_location === 'local';
  const proved = live.personal.authorized;
  const protectedItem = item.visibility === 'private' || markedSource;
  return canRead(MAIN, item, {
    surface: 'lookup', markedSource, local, ownerProof: proved ? 'proved' : 'unproved',
    topical: protectedItem && local && proved && matchesTopic(live.personal.topic, item, live.config),
  });
}

function canCorrectItem(db: Db, live: LiveAccess, item: ItemRow): boolean {
  return live.scopes.has(item.scope) && !item.suppressed && item.visibility !== 'sealed' && !pendingRewrite(db, item.item_id) &&
    !isExperienceForgotten(db, item.item_id) && (!experienceHasMarkedSource(db, item.item_id) || live.config.model_location === 'local');
}

function currentItem(item: ItemRow, now: number): boolean {
  return isInjectable(item.status) && (item.valid_from_ts === null || item.valid_from_ts <= now) &&
    (item.valid_to_ts === null || item.valid_to_ts > now);
}

function previousInjectedIds(db: Db, access: ExperienceAccess, live: LiveAccess): { dynamic: Set<string>; profile: Set<string> } {
  const explicit = new Set(access.injectionIds ?? []);
  const rows = db.prepare(`SELECT i.injection_id, i.item_ids, i.snapshot_id FROM injections i
    WHERE i.session_id = ? AND i.record_id = (
      SELECT record_id FROM records WHERE session_id = ? AND source = 'user' AND tick < ?
      ORDER BY tick DESC, rowid DESC LIMIT 1
    )`).all(access.session_id, access.session_id, live.record.tick) as { injection_id: string; item_ids: string; snapshot_id: string | null }[];
  const dynamic = new Set<string>();
  const profile = new Set<string>();
  for (const row of rows) {
    if (!explicit.has(row.injection_id)) continue;
    // AG-2: timeline rows shown in <agenda> are not correction targets (correcting them is an open AG-3 question).
    for (const entry of JSON.parse(row.item_ids) as { item_id: string; agenda?: true }[]) if (!entry.agenda) dynamic.add(entry.item_id);
    for (const id of access.previousProfileItemIds ?? []) profile.add(id);
    if (row.snapshot_id) {
      const snapshot = db.prepare('SELECT item_ids FROM profile_snapshots WHERE snapshot_id = ?').get(row.snapshot_id) as { item_ids: string } | undefined;
      if (snapshot) for (const id of JSON.parse(snapshot.item_ids) as string[]) profile.add(id);
    }
  }
  return { dynamic, profile };
}

function targetText(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 480) return null;
  const text = redact(value.trim()).text;
  return text && [...text].length <= 120 ? text : null;
}

function resolveTarget(items: ItemRow[], target: string, evidence: string, access: ExperienceAccess, live: LiveAccess): ItemRow | null {
  const direct = access.handles?.resolve(target);
  if (direct && new RegExp(`(?:#|(?:^|[^A-Za-z0-9]))${target.replace(/^#/, '')}(?![A-Za-z0-9])`, 'iu').test(evidence)) {
    return items.find((item) => item.item_id === direct) ?? null;
  }
  if (target.startsWith('#') && !direct) return null;
  if (!direct && !includesTopic(normalize(evidence), normalize(target))) return null;
  const hits = items.filter((item) => matchesTopic(direct ? evidence : target, item, live.config));
  return hits.length === 1 && (!direct || hits[0]!.item_id === direct) ? hits[0]! : null;
}

function directive(itemId: string, gist: string, condition: string | null, record: RecordRow): ExperienceDirective {
  return { item_id: itemId, text: oneLine(gist), condition: condition === null ? null : oneLine(condition), record_id: record.record_id, session_id: record.session_id };
}

const COLOR_VALUE = /^[浅深墨亮暗淡藏靛玫瑰奶土橘酒天宝湖海军咖啡亚麻]*[红橙黄绿青蓝紫黑白灰棕褐粉米银金]色$|^#[0-9a-f]{3,8}$/iu;
const DEFAULT_VALUE = /(?:默认(?:都)?(?:使用|选用|用|为)|优先(?:使用|选用|用)|统一(?:使用|选用|用))\s*(?<value>[\p{Script=Han}]{1,12}?色|#[0-9a-f]{3,8})(?=标注|标记|突出|高亮|强调|作为|表示|作|[，,。！？；;\s]|$)/giu;
const WEEKDAY_VALUE = /^(?:星期|礼拜|周)[一二三四五六日天](?<part>早上|上午|中午|下午|晚上|傍晚)?$/u;

function splicePriorValue(gist: string, replacement: string): string | null {
  if (COLOR_VALUE.test(replacement)) {
    const matches = [...gist.matchAll(DEFAULT_VALUE)].filter((match) => COLOR_VALUE.test(match.groups?.value ?? ''));
    if (matches.length === 1) {
      const match = matches[0]!;
      const value = match.groups!.value!;
      const start = match.index + match[0].lastIndexOf(value);
      return gist.slice(0, start) + replacement + gist.slice(start + value.length);
    }
  }
  const nextDay = WEEKDAY_VALUE.exec(replacement);
  if (nextDay) {
    const days = [...gist.matchAll(/(?:星期|礼拜|周)[一二三四五六日天](?<part>早上|上午|中午|下午|晚上|傍晚)?/gu)];
    if (days.length === 1) {
      const old = days[0]!;
      const part = nextDay.groups?.part ? '' : (old.groups?.part ?? '');
      return gist.slice(0, old.index) + replacement + part + gist.slice(old.index + old[0].length);
    }
  }
  return null;
}

/** Preserve the subject when the assistant selected a bare new value from a full correction. */
function correctedGist(replacement: string, evidence: string, previous: ItemRow, target: string, config: RetrieveConfig, short: boolean): string {
  const preserved = short && splicePriorValue(previous.gist, replacement);
  if (preserved && gistFits(preserved)) return preserved;
  const name = normalize(target);
  const named = (phrase: string) => (!!name && name[0] !== '#' && includesTopic(normalize(phrase), name)) || matchesTopic(phrase, previous, config);
  if (named(replacement)) return replacement;
  const containingClause = evidence.split(/[，,。！？；;\n]/u)
    .find((part) => part.includes(replacement) && gistFits(part.trim()) && named(part));
  if (containingClause) return containingClause.trim();
  const alias = aliasesOf(previous).find((word) => normalize(word) !== normalize(previous.gist));
  const label = previous.gist.split(/(?:固定|通常|原先|原来|每(?:天|周)|(?:周|星期)[一二三四五六日天]|(?:早上|上午|下午|晚上)\d|\b(?:every|at|on)\b)/iu)[0]?.trim();
  const subject = alias ?? (label && label !== previous.gist && [...label].length >= 2 ? label : undefined);
  const qualified = subject ? `${subject}: ${replacement}` : replacement;
  return gistFits(qualified) ? qualified : replacement;
}

function referencesOldValue(evidence: string, replacement: string): boolean {
  const spans = evidence.split(/[，,。！？；;\n]/u).filter((part) => part.includes(replacement));
  return spans.length > 0 && spans.every((part) => /(?:不是|原来(?:的|是)?|之前(?:的|是)?|原先(?:的|是)?|以前(?:的|是)?|旧值(?:是)?|\b(?:not|used to be|previously|formerly))\s*$/iu.test(part.slice(0, part.indexOf(replacement))));
}

const REMEMBER_KINDS = new Set<Kind>(['fact', 'preference', 'directive', 'boundary', 'procedure', 'style', 'environment', 'pointer']);

export function rememberExperience(db: Db, access: ExperienceAccess, input: ExperienceRememberInput): ExperienceRememberResult {
  return tx(db, () => {
    const live = liveAccess(db, access);
    if (!live) return { status: 'denied' };
    const command = detectExperienceRemember(live.record.content);
    const evidence = command && exactQuote(live.record.content, input?.evidence);
    const memory = command && exactQuote(command.memory, input?.memory, GIST_MAX_RAW_CHARS);
    if (!command || !evidence || !memory || memory !== command.memory || !gistFits(memory) || !evidence.includes(command.memory)) return { status: 'clarify' };
    const kind = input.kind ?? (detectDirective(memory) ? 'directive' : 'fact');
    if (!REMEMBER_KINDS.has(kind)) return { status: 'clarify' };
    // One explicitly accepted source can be processed by the ordinary-turn shortcut and the model tool.
    const existing = db.prepare(`SELECT i.* FROM items i JOIN item_evidence e USING (item_id)
      WHERE e.record_id = ? AND e.relation = 'origin' AND i.source_type = 'user_confirmed' AND i.gist = ?
        AND i.item_id NOT IN (SELECT item_id FROM experience_forgotten_items) LIMIT 1`).get(live.record.record_id, memory) as ItemRow | undefined;
    const visibility = command.private || live.record.sensitivity === 'sensitive' || secrecyRequested([live.record.content]) ? 'private' : 'open';
    const item = existing ?? createItem(db, { partition: EXPERIENCE_PARTITION, kind, gist: memory,
      source_type: 'user_confirmed', status: 'confirmed', importance: 3, visibility, valid_from_ts: live.record.ts,
      evidence: [live.record.record_id] }, 'user');
    if (!existing) {
      db.prepare('UPDATE item_evidence SET quote = ? WHERE item_id = ? AND record_id = ?').run(memory, item.item_id, live.record.record_id);
      markExperienceControl(db, live.record, 'remembered', command.evidence);
      setFlag(db, PROFILE_DIRTY, '1');
    }
    return { status: 'remembered', item_id: item.item_id, directive: directive(item.item_id, item.gist, null, live.record) };
  });
}

function matchesNegativeValue(evidence: string, candidate: ItemRow): boolean {
  const value = /(?:不是|不在|不是在|not(?: on| at)?)\s*([^，,。！？!?；;]+)/iu.exec(evidence)?.[1] ??
    /([^，,。！？!?；;]+?)(?:那(?:条|个)|记(?:错|岔))/u.exec(evidence)?.[1];
  return !!value && includesTopic(normalize(candidate.gist), normalize(value.trim()));
}

function correctionTarget(db: Db, access: ExperienceAccess, live: LiveAccess, evidence: string, target: string | null): ItemRow | null {
  const sent = previousInjectedIds(db, access, live);
  const byId = new Map<string, ItemRow>();
  for (const id of new Set([...sent.dynamic, ...sent.profile])) {
    const item = getItem(db, id);
    if (item && item.partition !== 'self' && item.kind !== 'persona' && currentItem(item, live.record.ts) && canCorrectItem(db, live, item)) {
      byId.set(id, item);
    }
  }
  const items = [...byId.values()];
  const grounded = target ? resolveTarget(items, target, evidence, access, live) : null;
  if (grounded || !shortCorrectionRequested(live.record.content)) return grounded;
  const namedId = target && access.handles?.resolve(target);
  if (target?.startsWith('#') && !namedId) return null;
  const prominent = items.filter((item) => sent.dynamic.has(item.item_id));
  const choice = prominent.length ? prominent : items;
  const negated = choice.filter((item) => matchesNegativeValue(evidence, item));
  const eligible = negated.length ? negated : choice;
  const unique = eligible.length === 1 ? eligible[0] : undefined;
  if (!unique || (namedId && unique.item_id !== namedId) || (target && !namedId && !matchesTopic(target, unique, live.config))) return null;
  return unique;
}

export function correctExperience(db: Db, access: ExperienceAccess, input: ExperienceCorrectionInput): ExperienceCorrectionResult {
  return tx(db, () => {
    const live = liveAccess(db, access);
    if (!live || (live.config.privacy_mode === 'strict' && live.config.model_location === 'cloud' && live.record.sensitivity === 'sensitive')) {
      return { status: 'denied' };
    }
    const evidence = exactQuote(live.record.content, input?.evidence);
    const target = targetText(input?.target);
    if (!evidence || input.mode === 'ambiguous') return { status: 'clarify' };
    const duration = correctionDuration(live.record.content, evidence);
    const short = shortCorrectionRequested(live.record.content);
    const mode = short && duration === 'enduring' && input.mode === 'temporary' ? 'long_term' : input.mode;
    if ((mode === 'temporary' && duration !== 'temporary') || (mode === 'long_term' && duration !== 'enduring') ||
      !['temporary', 'long_term'].includes(mode)) return { status: 'clarify' };
    const replacement = exactQuote(evidence, input.replacement, GIST_MAX_RAW_CHARS);
    const condition = input.condition == null ? null : exactQuote(evidence, input.condition, 400);
    if ((input.replacement != null && (!replacement || !gistFits(replacement))) || (replacement && referencesOldValue(evidence, replacement)) ||
      (input.condition != null && !condition && !short)) return { status: 'clarify' };
    const previous = correctionTarget(db, access, live, evidence, target);
    if (!previous) return { status: 'clarify' };
    if (!replacement) {
      if (mode !== 'long_term' || !negativeCorrectionRequested(live.record.content, evidence) || !matchesNegativeValue(evidence, previous)) {
        return { status: 'clarify' };
      }
      setStatus(db, previous.item_id, 'archived', 'user', previous.version);
      markExperienceControl(db, live.record, 'corrected', evidence);
      invalidateExperienceInjections(db, [previous.item_id]);
      invalidateExperienceProfiles(db);
      setFlag(db, PROFILE_DIRTY, '1');
      return { status: 'retracted', item_id: previous.item_id };
    }
    if (normalize(replacement) === normalize(previous.gist)) return { status: 'clarify' };
    const effectiveCondition = condition ?? previous.condition;
    const gist = correctedGist(replacement, evidence, previous, target ?? '', live.config, short);
    if (mode === 'temporary') {
      markExperienceControl(db, live.record, 'temporary', evidence);
      return { status: 'temporary', directive: directive(previous.item_id, gist, effectiveCondition, live.record) };
    }
    const privateUpdate = secrecyRequested([live.record.content]);
    if (privateUpdate && previous.visibility === 'open') updateItem(db, previous.item_id, previous.version, { visibility: 'private' }, 'user');
    const aliases = aliasesOf(previous).filter((word) => normalize(word) !== normalize(previous.gist));
    const created = supersede(db, previous.item_id, {
      partition: EXPERIENCE_PARTITION, kind: previous.kind, gist, status: 'confirmed', source_type: 'user_confirmed',
      scope: previous.scope, condition: effectiveCondition ?? undefined, importance: previous.importance as CreateItemInput['importance'],
      visibility: privateUpdate ? 'private' : previous.visibility, aliases, parent_id: previous.parent_id ?? undefined,
      locked: previous.locked === 1, evidence: [live.record.record_id],
    }, 'user', live.record.ts);
    db.prepare('UPDATE item_evidence SET quote = ? WHERE item_id = ? AND record_id = ?').run(evidence, created.item_id, live.record.record_id);
    if ((!condition && previous.condition) || aliases.length || (gist !== replacement && !evidence.includes(gist))) {
      const lineage = db.prepare('SELECT record_id FROM item_evidence WHERE item_id = ?').all(previous.item_id) as { record_id: string }[];
      for (const e of lineage) if (e.record_id !== live.record.record_id) addEvidence(db, created.item_id, e.record_id, 'context', 'user');
    }
    markExperienceControl(db, live.record, 'corrected', evidence);
    invalidateExperienceInjections(db, [previous.item_id]);
    invalidateExperienceProfiles(db);
    setFlag(db, PROFILE_DIRTY, '1');
    return { status: 'corrected', item_id: created.item_id, superseded_id: previous.item_id,
      directive: directive(created.item_id, created.gist, created.condition, live.record) };
  });
}

/** Corrections to a frozen profile appear in the dynamic request for the rest of this logical session. */
export function experienceCorrectionDirectives(db: Db, access: ExperienceAccess): ExperienceDirective[] {
  return tx(db, () => {
    const live = liveAccess(db, access);
    if (!live || !access.profileItemIds?.length) return [];
    const rows = db.prepare(`WITH RECURSIVE corrected(id, record_id) AS (
      SELECT value, NULL FROM json_each(?) UNION
      SELECT i.item_id, r.record_id FROM corrected c JOIN items i ON i.supersedes_id = c.id
        JOIN item_evidence e ON e.item_id = i.item_id AND e.relation = 'origin' JOIN records r ON r.record_id = e.record_id
        WHERE i.source_type = 'user_confirmed' AND r.session_id = ? AND r.source = 'user' AND r.tick <= ?
          AND json_extract(r.meta, '$.experience_control') = 'corrected'
    ) SELECT id, record_id FROM corrected WHERE record_id IS NOT NULL`).all(JSON.stringify(access.profileItemIds), live.record.session_id, live.record.tick) as { id: string; record_id: string }[];
    return rows.flatMap((row) => {
      const item = getItem(db, row.id);
      const record = getRecord(db, row.record_id);
      return item && record && currentItem(item, live.record.ts) && canAccessItem(db, live, item) ? [directive(item.item_id, item.gist, item.condition, record)] : [];
    });
  });
}

function rawTime(value: unknown): value is number | undefined {
  return value === undefined || (typeof value === 'number' && Number.isSafeInteger(value));
}

export function lookupExperience(db: Db, access: ExperienceAccess, input: ExperienceLookupInput): ArchiveHit[] {
  return tx(db, () => {
    const live = liveAccess(db, access);
    if (!live || !input) return [];
    const query = typeof input.query === 'string' ? redact(input.query.trim()).text : '';
    if ([...query].length > 300) return [];
    const { from, to } = input.time_range ?? {};
    if (!rawTime(from) || !rawTime(to) || (from !== undefined && to !== undefined && from > to)) return [];
    if (!input.handle && !query && from === undefined && to === undefined) return [];
    const limit = input.limit ?? 10;
    const max_chars = input.max_chars ?? 400;
    if (!Number.isInteger(limit) || limit < 1 || limit > 20 || !Number.isInteger(max_chars) || max_chars < 1 || max_chars > 1200) return [];
    let recordIds: Set<string> | undefined;
    let anchors: Map<string, string> | undefined;
    if (input.handle !== undefined) {
      const handle = targetText(input.handle);
      const id = handle && access.handles?.resolve(handle);
      const item = id ? getItem(db, id) : undefined;
      if (!item || item.status === 'candidate' || item.gist === PENDING_REWRITE || !canAccessItem(db, live, item)) return [];
      const evidence = db.prepare(`SELECT record_id, quote FROM item_evidence WHERE item_id = ? AND relation IN ('origin','supports','contradicts')`).all(item.item_id) as { record_id: string; quote: string | null }[];
      recordIds = new Set(evidence.map((row) => row.record_id));
      anchors = new Map(evidence.map((row) => [row.record_id, row.quote ?? item.gist]));
    }
    const itemRows = db.prepare('SELECT i.* FROM item_evidence e JOIN items i USING (item_id) WHERE e.record_id = ?');
    return archiveLookup(db, query, {
      time_range: input.time_range, limit, max_chars,
      access: {
        recordIds, anchors,
        visibleText: (record) => experienceVisibleRecordText(db, record),
        canRead(record) {
          if (!live.sessions.has(record.session_id) || (record.source !== 'user' && record.source !== 'assistant' && !record.source.startsWith('tool:'))) return false;
          if (experienceControl(record)?.kind === 'forget') return false;
          const protectedSource = experienceRecordPrivacy(db, record);
          if (protectedSource === 'sealed') return false;
          if (protectedSource === 'private' && (live.config.model_location !== 'local' || !live.personal.authorized ||
            (!input.handle && (!query || !includesTopic(normalize(live.personal.topic), normalize(query)))))) return false;
          if (secrecyRequested([experienceVisibleRecordText(db, record)]) &&
            (live.config.model_location !== 'local' || !live.personal.authorized || (!input.handle && (!query || !includesTopic(normalize(live.personal.topic), normalize(query)))))) return false;
          return (itemRows.all(record.record_id) as unknown as ItemRow[])
            .filter((item) => !isExperienceForgotten(db, item.item_id) && feedsPrivacy(item))
            .every((item) => item.status !== 'candidate' && canAccessItem(db, live, item));
        },
      },
    });
  });
}

interface ForgetConfirmation {
  item_ids: string;
  impact_hash: string;
  request_tick: number;
}

function summarizeImpact(preview: ForgetPreview, itemIds: readonly string[]): ExperienceForgetImpact {
  return { records: preview.result.records, items: preview.result.itemsDeleted,
    otherItems: preview.deleted.filter((item) => !itemIds.includes(item.item_id)).length,
    queuedItems: preview.result.itemsQueuedForRewrite + preview.result.itemsQueuedForUser };
}

function physicalImpact(db: Db, itemIds: string[], scopes: ReadonlySet<string>) {
  const sources = lineageSources(db, itemIds);
  const preview = previewForget(db, { type: 'items', itemIds });
  const affected = [...preview.deleted, ...preview.queuedForRewrite, ...preview.queuedForUser];
  if (!preview.matched || affected.some((item) => !scopes.has(getItem(db, item.item_id)?.scope ?? ''))) return null;
  const impact = summarizeImpact(preview, itemIds);
  const fingerprint = createHash('sha256').update(JSON.stringify({
    target: itemIds.map((id) => [id, getItem(db, id)?.version]),
    sources: sources.map((s) => [s.item_id, s.record_id]),
    affected: affected.map((item) => [item.item_id, getItem(db, item.item_id)?.version]).sort(), impact,
  })).digest('hex');
  return { impact, fingerprint };
}

function confirmPhysicalForget(db: Db, live: LiveAccess, confirmationId: string | undefined, evidence: string): ExperienceForgetResult {
  if (!confirmationId || !physicalForgetConfirmed(live.record.content, evidence)) return { status: 'clarify' };
  const confirmation = db.prepare(`SELECT item_ids, impact_hash, request_tick FROM experience_forget_confirmations
    WHERE confirmation_id = ? AND session_id = ?`).get(confirmationId, live.record.session_id) as ForgetConfirmation | undefined;
  if (!confirmation || live.record.tick !== confirmation.request_tick + 1) return { status: 'clarify' };
  const itemIds = JSON.parse(confirmation.item_ids) as string[];
  if (lineageSources(db, itemIds).some((row) => !live.sessions.has(row.session_id))) return { status: 'denied' };
  const impact = physicalImpact(db, itemIds, live.scopes);
  if (!impact || impact.fingerprint !== confirmation.impact_hash) return { status: 'clarify' };
  markExperienceControl(db, live.record, 'forget', evidence);
  db.prepare('DELETE FROM experience_forget_confirmations WHERE confirmation_id = ?').run(confirmationId);
  return { status: 'forgotten', mode: 'physical', result: executeForget(db, { type: 'items', itemIds }) };
}

export function forgetExperience(db: Db, access: ExperienceAccess, input: ExperienceForgetInput): ExperienceForgetResult {
  const outcome = tx(db, (): ExperienceForgetResult => {
    const live = liveAccess(db, access);
    if (!live) return { status: 'denied' };
    const evidence = exactQuote(live.record.content, input?.evidence);
    if (!evidence) return { status: 'clarify' };
    if (input.mode === 'confirm') return confirmPhysicalForget(db, live, input.confirmation_id, evidence);
    const target = targetText(input.target);
    if (!target || !forgetRequested(live.record.content, evidence)) return { status: 'clarify' };
    if (input.mode !== undefined && input.mode !== 'logical' && input.mode !== 'preview') return { status: 'clarify' };
    // C5: "删除" / "删掉" / "delete" in a forget request means delete for good, as on Claude Code (preview, then "确认删除").
    const deleteIn = (text: string) => physicalForgetRequested(live.record.content, text) || DELETE_ASKED.test(text);
    const deleteWords = deleteIn(live.record.content);
    if ((deleteWords || input.mode === 'preview') && !deleteIn(evidence)) return { status: 'clarify' };
    const physical = deleteWords || access.forgetMode === 'simple';
    const rows = db.prepare('SELECT * FROM items').all() as unknown as ItemRow[];
    // The owner's erase request can select a private memory without returning its private value to their model.
    const permitted = rows.filter((item) => live.scopes.has(item.scope) && (physical || !isExperienceForgotten(db, item.item_id)));
    const active = permitted.filter((item) => currentItem(item, live.record.ts));
    const historical = permitted.filter((item) => item.status === 'archived' || item.status === 'superseded');
    const direct = access.handles?.resolve(target);
    // AG-1: the target resolves among memory rows as before (agenda rows must not make it ambiguous); a topic
    // forget also takes every current agenda entry on that topic.
    const memory = (list: ItemRow[]) => list.filter((item) => !isAgenda(item));
    const matched = (direct ? resolveTarget(permitted, target, evidence, access, live) :
      resolveTarget(memory(active), target, evidence, access, live) ?? resolveTarget(memory(historical), target, evidence, access, live));
    const agendaHits = direct || !includesTopic(normalize(evidence), normalize(target)) ? []
      : active.filter((item) => isAgenda(item) && matchesTopic(target, item, live.config));
    if (!matched && !agendaHits.length) return { status: 'clarify' };
    // A memory item forgotten by handle or topic also takes the current agenda rows that cite its source records
    // (origin or supports), so the timeline copy of the same sentence does not stay behind.
    const memoryLineage = matched ? experienceLineage(db, matched.item_id) : [];
    const citing = new Set((db.prepare(`SELECT DISTINCT e2.item_id FROM item_evidence e1 JOIN item_evidence e2 ON e2.record_id = e1.record_id
      WHERE e1.item_id IN (SELECT value FROM json_each(?)) AND e1.relation IN ('origin', 'supports') AND e2.relation IN ('origin', 'supports')`)
      .all(JSON.stringify(memoryLineage.map((item) => item.item_id))) as { item_id: string }[]).map((row) => row.item_id));
    const sameSource = active.filter((item) => isAgenda(item) && citing.has(item.item_id));
    const lineage = [...new Map([...memoryLineage, ...[...agendaHits, ...sameSource].flatMap((hit) => experienceLineage(db, hit.item_id))]
      .map((item) => [item.item_id, item])).values()];
    const itemIds = lineage.map((item) => item.item_id);
    const sources = lineageSources(db, itemIds);
    if (lineage.some((item) => !live.scopes.has(item.scope)) || sources.some((row) => !live.sessions.has(row.session_id))) return { status: 'denied' };
    markExperienceControl(db, live.record, 'forget', evidence);
    if (physical) {
      const repair = physicalImpact(db, itemIds, live.scopes);
      if (!repair) return { status: 'denied' };
      const id = newId('forget');
      db.prepare('DELETE FROM experience_forget_confirmations WHERE session_id = ?').run(live.record.session_id);
      db.prepare(`INSERT INTO experience_forget_confirmations (confirmation_id, session_id, item_ids, impact_hash, request_tick)
        VALUES (?, ?, ?, ?, ?)`).run(id, live.record.session_id, JSON.stringify(itemIds), repair.fingerprint, live.record.tick);
      return { status: 'confirm_required', confirmation_id: id, impact: repair.impact };
    }
    return { status: 'forgotten', mode: 'logical', result: applyLogicalForget(db, lineage, sources) };
  });
  if (outcome.status === 'forgotten' && outcome.mode === 'physical') outcome.result.walResidue = !truncateWal(db);
  return outcome;
}

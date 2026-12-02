import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync, fsyncSync, mkdtempSync, openSync, readFileSync, readdirSync, renameSync, rmdirSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { occursOn, requireIsoDate, requireScheduleDay, requireScheduleTime, type ScheduleDay } from './dates.ts';

const HEADERS = {
  Recurring: '| ID | Arrangement | Day | Time | From | Through | Receipt |',
  'Date overrides': '| ID | Original date | Date | Time | Status | Receipt |',
  History: '| At | Record | Receipt | Operation | ID | Original date | Before | After |',
  'Dated events': '| ID | Arrangement | Date | Time | Receipt |',
};
type Section = keyof typeof HEADERS;
type Line<T> = { value: T; index: number };

export interface Recurring {
  id: string;
  title: string;
  day: ScheduleDay;
  time: string;
  from: string;
  through: string;
  receipt: string;
}

export interface DateOverride {
  id: string;
  originalDate: string;
  date: string;
  time: string;
  status: 'scheduled' | 'cancelled';
  receipt: string;
}

export interface DatedEvent {
  id: string;
  title: string;
  date: string;
  time: string;
  receipt: string;
}

export interface ScheduleHistory {
  at: number;
  recordId: string;
  receipt: string;
  action: 'set_recurring' | 'set_override' | 'add_event';
  id: string;
  originalDate: string;
  before: string;
  after: string;
}

export interface ScheduleFile {
  original: string | null;
  revision: string;
  lines: string[];
  newline: string;
  ends: Record<Section, number>;
  recurring: Line<Recurring>[];
  overrides: Line<DateOverride>[];
  events: Line<DatedEvent>[];
  history: Line<ScheduleHistory>[];
  issues: { line: number; message: string }[];
}

function renderSection(section: Section): string {
  const header = HEADERS[section];
  return `## ${section}\n\n${header}\n${header.replace(/[^|]+/g, ' --- ')}`;
}

const REQUIRED_SECTIONS = ['Recurring', 'Date overrides', 'History'] as const;
const TEMPLATE = `# Schedule

Edit the tables directly. Use a 24-hour clock and ISO dates (YYYY-MM-DD). Blank date bounds are open.
An override applies only to its original date. Append new recurring rows only for non-overlapping periods.

${REQUIRED_SECTIONS.map(renderSection).join('\n\n')}
`;

const read = (path: string): string | null => {
  try {
    return readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
};

export function digest(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

export function arrangementKey(title: string): string {
  return title.normalize('NFKC').toLowerCase().replace(/\s+/gu, '');
}

export function cleanCell(value: string, maxLength = 120): string {
  if (typeof value !== 'string' || !value.trim() || value.length > maxLength || /[|\n\r\u0000-\u001f]/u.test(value)) {
    throw new Error('Expected a nonempty one-line table cell without |');
  }
  return value.trim();
}

const row = (fields: readonly string[]) => `| ${fields.join(' | ')} |`;
export const recurringRow = (r: Recurring) => row([r.id, r.title, r.day, r.time, r.from, r.through, r.receipt]);
export const overrideRow = (r: DateOverride) => row([r.id, r.originalDate, r.date, r.time, r.status, r.receipt]);
export const datedEventRow = (r: DatedEvent) => row([r.id, r.title, r.date, r.time, r.receipt]);
export const historyRow = (r: ScheduleHistory) => row([
  new Date(r.at * 1000).toISOString(), r.recordId, r.receipt, r.action, r.id, r.originalDate, r.before, r.after,
]);

function safeId(value: string): string {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/u.test(value)) throw new Error('Invalid ID cell');
  return value;
}

function receiptId(value: string): string {
  if (!/^[a-f0-9]{24}$/u.test(value)) throw new Error('Invalid receipt cell');
  return value;
}

function parseRecurring(fields: string[]): Recurring {
  if (fields.length !== 7) throw new Error('Expected seven recurring columns');
  const [id, title, day, time, from, through, receipt] = fields as [string, string, string, string, string, string, string];
  if (from) requireIsoDate(from);
  if (through) requireIsoDate(through);
  if (from && through && from > through) throw new Error('Recurring date bounds are reversed');
  return {
    id: safeId(id), title: cleanCell(title), day: requireScheduleDay(day), time: requireScheduleTime(time),
    from, through, receipt: receipt ? receiptId(receipt) : '',
  };
}

function parseOverride(fields: string[]): DateOverride {
  if (fields.length !== 6) throw new Error('Expected six override columns');
  const [id, originalDate, date, time, status, receipt] = fields as [string, string, string, string, string, string];
  if (status !== 'scheduled' && status !== 'cancelled') throw new Error('Expected scheduled or cancelled');
  if (status === 'cancelled' && (date || time)) throw new Error('A cancelled override has blank date and time');
  if (status === 'scheduled') {
    requireIsoDate(date);
    requireScheduleTime(time);
  }
  return { id: safeId(id), originalDate: requireIsoDate(originalDate), date, time, status, receipt: receipt ? receiptId(receipt) : '' };
}

function parseDatedEvent(fields: string[]): DatedEvent {
  if (fields.length !== 5) throw new Error('Expected five dated event columns');
  const [id, title, date, time, receipt] = fields as [string, string, string, string, string];
  return {
    id: safeId(id), title: cleanCell(title), date: requireIsoDate(date), time: requireScheduleTime(time),
    receipt: receipt ? receiptId(receipt) : '',
  };
}

function parseHistory(fields: string[]): ScheduleHistory {
  if (fields.length !== 8) throw new Error('Expected eight history columns');
  const [timestamp, recordId, receipt, action, id, originalDate, before, after] =
    fields as [string, string, string, string, string, string, string, string];
  const at = Date.parse(timestamp) / 1000;
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.000Z$/u.test(timestamp) || !Number.isSafeInteger(at) ||
      new Date(at * 1000).toISOString() !== timestamp) throw new Error('Invalid history timestamp');
  if (action !== 'set_recurring' && action !== 'set_override' && action !== 'add_event') throw new Error('Invalid history operation');
  return {
    at, recordId: safeId(recordId), receipt: receiptId(receipt), action, id: safeId(id),
    originalDate: requireIsoDate(originalDate), before: cleanCell(before, 250), after: cleanCell(after, 250),
  };
}

function validateRelations(file: ScheduleFile): void {
  const bad = (index: number, message: string) => file.issues.push({ line: index + 1, message });
  const prior = new Map<string, Recurring[]>();
  const keys = new Map<string, string>();
  for (const { index, value } of file.recurring) {
    const sameId = prior.get(value.id) ?? [];
    const key = arrangementKey(value.title);
    if ((keys.has(key) && keys.get(key) !== value.id) || sameId.some((other) => arrangementKey(other.title) !== key)) {
      bad(index, 'An arrangement must keep one ID and one title');
    } else if (sameId.some((other) =>
      (!value.from || !other.through || value.from <= other.through) &&
      (!other.from || !value.through || other.from <= value.through))) {
      bad(index, 'Recurring periods for an arrangement overlap');
    }
    keys.set(key, value.id);
    prior.set(value.id, [...sameId, value]);
  }
  const originals = new Map<string, DateOverride>();
  const destinations = new Set<string>();
  const hasSeriesOn = (id: string, date: string) => !!prior.get(id)?.some((r) =>
    (!r.from || r.from <= date) && (!r.through || date <= r.through) && occursOn(r.day, date));
  for (const { index, value } of file.overrides) {
    if (!hasSeriesOn(value.id, value.originalDate)) bad(index, 'Override has no recurring occurrence on its original date');
    const key = `${value.id}/${value.originalDate}`;
    if (originals.has(key)) bad(index, 'Duplicate override for the original date');
    originals.set(key, value);
  }
  for (const { index, value } of file.overrides) {
    if (value.status !== 'scheduled') continue;
    const destination = `${value.id}/${value.date}`;
    if (destinations.has(destination) || (value.date !== value.originalDate && !originals.has(destination) &&
        hasSeriesOn(value.id, value.date))) {
      bad(index, 'Two occurrences of this arrangement fall on the same destination date');
    }
    destinations.add(destination);
  }
  const eventIds = new Set(prior.keys());
  const eventDates = new Set<string>();
  for (const { index, value } of file.events) {
    const title = arrangementKey(value.title);
    const key = JSON.stringify([title, value.date]);
    if (eventIds.has(value.id)) bad(index, 'Duplicate dated event ID');
    if (eventDates.has(key)) bad(index, 'Duplicate dated event for this arrangement and date');
    const seriesId = keys.get(title);
    if (seriesId) {
      const slot = `${seriesId}/${value.date}`;
      if (destinations.has(slot) || (!originals.has(slot) && hasSeriesOn(seriesId, value.date))) {
        bad(index, 'A recurring occurrence already uses this arrangement and date');
      }
    }
    eventIds.add(value.id);
    eventDates.add(key);
  }
  const receipts = new Set<string>();
  for (const { index, value } of file.history) {
    if (receipts.has(value.receipt)) bad(index, 'Duplicate history receipt');
    receipts.add(value.receipt);
  }
}

/** Parse marked tables while retaining prose, comments, row order and line endings. */
export function loadScheduleFile(path: string): ScheduleFile {
  return parseScheduleFile(read(path));
}

function parseScheduleFile(original: string | null): ScheduleFile {
  const markdown = original ?? TEMPLATE;
  if (Buffer.byteLength(markdown) > 1_000_000) throw new Error('Schedule file exceeds 1 MB');
  const lines = markdown.split(/\r?\n/u);
  const file: ScheduleFile = {
    original, revision: digest(original ?? '').slice(0, 24), lines, newline: markdown.includes('\r\n') ? '\r\n' : '\n',
    ends: { Recurring: -1, 'Date overrides': -1, History: -1, 'Dated events': -1 },
    recurring: [], overrides: [], events: [], history: [], issues: [],
  };
  const headings = new Set<Section>();
  const headers = new Set<Section>();
  let section: Section | undefined;
  for (const [index, line] of lines.entries()) {
    const content = line.trim();
    if (content.startsWith('## ')) {
      const name = content.slice(3);
      section = Object.hasOwn(HEADERS, name) ? name as Section : undefined;
      if (section && headings.has(section)) file.issues.push({ line: index + 1, message: `Duplicate ${section} heading` });
      if (section) headings.add(section);
      continue;
    }
    if (!section || !content.startsWith('|')) continue;
    file.ends[section] = index + 1;
    if (content === HEADERS[section]) {
      if (headers.has(section)) file.issues.push({ line: index + 1, message: `Duplicate ${section} table header` });
      headers.add(section);
      continue;
    }
    if (/^\|(?:\s*:?-{3,}:?\s*\|)+$/u.test(content)) continue;
    const fields = content.slice(1, -1).split('|').map((field) => field.trim());
    try {
      if (!content.endsWith('|')) throw new Error('Table row must end with |');
      if (section === 'Recurring') file.recurring.push({ value: parseRecurring(fields), index });
      if (section === 'Date overrides') file.overrides.push({ value: parseOverride(fields), index });
      if (section === 'Dated events') file.events.push({ value: parseDatedEvent(fields), index });
      if (section === 'History') file.history.push({ value: parseHistory(fields), index });
    } catch (error) {
      file.issues.push({ line: index + 1, message: (error as Error).message });
    }
  }
  for (const sectionName of new Set<Section>([...REQUIRED_SECTIONS, ...headings])) {
    if (!headers.has(sectionName)) file.issues.push({ line: 0, message: `Missing ${sectionName} table header` });
  }
  validateRelations(file);
  return file;
}

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException).code;
}

function removeOwner(lock: string, owner: string): void {
  try {
    unlinkSync(join(lock, owner));
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return;
    throw error;
  }
  try {
    rmdirSync(lock);
  } catch (error) {
    if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(errorCode(error) ?? '')) throw error;
  }
}

function reclaimDeadOwner(lock: string): void {
  let names: string[];
  try {
    names = readdirSync(lock);
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return;
    throw error;
  }
  const owner = names.length === 1 ? names[0] : undefined;
  const pid = owner && /^owner-(\d+)-[a-f0-9-]+$/u.exec(owner)?.[1];
  if (!pid || Number(pid) <= 1) return;
  try {
    process.kill(Number(pid), 0);
  } catch (error) {
    if (errorCode(error) === 'ESRCH') removeOwner(lock, owner);
    else if (errorCode(error) !== 'EPERM') throw error;
  }
}

function acquireScheduleLock(lock: string): (() => void) | undefined {
  const owner = `owner-${process.pid}-${randomUUID()}`;
  const staging = mkdtempSync(`${lock}-stage-`);
  const install = (): boolean => {
    try {
      renameSync(staging, lock);
      return true;
    } catch (error) {
      if (['ENOTEMPTY', 'EEXIST'].includes(errorCode(error) ?? '')) return false;
      throw error;
    }
  };
  try {
    writeFileSync(join(staging, owner), '', { flag: 'wx', mode: 0o600 });
    if (!install()) {
      reclaimDeadOwner(lock);
      if (!install()) return undefined;
    }
    return () => removeOwner(lock, owner);
  } finally {
    removeOwner(staging, owner);
  }
}

/** Cooperating writers serialize. The compare also catches an editor replacing the file before commit. */
export function commitScheduleFile(
  path: string,
  file: ScheduleFile,
  replacements: ReadonlyMap<number, string>,
  additions: Partial<Record<Section, string>>,
  removals?: ReadonlySet<number>,
): boolean {
  const temporary = `${path}.${randomUUID()}.tmp`;
  const release = acquireScheduleLock(`${path}.lock`);
  if (!release) return false;
  try {
    const REMOVE = Symbol('remove');
    const lines: (string | typeof REMOVE)[] = file.lines.map((line, index) =>
      removals?.has(index) ? REMOVE : (replacements.get(index) ?? line),
    );
    const inserts = (Object.entries(additions) as [Section, string][]).sort(([a], [b]) => file.ends[b] - file.ends[a]);
    for (const [section, content] of inserts) {
      if (file.ends[section] < 0) {
        if (lines.at(-1) !== '') lines.push('');
        lines.push(...renderSection(section).split('\n'), content, '');
      } else {
        lines.splice(file.ends[section], 0, content);
      }
    }
    const proposed = lines.filter((line): line is string => line !== REMOVE).join(file.newline);
    if (parseScheduleFile(proposed).issues.length) return false;
    const fd = openSync(temporary, 'wx', 0o600);
    try {
      writeFileSync(fd, proposed, 'utf8');
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    if (read(path) !== file.original) return false;
    renameSync(temporary, path);
    return true;
  } finally {
    try {
      unlinkSync(temporary);
    } catch (error) {
      if (errorCode(error) !== 'ENOENT') throw error;
    } finally {
      release();
    }
  }
}

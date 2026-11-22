// Privacy levels (docs/09 §9.8). The level is a property of the store: it lives in `flags`, and every change is
// written to `audit_log`. P1 can enforce `standard` only; `open` and `strict` are refused until the code can do
// exactly what §9.8 says (see the P1 report for what each one still needs).

import { audit } from '../store/audit.ts';
import { type Db, getFlag, setFlag, tx } from '../store/db.ts';
import type { RetrieveConfig } from '../retrieve/config.ts';

export const PRIVACY_LEVELS = ['open', 'standard', 'strict'] as const;
export type PrivacyLevelName = (typeof PRIVACY_LEVELS)[number];

export interface PrivacyLevelInfo {
  level: PrivacyLevelName;
  /** When private memories are injected. */
  inject: string;
  /** Whether sensitive raw text may go to a cloud compile model. */
  cloud_compile: string;
  /** One-line trade-off shown to the user. */
  tradeoff: string;
  available: boolean;
}

export const PRIVACY_TABLE: readonly PrivacyLevelInfo[] = [
  {
    level: 'open',
    inject: 'whenever the topic is related',
    cloud_compile: 'yes',
    tradeoff: 'Most helpful; private things come up more easily and also pass through the cloud model.',
    available: false,
  },
  {
    level: 'standard',
    inject: 'only when you bring the topic up yourself in this turn',
    cloud_compile: 'yes',
    tradeoff: 'Private things wait for you to raise them; the assistant does not bring them up on its own.',
    available: true,
  },
  {
    level: 'strict',
    inject: 'only when the agent searches and you confirm',
    cloud_compile: 'no: a local model only; without one, raw text is stored and not compiled',
    tradeoff: 'Safest; private things almost never appear on their own, and compile quality depends on your local model.',
    available: false,
  },
];

const LEVEL_FLAG = 'privacy_level';
const CONFIRMED_FLAG = 'privacy_level_confirmed';

export class PrivacyLevelUnavailable extends Error {
  override name = 'PrivacyLevelUnavailable';
  constructor(level: string) {
    super(`privacy level "${level}" is not available yet`);
  }
}

export function isPrivacyLevel(v: unknown): v is PrivacyLevelName {
  return typeof v === 'string' && (PRIVACY_LEVELS as readonly string[]).includes(v);
}

export interface PrivacyState {
  level: PrivacyLevelName;
  confirmed: boolean;
  /** No level was ever stored: `standard` applies as the default. */
  defaulted: boolean;
}

export function privacyState(db: Db): PrivacyState {
  const stored = getFlag(db, LEVEL_FLAG);
  const level = isPrivacyLevel(stored) ? stored : 'standard';
  return { level, confirmed: getFlag(db, CONFIRMED_FLAG) === '1', defaulted: stored === undefined };
}

/** First service start on a store: record the default with an audit row. Idempotent. */
export function ensurePrivacyDefault(db: Db): void {
  tx(db, () => {
    if (getFlag(db, LEVEL_FLAG) !== undefined) return;
    setFlag(db, LEVEL_FLAG, 'standard');
    setFlag(db, CONFIRMED_FLAG, '0');
    audit(db, 'compiler', 'privacy_default', 'privacy', undefined, { level: 'standard', confirmed: false });
  });
}

/** A person sets the level (CLI `privacy set` or `setup`). Refuses levels the code cannot enforce yet. */
export function setPrivacyLevel(db: Db, level: string): PrivacyState {
  if (!isPrivacyLevel(level)) throw new Error(`unknown privacy level "${level}" (${PRIVACY_LEVELS.join(', ')})`);
  if (!PRIVACY_TABLE.find((r) => r.level === level)!.available) throw new PrivacyLevelUnavailable(level);
  return tx(db, () => {
    const before = privacyState(db);
    setFlag(db, LEVEL_FLAG, level);
    setFlag(db, CONFIRMED_FLAG, '1');
    audit(db, 'user', 'privacy_set', 'privacy', { level: before.level, confirmed: before.confirmed }, { level, confirmed: true });
    return privacyState(db);
  });
}

/** Retrieval and compile settings that enforce a level. `standard` is today's private gate (balanced preset). */
export function privacyRetrieveConfig(level: PrivacyLevelName): Pick<RetrieveConfig, 'privacy_mode'> {
  if (level !== 'standard') throw new PrivacyLevelUnavailable(level);
  return { privacy_mode: 'balanced' };
}

// The store's privacy level flag (docs/09 §9.8). Only `standard` (the balanced storage preset) exists in the service;
// the user-facing choice moved to presets (C3, service/presets.ts). The flag stays for the audit trail of old stores.

import { audit } from '../store/audit.ts';
import { type Db, getFlag, setFlag, tx } from '../store/db.ts';
import type { RetrieveConfig } from '../retrieve/config.ts';

export const PRIVACY_LEVELS = ['open', 'standard', 'strict'] as const;
export type PrivacyLevelName = (typeof PRIVACY_LEVELS)[number];

const LEVEL_FLAG = 'privacy_level';
const CONFIRMED_FLAG = 'privacy_level_confirmed';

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

/** Retrieval and compile settings that enforce a level. `standard` is today's private gate (balanced preset). */
export function privacyRetrieveConfig(level: PrivacyLevelName): Pick<RetrieveConfig, 'privacy_mode'> {
  if (level !== 'standard') throw new Error(`privacy level "${level}" is not supported by the service`);
  return { privacy_mode: 'balanced' };
}

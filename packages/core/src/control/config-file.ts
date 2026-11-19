// User settings (06 §6.2, M-priv-2): ~/.valisememo/config.json (or VALISE_CONFIG), read by the CLI and the
// Pi adapter. Precedence: env > file > defaults (and the preset for per-category levels). Invalid values fail
// loudly; a file readable by others is only a warning. Privacy keys only, for now.

import { existsSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  ConfigError, DEFAULT_CONFIG, PRIVACY_CATEGORIES, privacyLevel, resolveConfig,
  type PrivacyCategory, type PrivacyLevel, type RetrieveConfig,
} from '../retrieve/config.ts';

export type ConfigSource = 'default' | 'preset' | 'file' | 'env';

export interface EffectiveConfig {
  /** Partial config to pass to resolveConfig / compile / retrieval: only what the file or env set. */
  config: Partial<RetrieveConfig> & Pick<RetrieveConfig, 'privacy_mode' | 'model_location'> & { privacy: Partial<Record<PrivacyCategory, PrivacyLevel>> };
  /** Effective level per category (override or preset). */
  levels: Record<PrivacyCategory, PrivacyLevel>;
  sources: { privacy_mode: ConfigSource; model_location: ConfigSource; privacy: Record<PrivacyCategory, ConfigSource> };
  path: string;
  fileExists: boolean;
  warnings: string[];
}

const FILE_KEYS = new Set(['privacy_mode', 'model_location', 'privacy']);

export function configPath(env: Record<string, string | undefined>): string {
  return env.VALISE_CONFIG || join(homedir(), '.valisememo', 'config.json');
}

/** VALISE_PRIVACY="health=open,money=private" → { health: 'open', money: 'private' } (validated later). */
function parsePrivacyEnv(v: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (v ?? '').split(',').map((p) => p.trim()).filter(Boolean)) {
    if (part.indexOf('=') !== part.lastIndexOf('=')) throw new ConfigError('VALISE_PRIVACY: each entry must contain exactly one equals sign');
    const [k, val] = part.split('=').map((x) => x.trim());
    out[k ?? ''] = val ?? '';
  }
  return out;
}

export function loadEffectiveConfig(env: Record<string, string | undefined>): EffectiveConfig {
  const path = configPath(env);
  const warnings: string[] = [];
  let file: Record<string, unknown> = {};
  const fileExists = existsSync(path);
  if (fileExists) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(path, 'utf8'));
    } catch {
      throw new ConfigError(`${path}: not valid JSON`);
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new ConfigError(`${path}: expected a JSON object`);
    file = parsed as Record<string, unknown>;
    for (const k of Object.keys(file)) if (!FILE_KEYS.has(k)) throw new ConfigError(`${path}: unknown key "${k}" (allowed: ${[...FILE_KEYS].join(', ')})`);
    if (file.privacy !== undefined && (typeof file.privacy !== 'object' || file.privacy === null || Array.isArray(file.privacy))) {
      throw new ConfigError(`${path}: "privacy" must be an object such as {"health": "private"}`);
    }
    const mode = statSync(path).mode & 0o777;
    if (mode & 0o077) warnings.push(`${path} has mode 0${mode.toString(8)}; 0600 is recommended (chmod 600 "${path}")`);
  }
  const envPrivacy = parsePrivacyEnv(env.VALISE_PRIVACY);
  const filePrivacy = (file.privacy ?? {}) as Record<string, string>;

  const pick = <K extends 'privacy_mode' | 'model_location'>(key: K, envVal: string | undefined): [RetrieveConfig[K], ConfigSource] =>
    envVal ? [envVal as RetrieveConfig[K], 'env'] : file[key] !== undefined ? [file[key] as RetrieveConfig[K], 'file'] : [DEFAULT_CONFIG[key], 'default'];
  const [privacy_mode, modeSrc] = pick('privacy_mode', env.VALISE_PRIVACY_MODE);
  const [model_location, locSrc] = pick('model_location', env.VALISE_MODEL_LOCATION);
  const privacy = { ...filePrivacy, ...envPrivacy } as Partial<Record<PrivacyCategory, PrivacyLevel>>;
  const config = { privacy_mode, model_location, privacy };
  try {
    resolveConfig(config);
  } catch (e) {
    const where = [modeSrc, locSrc].includes('file') || Object.keys(filePrivacy).length ? ` (${path} or the environment)` : ' (environment)';
    throw new ConfigError(`${(e as Error).message}${where}`);
  }

  const levels = {} as Record<PrivacyCategory, PrivacyLevel>;
  const catSrc = {} as Record<PrivacyCategory, ConfigSource>;
  for (const c of PRIVACY_CATEGORIES) {
    levels[c] = privacyLevel(config, c);
    catSrc[c] = c in envPrivacy ? 'env' : c in filePrivacy ? 'file' : 'preset';
  }
  return { config, levels, sources: { privacy_mode: modeSrc, model_location: locSrc, privacy: catSrc }, path, fileExists, warnings };
}

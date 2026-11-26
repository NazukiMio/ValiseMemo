// Presets (C3, 2026-11-26): one choice sets every user-facing knob, so a person picks how the memory should behave
// instead of learning each switch. Explicit keys in valise.json still win over the preset (advanced mode).
// The texts here are the only description of the presets the CLI prints; `valise privacy show` derives its lines from
// the resolved values, never from a separate table.

import type { MainPolicy } from '../iam/builtin.ts';

export const PRESET_NAMES = ['warm', 'careful', 'light'] as const;
export type PresetName = (typeof PRESET_NAMES)[number];
export const DEFAULT_PRESET: PresetName = 'warm';

/** What a deleted-or-forgotten memory becomes by default (C5): kept in the user-only notebook, or purged. */
export type ForgetMode = 'keepsake' | 'simple';

export interface PresetValues {
  main_policy: MainPolicy;
  /** Tokens for the resident private care area (care policy only). */
  care_tokens: number;
  /** Extra model call per batch: "applies when" cues for open items. */
  cues: boolean;
  /** Extra model call per batch: which injected memories the answer used. */
  use: boolean;
  profile_tokens: number;
  turn_tokens: number;
  forget_mode: ForgetMode;
}

export interface PresetInfo {
  name: PresetName;
  /** One line: what it is for. */
  summary: string;
  /** One line: what it costs. */
  tradeoff: string;
  values: PresetValues;
}

export const PRESETS: Record<PresetName, PresetInfo> = {
  warm: {
    name: 'warm',
    summary: 'Default. Remembers what matters about you and uses it: confirmed health, boundaries and standing instructions stay in view (as many as a 150-token care area holds); other private things come up when your message touches them. Forget keeps it in a notebook only you can open; delete removes it for good.',
    tradeoff: 'Most helpful. A private memory can now and then show up when it was not needed; two extra model calls per compile batch.',
    values: { main_policy: 'care', care_tokens: 150, cues: true, use: true, profile_tokens: 800, turn_tokens: 1500, forget_mode: 'keepsake' },
  },
  careful: {
    name: 'careful',
    summary: 'Private things stay out of view until your message touches them; nothing private is always shown. Forget deletes for good (it asks first).',
    tradeoff: 'An unspoken constraint (an allergy, a condition) is not used until you bring it up, and "touches" means shared words unless vector recall is on, so other wording can miss it.',
    values: { main_policy: 'topic', care_tokens: 0, cues: true, use: true, profile_tokens: 800, turn_tokens: 1500, forget_mode: 'simple' },
  },
  light: {
    name: 'light',
    summary: 'Fewer model calls and a smaller context: one compile call per batch, a shorter profile and turn block. Forget deletes for good (it asks first).',
    tradeoff: 'Related requests find fewer memories (no cues) and usefulness ranking does not learn (no use pass); less private care.',
    values: { main_policy: 'care', care_tokens: 100, cues: false, use: false, profile_tokens: 500, turn_tokens: 1000, forget_mode: 'simple' },
  },
};

export function isPresetName(v: unknown): v is PresetName {
  return typeof v === 'string' && (PRESET_NAMES as readonly string[]).includes(v);
}

/** The subset of valise.json a preset can be overridden by. */
export interface PresetOverrides {
  preset?: string;
  privacy?: { main_policy?: MainPolicy };
  compile?: { cues?: boolean; use?: boolean };
  budgets?: { care_tokens?: number; profile_tokens?: number; turn_tokens?: number };
  forget?: { mode?: ForgetMode };
}

export interface ResolvedPreset {
  name: PresetName;
  /** True when valise.json names no preset. */
  defaulted: boolean;
  values: PresetValues;
  /** Keys whose value comes from valise.json, not from the preset. */
  overridden: (keyof PresetValues)[];
}

export function resolvePreset(cfg: PresetOverrides): ResolvedPreset {
  if (cfg.preset !== undefined && !isPresetName(cfg.preset)) {
    throw new Error(`preset: must be one of ${PRESET_NAMES.join(', ')}, got ${JSON.stringify(cfg.preset)}`);
  }
  const name = cfg.preset ?? DEFAULT_PRESET;
  const values = { ...PRESETS[name].values };
  const overridden: (keyof PresetValues)[] = [];
  const take = <K extends keyof PresetValues>(k: K, v: PresetValues[K] | undefined) => {
    if (v === undefined || v === values[k]) return;
    values[k] = v;
    overridden.push(k);
  };
  take('main_policy', cfg.privacy?.main_policy);
  take('cues', cfg.compile?.cues);
  take('use', cfg.compile?.use);
  take('care_tokens', cfg.budgets?.care_tokens);
  take('profile_tokens', cfg.budgets?.profile_tokens);
  take('turn_tokens', cfg.budgets?.turn_tokens);
  take('forget_mode', cfg.forget?.mode);
  return { name, defaulted: cfg.preset === undefined, values, overridden };
}

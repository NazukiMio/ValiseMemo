import type { ItemRow } from '../store/items.ts';
import type { RetrieveConfig } from './config.ts';
import { localParts } from './time.ts';

// `rule` items (04 §4.4, 05 §5.2): the memory stores a rule and an anchor, never the computed value.
// The rule's machine-readable spec is JSON in `items.detail`; `gist` stays the human-readable text.
// (No store change needed; if the spec should get its own column, see the M1-2 report.)

export interface RuleContext {
  /** Unix seconds. */
  now: number;
  config: RetrieveConfig;
}

/** A rule shape turns its spec plus the current time into the text after `=> today:`. */
export type RuleShape = (spec: Record<string, unknown>, ctx: RuleContext) => string | null;

/** Extension point: other shapes (weekly quota, fixed schedule, ...) register here by name. */
const SHAPES = new Map<string, RuleShape>();

export function registerRuleShape(name: string, fn: RuleShape): void {
  SHAPES.set(name, fn);
}

/** Calendar date (UTC-based day number) of the local "program day" at `now`, honoring day_boundary_hour. */
export function programDay(now: number, cfg: Pick<RetrieveConfig, 'timezone' | 'day_boundary_hour'>): number {
  const p = localParts(now - cfg.day_boundary_hour * 3600, cfg.timezone);
  return Date.UTC(p.year, p.month - 1, p.day) / 86_400_000;
}

function dayNumberOf(isoDate: string): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate);
  if (!m) return null;
  const t = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return Number.isNaN(t) ? null : t / 86_400_000;
}

/**
 * Fixed-length rotation with an anchor date:
 * `{ "shape": "rotation", "anchor": "2026-10-19", "unit_days": 7,
 *    "phases": [ { "label": "late shift", "units": 2 }, ... ] }`
 * The anchor day is the first day of unit 1 of the first phase. Dates before the anchor extend the cycle backwards.
 */
const rotation: RuleShape = (spec, ctx) => {
  const anchor = typeof spec.anchor === 'string' ? dayNumberOf(spec.anchor) : null;
  const unitDays = typeof spec.unit_days === 'number' ? spec.unit_days : 1;
  const phases = Array.isArray(spec.phases) ? spec.phases : [];
  if (anchor === null || !Number.isInteger(unitDays) || unitDays < 1 || phases.length === 0) return null;
  const parsed: { label: string; units: number }[] = [];
  for (const p of phases) {
    const label = (p as { label?: unknown })?.label;
    const units = (p as { units?: unknown })?.units;
    if (typeof label !== 'string' || typeof units !== 'number' || !Number.isInteger(units) || units < 1) return null;
    parsed.push({ label, units });
  }
  const cycleUnits = parsed.reduce((s, p) => s + p.units, 0);
  const unitIndex = Math.floor((programDay(ctx.now, ctx.config) - anchor) / unitDays);
  let pos = ((unitIndex % cycleUnits) + cycleUnits) % cycleUnits;
  for (const p of parsed) {
    if (pos < p.units) {
      const unitName = unitDays === 1 ? 'day' : unitDays === 7 ? 'week' : `${unitDays}-day block`;
      return `${p.label} (${unitName} ${pos + 1} of ${p.units})`;
    }
    pos -= p.units;
  }
  return null;
};
registerRuleShape('rotation', rotation);

/** The value to show after `=> today:` for a rule item, or null when its spec is missing or unreadable. */
export function evaluateRule(item: Pick<ItemRow, 'detail'>, ctx: RuleContext): string | null {
  if (!item.detail) return null;
  let spec: unknown;
  try {
    spec = JSON.parse(item.detail);
  } catch {
    return null;
  }
  if (typeof spec !== 'object' || spec === null || Array.isArray(spec)) return null;
  const shape = SHAPES.get(String((spec as Record<string, unknown>).shape));
  return shape ? shape(spec as Record<string, unknown>, ctx) : null;
}

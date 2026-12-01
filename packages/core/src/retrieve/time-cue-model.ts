import { readFileSync } from 'node:fs';
import {
  TIME_CUE_FEATURE_COUNT, TIME_CUE_FEATURE_HASH, TIME_CUE_FEATURE_VERSION,
  timeCueFeatureIds, timeCueFeatureValue,
} from './time-cue-features.ts';
import type { TimeCueStructure } from './time-cue-structure.ts';

interface TimeCueModel {
  bias: number;
  scale: number;
  weights: Int16Array;
}

export function loadTimeCueModel(path = new URL('./time-cue-weights.json', import.meta.url)): TimeCueModel | null {
  try {
    const { version, featureHash, bias, scale, weights } = JSON.parse(readFileSync(path, 'utf8'));
    if (version !== TIME_CUE_FEATURE_VERSION || featureHash !== TIME_CUE_FEATURE_HASH ||
      !Number.isFinite(bias) ||
      !Number.isFinite(scale) || scale <= 0 || !Array.isArray(weights) || !weights.length) return null;

    const dense = new Int16Array(TIME_CUE_FEATURE_COUNT);
    for (const entry of weights) {
      if (!Array.isArray(entry) || entry.length !== 2) return null;
      const [id, value] = entry;
      if (!Number.isInteger(id) || id < 0 || id >= dense.length || dense[id] !== 0 ||
        !Number.isInteger(value) || value === 0 || value < -32768 || value > 32767) return null;
      dense[id] = value;
    }
    return { bias, scale, weights: dense };
  } catch {
    return null;
  }
}

export function scoreTimeCue(model: TimeCueModel, structure: TimeCueStructure): number {
  let total = 0;
  for (const id of timeCueFeatureIds(structure)) {
    total += model.weights[id]! * timeCueFeatureValue(id);
  }
  return 1 / (1 + Math.exp(-(model.bias + model.scale * total)));
}

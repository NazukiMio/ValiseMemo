import { loadTimeCueModel, scoreTimeCue } from './time-cue-model.ts';
import { extractTimeCueStructure, learnedTimeCue, ruleTimeCue, type TimeCue } from './time-cue-structure.ts';

export { CUE_SCAN_CHARS, scheduleIntent, withoutCues, type CueKind, type TimeCue } from './time-cue-structure.ts';

// TE-1 user decision on 2026-12-01 pins the classifier threshold at 0.8.
const CLASSIFIER_THRESHOLD = 0.8;

let model: ReturnType<typeof loadTimeCueModel> | undefined;

export function detectTimeCue(text: string, ts: number, timezone: string): TimeCue {
  if (model === undefined) model = loadTimeCueModel();
  const structure = extractTimeCueStructure(text, ts, timezone);
  if (model && scoreTimeCue(model, structure) >= CLASSIFIER_THRESHOLD) return learnedTimeCue(structure);
  return ruleTimeCue(structure);
}

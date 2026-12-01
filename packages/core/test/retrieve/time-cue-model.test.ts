import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { test } from 'node:test';
import { TIME_CUE_FEATURE_HASH, TIME_CUE_FEATURE_VERSION, timeCueFeatureIds } from '../../src/retrieve/time-cue-features.ts';
import { loadTimeCueModel, scoreTimeCue } from '../../src/retrieve/time-cue-model.ts';
import { extractTimeCueStructure, learnedTimeCue, ruleTimeCue } from '../../src/retrieve/time-cue-structure.ts';
import { CUE_SCAN_CHARS, detectTimeCue, withoutCues } from '../../src/retrieve/time-cues.ts';
import parity from './time-cue-parity.json' with { type: 'json' };
import reviewPhrasings from './time-cue-review.json' with { type: 'json' };

const { ts, timezone } = parity;

test('time cue model: v1 feature identity and training-score parity on 50 fixed strings', () => {
  assert.equal(TIME_CUE_FEATURE_VERSION, 1);
  assert.equal(TIME_CUE_FEATURE_HASH, 'c2f8053f508fb6c99119c93adb596ace6aee56ca41313ea2f6d97b8ac8c542b9');
  assert.equal(new Set(parity.cases.map(({ text }) => text)).size, 50);
  assert.equal(parity.cases.length, 50);
  const model = loadTimeCueModel();
  assert.ok(model);

  const fingerprint = createHash('sha256');
  for (const { text, score: expected } of parity.cases) {
    const structure = extractTimeCueStructure(text, ts, timezone);
    fingerprint.update(JSON.stringify([...timeCueFeatureIds(structure)].sort((a, b) => a - b)) + '\n');
    const score = scoreTimeCue(model, structure);
    assert.ok(Math.abs(score - expected) <= 1e-6, `${text}: training ${expected}, runtime ${score}`);
    assert.deepEqual(detectTimeCue(text, ts, timezone), score >= 0.8 ? learnedTimeCue(structure) : ruleTimeCue(structure), text);
  }
  assert.equal(fingerprint.digest('hex'), '9db1bcbd9e5d2d50dce69b4a1f013aaacb8784935792f93c256f037c1bd16946');
});

test('time cue trigger: inclusive 0.8 cutoff OR the Part A rule, independent of weights metadata', async t => {
  const original = fs.readFileSync;
  const artifact = {
    version: TIME_CUE_FEATURE_VERSION,
    featureHash: TIME_CUE_FEATURE_HASH,
    theta: 0.99,
    bias: Math.log(4),
    scale: 1,
    weights: [[3, 1]], // Calendar-unit counts only, absent in these examples.
  };
  const read = t.mock.method(fs, 'readFileSync', (file: fs.PathOrFileDescriptor, ...options: unknown[]) => {
    if (file instanceof URL && file.pathname.endsWith('/time-cue-weights.json')) return JSON.stringify(artifact);
    return Reflect.apply(original, fs, [file, ...options]);
  });
  syncBuiltinESMExports();
  try {
    const { detectTimeCue: atThreshold }: typeof import('../../src/retrieve/time-cues.ts') =
      await import(new URL('../../src/retrieve/time-cues.ts?at-threshold', import.meta.url).href);
    const statement = 'I visited Violet last week.';
    const question = statement + ' When did I see Violet?';
    const range = { from: '2026-11-16', to: '2026-11-22' };

    assert.equal(ruleTimeCue(extractTimeCueStructure(statement, ts, timezone)).kind, 'none');
    assert.deepEqual(atThreshold(statement, ts, timezone), {
      kind: 'range', ...range, ruleId: 'calendar', plans: false, spans: [[17, 26]],
    });
    const openQuestion = atThreshold(question, ts, timezone);
    assert.equal(openQuestion.kind, 'when');
    assert.match(withoutCues(question, openQuestion), /last week/u);
    const datedQuestion = atThreshold(statement + ' Did I see Violet yesterday?', ts, timezone);
    assert.deepEqual(datedQuestion.kind === 'range' && [datedQuestion.from, datedQuestion.to], ['2026-11-28', '2026-11-28']);
    assert.equal(atThreshold(statement + ' What are my plans?', ts, timezone).kind, 'when');
    assert.equal(atThreshold('What are my plans? ' + statement, ts, timezone).kind, 'plans');

    artifact.theta = 0.01;
    artifact.bias -= 1e-6;
    const { detectTimeCue: belowThreshold }: typeof import('../../src/retrieve/time-cues.ts') =
      await import(new URL('../../src/retrieve/time-cues.ts?below-threshold', import.meta.url).href);
    assert.equal(belowThreshold(statement, ts, timezone).kind, 'none');
    const rule = ruleTimeCue(extractTimeCueStructure(question, ts, timezone));
    assert.equal(rule.kind, 'when');
    assert.deepEqual(belowThreshold(question, ts, timezone), rule);
  } finally {
    read.mock.restore();
    syncBuiltinESMExports();
  }
});

test('time cue trigger: all 53 review phrasings fire', () => {
  assert.equal(reviewPhrasings.length, 53);
  assert.deepEqual(reviewPhrasings.filter(text => detectTimeCue(text, ts, timezone).kind === 'none'), []);
});

test('time cue model: accepted text uses the resolved range, schedule intent, or point question', () => {
  const text = '下周有什么安排？';
  const range = detectTimeCue(text, ts, timezone);
  assert.ok(range.kind === 'range');
  assert.deepEqual([range.from, range.to, range.plans], ['2026-11-30', '2026-12-06', true]);
  assert.ok(!withoutCues(text, range).includes('下周'));
  assert.equal(detectTimeCue('When is my Violet appointment?', ts, timezone).kind, 'when');

  const point = 'When did I see Violet?';
  const cue = detectTimeCue(point, ts, timezone);
  assert.equal(cue.kind, 'when');
  assert.match(withoutCues(point, cue), /Violet/u);
});

test('time cue model: the middle of a long message has no effect on the score or cue', () => {
  const model = loadTimeCueModel();
  assert.ok(model);
  const padding = ' '.repeat(CUE_SCAN_CHARS);
  const tail = '下周有什么安排？';
  const first = extractTimeCueStructure(padding + '日程是什么？' + padding + tail, ts, timezone);
  const second = extractTimeCueStructure(padding + '今天会下雨吗' + padding + tail, ts, timezone);
  assert.deepEqual(first.chunks.map(chunk => chunk.text.length), [CUE_SCAN_CHARS, CUE_SCAN_CHARS]);
  assert.equal(scoreTimeCue(model, first), scoreTimeCue(model, second));
  assert.equal(detectTimeCue(padding + '今天会下雨吗' + padding + tail, ts, timezone).kind, 'range');
});

test('time cue model: missing packaged weights use the Part A rule', async t => {
  const original = fs.readFileSync;
  const read = t.mock.method(fs, 'readFileSync', (file: fs.PathOrFileDescriptor, ...options: unknown[]) => {
    if (file instanceof URL && file.pathname.endsWith('/time-cue-weights.json')) {
      throw Object.assign(new Error('Missing weight file'), { code: 'ENOENT' });
    }
    return Reflect.apply(original, fs, [file, ...options]);
  });
  syncBuiltinESMExports();
  try {
    const { detectTimeCue: detectWithoutWeights }: typeof import('../../src/retrieve/time-cues.ts') =
      await import(new URL('../../src/retrieve/time-cues.ts?missing-weights', import.meta.url).href);
    assert.equal(detectWithoutWeights('这周末有什么计划？', ts, timezone).kind, 'range');
    assert.equal(detectWithoutWeights('我今天很累', ts, timezone).kind, 'none');
  } finally {
    read.mock.restore();
    syncBuiltinESMExports();
  }
});

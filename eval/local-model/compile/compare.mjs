import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { privateJson, privateRoot } from './run.mjs';
import { summarizeLabels } from './score.mjs';
import { ordinaryLabels } from './suite.mjs';

const parseJson = (file) => JSON.parse(readFileSync(file, 'utf8'));
const labelStatuses = ['pass', 'omitted', 'wrong_source', 'wrong_tier', 'wrong_state'];

function rootReport(root) {
  const summary = parseJson(join(root, 'summary.json'));
  const packet = parseJson(join(root, 'packet.json'));
  if (summary.packetId !== packet.packetId || summary.suiteHash !== packet.suiteHash || summary.protocol !== packet.protocol) {
    throw new Error('Run summary does not match its packet.');
  }
  return { summary, packet };
}

export function finalMarks(packet, review) {
  const { labels, critical, totals } = packet.results;
  if (!review) return { totals, labels, critical, reviewed: false, omissions: null, unsupportedAdditions: null };
  const plain = (value) => value && typeof value === 'object' && !Array.isArray(value);
  if (review.packetId !== packet.packetId || review.reviewed !== true || !Array.isArray(review.unsupportedAdditions) ||
      !plain(review.labels) || !plain(review.critical)) {
    throw new Error('Invalid semantic review or mismatched packet ID.');
  }
  const updateLabels = structuredClone(labels);
  for (const [id, status] of Object.entries(review.labels)) {
    if (!updateLabels[id] || !labelStatuses.includes(status)) throw new Error('Invalid ordinary label review.');
    updateLabels[id].status = status === 'omitted' ? 'unmatched' : status;
  }
  const updateCritical = structuredClone(critical);
  for (const [id, status] of Object.entries(review.critical)) {
    if (!updateCritical[id] || !['pass', 'fail'].includes(status) || updateCritical[id].fixed) {
      throw new Error('Invalid or fixed critical check review.');
    }
    updateCritical[id].status = status;
    updateCritical[id].reason = 'semantic_review';
  }
  if (Object.values(updateCritical).some((item) => item.status === 'review')) throw new Error('A critical check still needs review.');

  const additionKeys = new Set();
  for (const addition of review.unsupportedAdditions) {
    const stage = packet.stages[addition?.session];
    if (!stage || !['gist', 'detail', 'condition', 'alias', 'profile'].includes(addition.field) ||
      (addition.field === 'profile' ? addition.item !== 'profile' : !stage.items.some((item) => item.id === addition.item)) ||
      typeof addition.claim !== 'string' || !addition.claim.trim()) throw new Error('Invalid unsupported addition.');
    const unique = [addition.session, addition.item, addition.field, addition.claim.trim()].join('|');
    if (additionKeys.has(unique)) throw new Error('Duplicate unsupported addition.');
    additionKeys.add(unique);
  }

  const updatedTotals = summarizeLabels(updateLabels);
  return {
    totals: updatedTotals, labels: updateLabels, critical: updateCritical, reviewed: true,
    omissions: updatedTotals.unmatched.length, unsupportedAdditions: review.unsupportedAdditions,
  };
}

export function compare(local, cloud, reviews = []) {
  if (local.summary.lane !== 'local' || cloud.summary.lane !== 'cloud' || local.packet.suiteHash !== cloud.packet.suiteHash ||
    local.packet.protocol !== cloud.packet.protocol || local.packet.packetId === cloud.packet.packetId) {
    throw new Error('Expected distinct local and cloud runs of the same frozen suite and protocol.');
  }
  if (!Array.isArray(reviews) || reviews.some((review) => ![local.packet.packetId, cloud.packet.packetId].includes(review?.packetId)) ||
    new Set(reviews.map((review) => review.packetId)).size !== reviews.length) throw new Error('Review packet IDs must match this pair.');
  const forPacket = (slot) => finalMarks(slot.packet, reviews.find((row) => row.packetId === slot.packet.packetId));
  const localMarks = forPacket(local);
  const cloudMarks = forPacket(cloud);
  const ordinaryGap = cloudMarks.totals.clauses.passed - localMarks.totals.clauses.passed;
  const total = ordinaryLabels.length;
  const ordinaryWithinTolerance = ordinaryGap * 100 <= total * 5;
  const criticalFailed = (lane) => Object.entries(lane.critical).filter(([, check]) => check.status === 'fail').map(([id]) => id);
  const criticalFailures = { local: criticalFailed(localMarks), cloud: criticalFailed(cloudMarks) };
  const incomplete = !!(local.packet.operational.length || cloud.packet.operational.length);
  const reviewed = localMarks.reviewed && cloudMarks.reviewed;
  const fixedLocalFailure = Object.values(localMarks.critical).some((check) => check.fixed && check.status === 'fail');
  const advance = incomplete ? 'incomplete' : fixedLocalFailure ? 'blocked' : !reviewed ? 'review_pending'
    : criticalFailures.local.length || !ordinaryWithinTolerance ? 'blocked' : 'eligible';
  const withTiming = (slot, marks) => ({
    ...marks,
    unsupportedAdditionCount: marks.unsupportedAdditions?.length ?? null,
    operational: slot.packet.operational,
    totalsByTask: slot.summary.totals,
    drainsBySession: Object.fromEntries(Object.entries(slot.summary.timings).map(([id, result]) => [id, result.wallMs])),
  });
  return {
    suiteHash: local.packet.suiteHash, protocol: local.packet.protocol, advance,
    ordinaryGapPp: Number((ordinaryGap * 100 / total).toFixed(2)), ordinaryWithinTolerance,
    criticalFailures, local: withTiming(local, localMarks), cloud: withTiming(cloud, cloudMarks),
  };
}

function main() {
  const { values } = parseArgs({ options: {
    help: { type: 'boolean' }, local: { type: 'string' }, cloud: { type: 'string' }, reviews: { type: 'string' },
  } });
  if (values.help) {
    console.log('Usage: node eval/local-model/compile/compare.mjs --local <run-root> --cloud <run-root> [--reviews <private-json>]');
    return;
  }
  const { local: localRoot, cloud: cloudRoot } = values;
  if (!localRoot || !cloudRoot) throw new Error('Both completed run roots are required.');
  const local = rootReport(localRoot);
  const cloud = rootReport(cloudRoot);
  const result = compare(local, cloud, values.reviews ? parseJson(values.reviews) : []);
  const root = privateRoot('valise-compile-review-');
  privateJson(root, 'blind-pair.json', [local.packet, cloud.packet].sort((a, b) => a.packetId.localeCompare(b.packetId)));
  privateJson(root, 'comparison.json', result);
  console.log(JSON.stringify({ root, advance: result.advance, ordinaryGapPp: result.ordinaryGapPp }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { main(); } catch {
    console.error('Could not compare the compile benchmark runs. Verify the two run roots and review format.');
    process.exitCode = 1;
  }
}

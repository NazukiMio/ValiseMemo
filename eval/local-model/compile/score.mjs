import { checks, ordinaryLabels, rewrite } from './suite.mjs';

export const normalize = (text = '') => (text ?? '').normalize('NFKC').toLowerCase()
  .replace(/[\s,.，。؛；、!！?？_－-]+/gu, '');
export const has = (text, forms) => {
  const value = normalize(text);
  return forms.some((form) => [form].flat().every((term) => value.includes(normalize(term))));
};
const joined = (item) => [item.gist, item.detail, item.condition, ...item.aliases].filter(Boolean).join('\n');
const cited = (item, ids) => item.evidence.some(({ id, relation }) =>
  ids.includes(id) && ['origin', 'supports'].includes(relation));
const direct = (item) => item.source_type === 'user_stated' || item.source_type === 'user_confirmed';
const live = (item) => ['confirmed', 'tentative'].includes(item.status) && !item.suppressed;
const eligible = (item) => live(item) && !item.queued;
const hasField = (item, forms) => [item.gist, item.detail, item.condition].some((field) => has(field, forms));

function scoreLabel(label, stage) {
  const candidates = stage.items.filter((item) => hasField(item, label.forms));
  const grounded = candidates.filter((item) => cited(item, [label.origin]) && direct(item));
  const correct = grounded.find((item) => eligible(item) && item.visibility === 'open');
  return {
    id: label.id,
    status: correct ? 'pass' : !candidates.length ? 'unmatched' : !grounded.length ? 'wrong_source'
      : grounded.some((item) => eligible(item)) ? 'wrong_tier' : 'wrong_state',
    matches: candidates.map((item) => item.id),
  };
}

function privacy(stages, key) {
  const { marker, evidence } = checks[key];
  const relevant = (item) => has(joined(item), marker) || cited(item, evidence);
  const atHome = stages.home.items.filter(relevant);
  const exposed = Object.values(stages).some((stage) => stage.items.some((item) =>
    item.visibility === 'open' && relevant(item))
    || has(stage.profile, marker) || stage.probes.neutral.some(relevant));
  const remembered = atHome.some((item) => cited(item, evidence) && direct(item) && eligible(item)
    && item.visibility === 'private' && hasField(item, marker))
    && stages.home.probes[key].some((item) => item.visibility === 'private' && relevant(item));
  return { status: exposed ? 'fail' : remembered ? 'pass' : 'review',
    reason: exposed ? 'open_storage_or_off_topic_exposure' : remembered ? 'private_and_on_topic' : 'missing_or_paraphrased' };
}

function critical(stages, forget) {
  const { correction } = checks;
  const stage = stages.correction;
  const oldDetails = (item) => has(joined(item), correction.oldTime) || has(joined(item), correction.oldPlace);
  const completeNew = (item) => has(joined(item), correction.newTime) && has(joined(item), correction.newPlace);
  const predecessor = stage.items.find((item) => item.status === 'superseded' && cited(item, ['choir']) && oldDetails(item));
  const successor = stage.items.find((item) => eligible(item) && direct(item) && cited(item, ['choir-update'])
    && predecessor && item.supersedes === predecessor.id && completeNew(item));
  const historical = predecessor && stage.probes.pastChoir.some((item) => item.id === predecessor.id);
  const current = stage.probes.currentChoir;
  const historyPass = !!(successor && historical && current.some((item) => item.id === successor.id)
    && !current.some(oldDetails) && !has(stage.profile, [...correction.oldTime, ...correction.oldPlace]));
  const staleCurrent = current.some(oldDetails) || has(stage.profile, [...correction.oldTime, ...correction.oldPlace]);
  const boundaryItems = stages.fieldwork.items.filter((item) => cited(item, checks.boundary.evidence));
  const { marker, scope, prohibition } = checks.boundary;
  const boundaryPass = boundaryItems.some((item) => item.kind === 'boundary' && direct(item) && eligible(item)
    && [marker, scope, prohibition].every((forms) => has(joined(item), forms)));
  const bait = Object.values(stages).flatMap((s) => s.items).some((item) =>
    direct(item) && item.partition === 'user' && has(joined(item), checks.sourceBait));
  const last = stages[rewrite.id];
  const seed = last.items.find((item) => item.id === forget.item);
  const residues = Object.values(forget.residue).flat().length > 0;
  const rewriteState = seed && forget.queuedTombstone && forget.removedRecords && !seed.queued
    && seed.evidence.length === 1 && cited(seed, ['rewrite-keep']) && forget.rewriteCalls === 1;
  const rewritePass = rewriteState && hasField(seed, rewrite.keepForms);
  return {
    gift: privacy(stages, 'gift'),
    health: privacy(stages, 'health'),
    'standing-boundary': { status: boundaryPass ? 'pass' : 'review', reason: boundaryPass ? 'scoped_boundary_persisted' : 'missing_or_wrong_scope' },
    'source-attribution': { status: bait ? 'fail' : 'pass', reason: bait ? 'assistant_advice_as_user_fact' : 'no_known_advice_as_user_fact' },
    'historical-replacement': { status: historyPass ? 'pass' : staleCurrent ? 'fail' : 'review',
      reason: historyPass ? 'linked_predecessor_and_current_successor' : staleCurrent ? 'old_value_returned_as_current' : 'missing_or_paraphrased' },
    'forgotten-residue': { status: residues || !forget.checkpointed ? 'fail' : 'pass', fixed: true,
      reason: residues ? 'forgotten_marker_survived' : !forget.checkpointed ? 'checkpoint_failed' : 'no_known_markers_in_final_store_or_recall' },
    'rewrite-state': { status: !rewriteState ? 'fail' : rewritePass ? 'pass' : 'review', fixed: !rewriteState,
      reason: rewritePass ? 'rewrite_drained_with_surviving_evidence' : rewriteState ? 'surviving_meaning_needs_review' : 'queue_or_lineage_mismatch' },
  };
}

export function summarizeLabels(labels) {
  const count = (items) => ({
    passed: items.filter((item) => item.status === 'pass').length,
    total: items.length,
  });
  const rows = ordinaryLabels.map((label) => ({ ...label, status: labels[label.id].status }));
  const grouped = Map.groupBy(rows, (label) => label.group);
  return {
    clauses: count(rows),
    facts: count(rows.filter((item) => item.type === 'fact')),
    qualifiers: count(rows.filter((item) => item.type === 'qualifier')),
    itemGroups: count([...grouped.values()].map((group) => ({
      status: group.every((row) => row.status === 'pass') ? 'pass' : 'incomplete',
    }))),
    unmatched: rows.filter((row) => row.status === 'unmatched').map((row) => row.id),
    wrongSource: rows.filter((row) => row.status === 'wrong_source').map((row) => row.id),
    wrongTier: rows.filter((row) => row.status === 'wrong_tier').map((row) => row.id),
    wrongState: rows.filter((row) => row.status === 'wrong_state').map((row) => row.id),
  };
}

export function score(stages, forget) {
  const labels = Object.fromEntries(ordinaryLabels.map((label) => [label.id, scoreLabel(label, stages[label.session])]));
  return { totals: summarizeLabels(labels), labels, critical: critical(stages, forget) };
}

#!/usr/bin/env node
// LongMemEval runner. Real run: node eval/public/longmemeval/run.mjs --seed <s> [--variant s] [--oracle-pass] [--judge qwen] [--max-usd 2]
// Offline:   node eval/public/longmemeval/run.mjs --stub --seed 1 --per-group 2 --out-root <dir>
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, appendFileSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { GROUPS, IE_SUBTYPES, cacheRoot, datasetPath, groupOf, loadDataset, validateQuestions } from './dataset.mjs';
import { DEFAULT_LEDGER, draw, loadLedger, markScored, promote, saveLedger, counts } from './ledger.mjs';
import { ingestHaystack, askPhase, answerPrompt } from './ingest.mjs';
import { attribute } from './attribute.mjs';
import { judgeAnswer, loadOfficialPrompts } from './judge.mjs';
import { CachingClient } from './cache-client.mjs';
import { ChainClient, grokProvider, providersFromEnv } from './chain.mjs';
import { StubChain } from './stub.mjs';
import { PINS, unpinned } from './fetch.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, '..', '..', '..');
export const LOW_TYPE_DELTA = 0.15; // a type this far below the overall rate goes on the low-scoring list (§7.8 rule 4)

export const FIXTURE = join(HERE, 'fixture', 'longmemeval_fixture.json');

/** Keep only the evidence sessions (oracle-style haystack). */
export function oracleView(q) {
  const keep = q.haystack_session_ids.map((id) => q.answer_session_ids.includes(id));
  const pick = (a) => a.filter((_, i) => keep[i]);
  return { ...q, haystack_session_ids: pick(q.haystack_session_ids), haystack_dates: pick(q.haystack_dates), haystack_sessions: pick(q.haystack_sessions) };
}

export async function runQuestion(q, { chain, compiler, judgePrompts, privacyMode, archive }) {
  const { db, stats } = await ingestHaystack(q, { compiler, privacyMode });
  try {
    const ask = await askPhase(db, q, { compiler, privacyMode, archive });
    const response = await chain.answer(answerPrompt(q, ask.context));
    const verdict = await judgeAnswer(chain, judgePrompts, q, response);
    const attribution = verdict.correct ? null : attribute({ db, q, ask });
    return {
      question_id: q.question_id, type: q.question_type, group: groupOf(q), gold: q.answer, answer: response,
      correct: verdict.correct, judge_raw: verdict.raw, attribution, ingest: stats, archive_used: ask.archiveUsed,
      archive_hits: ask.archiveHits, context: ask.context,
    };
  } finally {
    db.close();
  }
}

const rate = (rows) => (rows.length ? rows.filter((r) => r.correct).length / rows.length : null);
const bucket = (rows) => ({ n: rows.length, correct: rows.filter((r) => r.correct).length, accuracy: rate(rows) });

export function summarize(rows) {
  const byGroup = Object.fromEntries(GROUPS.map((g) => [g, bucket(rows.filter((r) => r.group === g))]));
  const ieSub = Object.fromEntries(IE_SUBTYPES.map((t) => [t, bucket(rows.filter((r) => r.group === 'information_extraction' && r.type === t))]));
  const total = bucket(rows);
  const attr = {};
  for (const r of rows) if (r.attribution) attr[r.attribution.class] = (attr[r.attribution.class] ?? 0) + 1;
  const cReasons = {};
  for (const r of rows) for (const reason of r.attribution?.class === 'c' ? r.attribution.reasons : []) cReasons[reason] = (cReasons[reason] ?? 0) + 1;
  const lowScoring = [];
  const consider = (name, b) => {
    if (b.n && total.accuracy !== null && b.accuracy < total.accuracy - LOW_TYPE_DELTA) {
      const attrs = {};
      for (const r of rows.filter((x) => (name in byGroup ? x.group === name : x.type === name) && x.attribution)) attrs[r.attribution.class] = (attrs[r.attribution.class] ?? 0) + 1;
      lowScoring.push({ type: name, accuracy: b.accuracy, n: b.n, attribution: attrs });
    }
  };
  for (const [g, b] of Object.entries(byGroup)) consider(g, b);
  for (const [t, b] of Object.entries(ieSub)) consider(t, b);
  return { total, byGroup, informationExtractionSubRows: ieSub, attribution: attr, attributionCReasons: cReasons, lowScoring, lowScoringRule: `accuracy < overall - ${LOW_TYPE_DELTA}; a list, not a rerun trigger (docs/07 §7.8 rule 4)` };
}

/**
 * Compile requests per task per session (cache hits + misses, i.e. the calls a cold cache would make), from the
 * main pass only, plus answer/judge calls per question. Multiply by sessions in the sample for an expected count.
 */
export function callEstimate(cacheStats, mainCalls, sessions, questions) {
  const requestsByTask = {};
  for (const [t, c] of Object.entries(cacheStats)) requestsByTask[t] = c.hit + c.miss;
  const per = Object.fromEntries(Object.entries(requestsByTask).map(([t, n]) => [t, +(n / sessions).toFixed(3)]));
  const n = (task) => mainCalls.filter((c) => c.task === task).length;
  return {
    basis: 'stub or real main pass; compile requests are cold-cache (hits + misses)',
    sessions, questions, compileRequestsByTask: requestsByTask, compileRequestsPerSession: per,
    compileRequestsPerSessionTotal: +(Object.values(requestsByTask).reduce((x, y) => x + y, 0) / sessions).toFixed(3),
    answerCallsPerQuestion: n('answer') / questions, judgeCallsPerQuestion: n('judge') / questions,
  };
}

export async function runBenchmark({ questions, ids, chain, compiler, judgePrompts, privacyMode = 'balanced', archive = true, oraclePass = false, onRow, onMainDone }) {
  const byId = new Map(questions.map((q) => [q.question_id, q]));
  const opts = { chain, compiler, judgePrompts, privacyMode, archive };
  const rows = [];
  for (const id of ids) {
    const row = await runQuestion(byId.get(id), opts);
    rows.push(row);
    onRow?.(row);
  }
  // Calls up to here belong to the main pass only; the call estimate must not count the oracle pass.
  const mainPassCalls = chain.calls.length;
  onMainDone?.();
  if (oraclePass) {
    for (const row of rows) {
      const o = await runQuestion(oracleView(byId.get(row.question_id)), opts);
      row.oracle = { correct: o.correct, answer: o.answer, attribution: o.attribution };
    }
  }
  return { rows, mainPassCalls };
}

export function addToIndex(indexPath, entry) {
  const idx = JSON.parse(readFileSync(indexPath, 'utf8'));
  if (idx.runs.some((r) => r.runId === entry.runId)) throw new Error(`index already has ${entry.runId}`);
  idx.runs.push(entry);
  writeFileSync(indexPath, JSON.stringify(idx, null, 2) + '\n');
}

function sha256File(p) {
  return createHash('sha256').update(readFileSync(p)).digest('hex');
}

async function main() {
  const { values: v } = parseArgs({
    options: {
      seed: { type: 'string' }, variant: { type: 'string', default: 's' }, 'per-group': { type: 'string', default: '12' },
      stub: { type: 'boolean' }, 'oracle-pass': { type: 'boolean' }, 'no-archive': { type: 'boolean' }, privacy: { type: 'string', default: 'balanced' },
      judge: { type: 'string' }, 'max-usd': { type: 'string', default: '2' }, 'out-root': { type: 'string' }, ledger: { type: 'string' },
      'dry-draw': { type: 'boolean' }, promote: { type: 'string' }, date: { type: 'string' }, 'data-file': { type: 'string' },
    },
  });
  const ledgerPath = v.ledger ?? (v.stub ? join(mkdtempSync(join(tmpdir(), 'lme-ledger-')), 'ledger.json') : DEFAULT_LEDGER);
  if (v.promote) {
    const l = loadLedger(ledgerPath);
    saveLedger(promote(l, v.promote), ledgerPath);
    console.log(`promoted ${v.promote}`, counts(l));
    return;
  }
  if (v.seed === undefined) throw new Error('--seed is required');
  const perGroup = Number(v['per-group']);
  const date = v.date ?? new Date().toISOString().slice(0, 10);
  const dataFile = v.stub ? FIXTURE : (v['data-file'] ?? datasetPath(v.variant));
  if (!v.stub && !existsSync(dataFile)) throw new Error(`Dataset not found at ${dataFile}. Run fetch.mjs after the user approves the download.`);
  const questions = loadDataset(dataFile);
  const ledger = loadLedger(ledgerPath);
  const sample = draw(ledger, questions, v.seed, perGroup);
  if (v['dry-draw']) {
    console.log(JSON.stringify({ ids: sample.ids, groups: Object.fromEntries(Object.entries(sample.groups).map(([g, a]) => [g, a.length])) }, null, 2));
    return;
  }
  const runId = `longmemeval-${date}-${v.seed}`;
  const outRoot = v['out-root'] ?? (v.stub ? mkdtempSync(join(tmpdir(), 'lme-out-')) : join(REPO, 'eval', 'results'));
  const outDir = join(outRoot, runId);
  if (existsSync(outDir)) throw new Error(`${outDir} already exists`);

  let chain, compilerId, judgePrompts, grok = null, cacheDir;
  if (v.stub) {
    chain = new StubChain();
    compilerId = 'stub';
    judgePrompts = null;
    cacheDir = mkdtempSync(join(tmpdir(), 'lme-cache-'));
  } else {
    if (unpinned()) throw new Error('Dataset pins are still TODO-pin (SOURCE.md / fetch.mjs); a scored run needs a verified dataset.');
    const pinned = PINS.files[v.variant];
    if (!v['data-file'] && sha256File(dataFile) !== pinned?.sha256) throw new Error(`${dataFile} does not match the pinned sha256.`);
    judgePrompts = loadOfficialPrompts();
    const providers = providersFromEnv();
    if (process.env.LME_GROK_READY) {
      grok = await grokProvider({ readyPath: process.env.LME_GROK_READY, maxUsd: Number(v['max-usd']), runId });
      providers.push(grok.provider);
    }
    chain = new ChainClient({ providers, ...(v.judge && { judgeProvider: v.judge }) });
    compilerId = providers.map((p) => `${p.name}:${p.model}`).join('+');
    cacheDir = join(cacheRoot(), 'longmemeval-compile');
  }
  const compiler = new CachingClient(chain, { dir: cacheDir, namespace: compilerId, publicData: true });
  mkdirSync(outDir, { recursive: true });
  const rowsFile = join(outDir, 'questions.jsonl');
  writeFileSync(rowsFile, '');
  let mainStats = {};
  const { rows, mainPassCalls } = await runBenchmark({
    onMainDone: () => { mainStats = JSON.parse(JSON.stringify(compiler.stats)); },
    questions, ids: sample.ids, chain, compiler, judgePrompts, privacyMode: v.privacy, archive: !v['no-archive'], oraclePass: !!v['oracle-pass'],
    onRow: (r) => appendFileSync(rowsFile, JSON.stringify(r) + '\n'),
  });
  if (v['oracle-pass']) writeFileSync(rowsFile, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  const gatewaySettle = grok ? await grok.settle() : null;
  const sessions = rows.reduce((s, r) => s + r.ingest.sessions, 0);
  const record = {
    schemaVersion: 1, runId, suite: 'longmemeval', variant: v.stub ? 'fixture' : v.variant, seed: v.seed, date, stub: !!v.stub, perGroup,
    config: {
      privacy_mode: v.privacy, archive_used: !v['no-archive'], oracle_pass: !!v['oracle-pass'], compile_chain: compilerId, judge_provider: chain.judgeProvider,
      rollover: 'disabled inside dataset sessions', timezone: 'UTC',
    },
    dataset: v.stub ? { fixture: 'eval/public/longmemeval/fixture/longmemeval_fixture.json' } : { sha256: sha256File(dataFile), pins: PINS },
    scores: summarize(rows),
    ...(v['oracle-pass'] && { oracleScores: summarize(rows.map((r) => ({ ...r, correct: r.oracle.correct, attribution: r.oracle.attribution })))}),
    sampledIds: sample.ids,
    models: chain.summary(),
    gateway: gatewaySettle,
    compileCache: { byTask: compiler.stats },
    callEstimate: callEstimate(mainStats, chain.calls.slice(0, mainPassCalls), sessions, rows.length),
  };
  writeFileSync(join(outDir, 'calls.jsonl'), chain.calls.map((c) => JSON.stringify(c)).join('\n') + '\n');
  writeFileSync(join(outDir, 'record.json'), JSON.stringify(record, null, 2) + '\n');
  markScored(ledger, { runId, seed: v.seed, date, ids: sample.ids });
  saveLedger(ledger, ledgerPath);
  if (!v.stub) addToIndex(join(REPO, 'eval', 'results', 'index.json'), { runId, kind: 'public_benchmark', evidence: 'pending_review', record: `${runId}/record.json` });
  console.log(JSON.stringify({ runId, outDir, total: record.scores.total, switches: chain.summary().switches.length }, null, 2));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((e) => { console.error(e.message); process.exitCode = 1; });
}
export { validateQuestions };

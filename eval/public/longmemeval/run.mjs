#!/usr/bin/env node
// LongMemEval runner. Real run: node eval/public/longmemeval/run.mjs --seed <s> [--chain alibaba,qwen] [--judge alibaba] [--concurrency 6] [--oracle-pass] [--max-usd 2]
// Continue a stopped run: --resume <runDir>. Partial record from a run dir: partial.mjs <runDir>.
// Offline:   node eval/public/longmemeval/run.mjs --stub --seed 1 --per-group 2 --out-root <dir>
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { GROUPS, IE_SUBTYPES, cacheRoot, datasetPath, groupOf, loadDataset, validateQuestions } from './dataset.mjs';
import { DEFAULT_LEDGER, draw, loadLedger, markScored, promote, register, saveLedger, counts } from './ledger.mjs';
import { ingestHaystack, askPhase, answerPrompt } from './ingest.mjs';
import { attribute } from './attribute.mjs';
import { judgeAnswer, loadOfficialPrompts } from './judge.mjs';
import { CachingClient } from './cache-client.mjs';
import { ChainClient, RunHalted, extraBodyTag, grokProvider, providersFromEnv, resolveExtraBodies } from './chain.mjs';
import { runWithQuestion } from './calllog.mjs';
import { FILES, Monitor, appendJsonl, buildRecord, readJsonl, readManifest, writeManifest } from './progress.mjs';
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

export async function runQuestion(q, { chain, compiler, judgePrompts, privacyMode, archive, onSession }) {
  const { db, stats } = await ingestHaystack(q, { compiler, privacyMode, onSession });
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

/** Run `fn` over items with at most n in flight. The first real failure halts the chain so in-flight work ends, then rethrows. */
async function pool(items, n, chain, fn) {
  const queue = [...items];
  let fatal = null;
  const worker = async () => {
    while (!fatal && queue.length) {
      const item = queue.shift();
      try {
        await fn(item);
      } catch (e) {
        if (!(e instanceof RunHalted)) fatal ??= e;
        chain.halt?.(e.message);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(n, items.length)) }, worker));
  if (fatal) throw fatal;
}

/**
 * Main pass over the not-yet-finished ids (`done`: id -> row from earlier attempts), then the optional oracle pass.
 * Questions run `concurrency` at a time, each with its own store; rows come back in sampled-id order.
 */
export async function runBenchmark({
  questions, ids, chain, compiler, judgePrompts, privacyMode = 'balanced', archive = true, oraclePass = false, concurrency = 1,
  done = new Map(), oracleDone = new Set(), attempt = 1, monitor, onRow, onOracle, onMainDone,
}) {
  const byId = new Map(questions.map((q) => [q.question_id, q]));
  const opts = { chain, compiler, judgePrompts, privacyMode, archive };
  const rows = new Map(done);
  await pool(ids.filter((id) => !rows.has(id)), concurrency, chain, async (id) => {
    monitor?.begin(id);
    const r = await runWithQuestion(id, () => runQuestion(byId.get(id), { ...opts, onSession: (d, of) => monitor?.session(id, d, of) }));
    const row = { ...r, attempt };
    rows.set(id, row);
    monitor?.done(row);
    onRow?.(row);
  });
  // Calls up to here belong to the main pass only; the call estimate must not count the oracle pass.
  const mainPassCalls = chain.calls.length;
  onMainDone?.();
  if (oraclePass) {
    await pool(ids.filter((id) => !oracleDone.has(id)), concurrency, chain, async (id) => {
      const o = await runWithQuestion(id, () => runQuestion(oracleView(byId.get(id)), opts));
      onOracle?.({ question_id: id, correct: o.correct, answer: o.answer, attribution: o.attribution, attempt });
    });
  }
  return { rows: ids.map((id) => rows.get(id)).filter(Boolean), mainPassCalls };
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

/** Stable JSON form (sorted keys) so a stored value can be compared with a new one. */
function extraBodiesCanon(map) {
  const canon = (v) => (Array.isArray(v) ? v.map(canon) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canon(v[k])])) : v);
  return canon(map);
}

function chainNames(spec, env) {
  if (spec) return spec.split(',').map((x) => x.trim()).filter(Boolean);
  return ['alibaba', 'qwen', ...(env.LME_GROK_READY ? ['grok'] : [])];
}

async function main() {
  const { values: v } = parseArgs({
    options: {
      seed: { type: 'string' }, variant: { type: 'string' }, 'per-group': { type: 'string' },
      stub: { type: 'boolean' }, 'oracle-pass': { type: 'boolean' }, 'no-archive': { type: 'boolean' }, privacy: { type: 'string' },
      judge: { type: 'string' }, 'max-usd': { type: 'string', default: '2' }, 'out-root': { type: 'string' }, ledger: { type: 'string' },
      'dry-draw': { type: 'boolean' }, promote: { type: 'string' }, date: { type: 'string' }, 'data-file': { type: 'string' },
      concurrency: { type: 'string', default: '6' }, chain: { type: 'string' }, 'timeout-ms': { type: 'string', default: '120000' },
      retries: { type: 'string', default: '3' }, 'extra-body': { type: 'string', multiple: true }, heartbeat: { type: 'string', default: '60' }, resume: { type: 'string' },
    },
  });
  const ledgerPath = v.ledger ?? (v.stub ? join(mkdtempSync(join(tmpdir(), 'lme-ledger-')), 'ledger.json') : DEFAULT_LEDGER);
  if (v.promote) {
    const l = loadLedger(ledgerPath);
    saveLedger(promote(l, v.promote), ledgerPath);
    console.log(`promoted ${v.promote}`, counts(l));
    return;
  }
  const resumeDir = v.resume ? resolve(v.resume) : null;
  const prior = resumeDir ? readManifest(resumeDir) : null;
  if (prior) {
    // Resume continues with the stored seed and config; a flag that disagrees is an error, not a silent override.
    const same = (flag, a, b) => { if (a !== undefined && String(a) !== String(b)) throw new Error(`--${flag} ${a} disagrees with the run being resumed (${b}).`); };
    same('seed', v.seed, prior.seed); same('variant', v.variant, prior.variant); same('per-group', v['per-group'], prior.perGroup);
    same('privacy', v.privacy, prior.config.privacy_mode); same('judge', v.judge, prior.config.judge_provider); same('date', v.date, prior.date);
    if (v['no-archive'] !== undefined && !v['no-archive'] !== prior.config.archive_used) throw new Error('--no-archive disagrees with the run being resumed.');
    if (v['oracle-pass'] !== undefined && !!v['oracle-pass'] !== prior.config.oracle_pass) throw new Error('--oracle-pass disagrees with the run being resumed.');
    if (v.chain !== undefined && v.chain !== prior.config.chain.join(',')) throw new Error(`--chain disagrees with the run being resumed (${prior.config.chain.join(',')}).`);
    if (v.stub && !prior.stub) throw new Error('--stub disagrees with the run being resumed.');
  } else if (v.seed === undefined) throw new Error('--seed is required');
  const stub = prior ? prior.stub : !!v.stub;
  if (stub && v['extra-body']) throw new Error('--extra-body has no effect with --stub.');
  const seed = prior?.seed ?? v.seed;
  const variant = prior?.variant ?? v.variant ?? 's';
  const perGroup = prior?.perGroup ?? Number(v['per-group'] ?? 6);
  const privacy = prior?.config.privacy_mode ?? v.privacy ?? 'balanced';
  const archive = prior ? prior.config.archive_used : !v['no-archive'];
  const oraclePass = prior ? prior.config.oracle_pass : !!v['oracle-pass'];
  const date = prior?.date ?? v.date ?? new Date().toISOString().slice(0, 10);
  const concurrency = Math.max(1, Number(v.concurrency));
  const dataFile = stub ? FIXTURE : (v['data-file'] ?? datasetPath(variant));
  if (!stub && !existsSync(dataFile)) throw new Error(`Dataset not found at ${dataFile}. Run fetch.mjs after the user approves the download.`);
  const questions = loadDataset(dataFile);
  const ledger = loadLedger(ledgerPath);
  // A resumed run keeps its stored ids. The ledger is untouched by any partial run, so those ids are still unused.
  const sampledIds = prior ? prior.sampledIds : (() => {
    const sample = draw(ledger, questions, seed, perGroup);
    if (v['dry-draw']) {
      console.log(JSON.stringify({ ids: sample.ids, groups: Object.fromEntries(Object.entries(sample.groups).map(([g, a]) => [g, a.length])) }, null, 2));
      return null;
    }
    return sample.ids;
  })();
  if (!sampledIds) return;
  if (prior) register(ledger, questions);
  const runId = prior?.runId ?? `longmemeval-${date}-${seed}`;
  const outRoot = v['out-root'] ?? (stub ? mkdtempSync(join(tmpdir(), 'lme-out-')) : join(REPO, 'eval', 'results'));
  const outDir = resumeDir ?? join(outRoot, runId);
  if (!prior && existsSync(outDir)) throw new Error(`${outDir} already exists`);

  let judgePrompts = null, grok = null, cacheDir, providers = null, names = null, extraBodies = {};
  if (stub) {
    cacheDir = mkdtempSync(join(tmpdir(), 'lme-cache-'));
  } else {
    if (unpinned()) throw new Error('Dataset pins are still TODO-pin (SOURCE.md / fetch.mjs); a scored run needs a verified dataset.');
    const pinned = PINS.files[variant];
    if (!v['data-file'] && sha256File(dataFile) !== pinned?.sha256) throw new Error(`${dataFile} does not match the pinned sha256.`);
    judgePrompts = loadOfficialPrompts();
    names = chainNames(prior ? prior.config.chain.join(',') : v.chain, process.env);
    extraBodies = resolveExtraBodies(names, v['extra-body'] ?? [], process.env);
    const configured = Object.fromEntries(providersFromEnv(process.env, undefined, { timeoutMs: Number(v['timeout-ms']), extraBodies }).map((p) => [p.name, p]));
    if (!v.chain && !prior) names = names.filter((n) => n === 'grok' || configured[n]);
    for (const n of names) if (n !== 'grok' && !configured[n]) throw new Error(`Provider ${n} is not configured (see README.md for LME_* variables).`);
    if (names.includes('grok') && !process.env.LME_GROK_READY) throw new Error('Provider grok needs LME_GROK_READY.');
    providers = [];
    for (const n of names) {
      if (n === 'grok') {
        grok = await grokProvider({ readyPath: process.env.LME_GROK_READY, maxUsd: Number(v['max-usd']), runId });
        providers.push(grok.provider);
      } else providers.push(configured[n]);
    }
    cacheDir = join(cacheRoot(), 'longmemeval-compile');
  }
  const compilerId = stub ? 'stub' : providers.map((p) => `${p.name}:${p.model}${p.extraBody ? `#${extraBodyTag(p.extraBody)}` : ''}`).join('+');
  const judgeName = stub ? 'stub' : (prior?.config.judge_provider ?? v.judge ?? providers[0].name);
  const storedExtra = prior?.config.extra_body ?? {};
  if (prior && JSON.stringify(storedExtra) !== JSON.stringify(stub ? {} : extraBodiesCanon(extraBodies))) throw new Error(`Extra request body differs from the run being resumed (stored: ${JSON.stringify(storedExtra)}); pass the same --extra-body or env value.`);
  if (prior && prior.config.compile_chain !== compilerId) throw new Error(`Compile chain ${compilerId} differs from the run being resumed (${prior.config.compile_chain}).`);

  mkdirSync(outDir, { recursive: true });
  const manifest = prior ?? {
    runId, seed: String(seed), variant: stub ? 'fixture' : variant, date, stub, perGroup, sampledIds,
    config: {
      privacy_mode: privacy, archive_used: archive, oracle_pass: oraclePass, compile_chain: compilerId, chain: stub ? ['stub'] : names, judge_provider: judgeName,
      extra_body: stub ? {} : extraBodiesCanon(extraBodies),
      rollover: 'disabled inside dataset sessions', timezone: 'UTC',
    },
    dataset: stub ? { fixture: 'eval/public/longmemeval/fixture/longmemeval_fixture.json' } : { sha256: sha256File(dataFile), pins: PINS },
    attempts: [],
  };
  const doneRows = new Map(readJsonl(join(outDir, FILES.questions)).filter((r) => sampledIds.includes(r.question_id)).map((r) => [r.question_id, r]));
  const oracleDone = new Set(readJsonl(join(outDir, FILES.oracle)).map((o) => o.question_id));
  const attemptNo = manifest.attempts.length + 1;
  const attemptRec = { n: attemptNo, startedAt: new Date().toISOString(), concurrency, skipped: [...doneRows.keys()] };
  manifest.attempts.push(attemptRec);
  writeManifest(outDir, manifest);

  const monitor = new Monitor({ total: sampledIds.length });
  monitor.finished = doneRows.size;
  const onRecord = (event, rec) => {
    appendJsonl(join(outDir, FILES.calls), { event, ...rec });
    monitor.record(event, rec);
  };
  const chain = stub ? new StubChain({ onRecord }) : new ChainClient({ providers, judgeProvider: judgeName, attempts: Number(v.retries), onRecord });
  const compiler = new CachingClient(chain, { dir: cacheDir, namespace: compilerId, publicData: true });
  const dieAfter = stub ? Number(process.env.LME_STUB_DIE_AFTER ?? 0) : 0; // test hook: SIGKILL self after N rows
  let finishedNow = 0;
  const hb = Number(v.heartbeat) > 0 ? setInterval(() => monitor.heartbeat(), Number(v.heartbeat) * 1000) : null;
  hb?.unref();
  console.error(`[start] ${runId} attempt ${attemptNo}: ${sampledIds.length - doneRows.size} to run, ${doneRows.size} already finished, concurrency ${concurrency}, chain ${manifest.config.chain.join(',')}, judge ${judgeName}`);
  let mainStats = {}, result = null, failure = null;
  try {
    result = await runBenchmark({
      questions, ids: sampledIds, chain, compiler, judgePrompts, privacyMode: privacy, archive, oraclePass, concurrency, done: doneRows, oracleDone, attempt: attemptNo, monitor,
      onMainDone: () => { mainStats = JSON.parse(JSON.stringify(compiler.stats)); },
      onRow: (r) => {
        appendJsonl(join(outDir, FILES.questions), r);
        if (dieAfter && ++finishedNow >= dieAfter) process.kill(process.pid, 'SIGKILL');
      },
      onOracle: (o) => appendJsonl(join(outDir, FILES.oracle), o),
    });
  } catch (e) {
    failure = e;
  } finally {
    if (hb) clearInterval(hb);
  }
  attemptRec.endedAt = new Date().toISOString();
  attemptRec.compileCache = compiler.stats;
  if (!failure) {
    const mine = result.rows.filter((r) => r.attempt === attemptNo);
    const sessions = mine.reduce((sum, r) => sum + r.ingest.sessions, 0);
    if (sessions) attemptRec.callEstimate = { ...callEstimate(mainStats, chain.calls.slice(0, result.mainPassCalls), sessions, mine.length), attempt: attemptNo };
  }
  writeManifest(outDir, manifest);
  if (failure) {
    const record = buildRecord(outDir, summarize);
    writeFileSync(join(outDir, FILES.record), JSON.stringify(record, null, 2) + '\n');
    console.error(`Run stopped: ${failure.message} Evidence so far is in ${outDir} (${record.finished.questions}/${record.finished.of} questions); continue with --resume ${outDir}. The ledger was not changed.`);
    process.exitCode = 1;
    return;
  }
  const gatewaySettle = grok ? await grok.settle() : null;
  const record = buildRecord(outDir, summarize, { gateway: gatewaySettle });
  writeFileSync(join(outDir, FILES.record), JSON.stringify(record, null, 2) + '\n');
  if (!record.complete) throw new Error('Run finished but the record is incomplete; not marking the ledger.');
  markScored(ledger, { runId, seed, date, ids: sampledIds });
  saveLedger(ledger, ledgerPath);
  if (!stub && !v['out-root']) addToIndex(join(REPO, 'eval', 'results', 'index.json'), { runId, kind: 'public_benchmark', evidence: 'pending_review', record: `${runId}/record.json` });
  console.log(JSON.stringify({ runId, outDir, total: record.scores.total, switches: record.models.switches.length, attempts: record.attempts.length }, null, 2));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((e) => { console.error(e.message); process.exitCode = 1; });
}
export { validateQuestions };

import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadDataset, parseDate } from './dataset.mjs';
import { ingestHaystack, askPhase, answerPrompt, sessionOrder } from './ingest.mjs';
import { attribute, evidenceItemIds } from './attribute.mjs';
import { CachingClient } from './cache-client.mjs';
import { StubChain } from './stub.mjs';
import { FIXTURE, oracleView, summarize } from './run.mjs';

const qs = loadDataset(FIXTURE);
const byId = Object.fromEntries(qs.map((q) => [q.question_id, q]));
const compilerFor = (chain) => new CachingClient(chain, { dir: mkdtempSync(join(tmpdir(), 'lme-t-')), namespace: 'stub', publicData: true });

test('sessions replay in timestamp order with dataset dates as session start', async () => {
  const q = { ...byId['fx-m1'], haystack_dates: [...byId['fx-m1'].haystack_dates].reverse(), haystack_session_ids: [...byId['fx-m1'].haystack_session_ids].reverse(), haystack_sessions: [...byId['fx-m1'].haystack_sessions].reverse() };
  assert.deepEqual(sessionOrder(q).map((s) => s.id), ['filler_a', 'ev_m1a', 'ev_m1b']);
  const chain = new StubChain();
  const { db, stats } = await ingestHaystack(q, { compiler: compilerFor(chain) });
  const rows = db.prepare('SELECT host_session_id h, start_ts t, end_reason r FROM sessions ORDER BY start_ts').all();
  assert.deepEqual(rows.map((r) => r.h), ['filler_a', 'ev_m1a', 'ev_m1b']);
  assert.deepEqual(rows.map((r) => r.t), q.haystack_dates.map(parseDate).sort((a, b) => a - b));
  assert.equal(stats.sessions, 3);
  assert.equal(stats.rollovers, 0);
  const evidence = evidenceItemIds(db, ['ev_m1a', 'ev_m1b']);
  assert.equal(evidence.length, 2, 'stub compile made one item per evidence user turn');
  db.close();
});

test('the answer model sees only profile, memory block, archive hits and the question', async () => {
  const q = byId['fx-u1'];
  const chain = new StubChain();
  const compiler = compilerFor(chain);
  const { db } = await ingestHaystack(q, { compiler });
  const ask = await askPhase(db, q, { compiler });
  const p = answerPrompt(q, ask.context);
  assert.match(p.user, /<memory-profile>/);
  assert.match(p.user, /Question: Which harbor town hosts my sailing club\?/);
  assert.ok(!p.user.includes('quiet weekend activity'), 'filler session text is not injected wholesale');
  assert.equal(ask.archiveUsed, true);
  assert.match(p.user, /Marlowe/);
  const off = await askPhase(db, { ...q, question_date: q.question_date }, { compiler, archive: false });
  assert.ok(!off.context.includes('<archive-lookup>'));
  assert.equal(off.archiveUsed, false);
  db.close();
});

test('attribution: a (assistant-only evidence, no item), d (in context), b (not a candidate), c (gate reason)', async () => {
  const chain = new StubChain();
  const compiler = compilerFor(chain);
  const qa = byId['fx-a1'];
  const { db: dbA } = await ingestHaystack(qa, { compiler });
  const askA = await askPhase(dbA, qa, { compiler, archive: false });
  assert.deepEqual(attribute({ db: dbA, q: qa, ask: askA }).class, 'a');
  dbA.close();

  const q = byId['fx-u1'];
  const { db } = await ingestHaystack(q, { compiler });
  const ask = await askPhase(db, q, { compiler });
  const item = evidenceItemIds(db, q.answer_session_ids)[0];
  const inCtx = attribute({ db, q, ask: { ...ask, profileItemIds: [item] } });
  assert.equal(inCtx.class, 'd');
  const base = { ...ask, profileItemIds: [], injectionId: 'none' };
  assert.equal(attribute({ db, q, ask: { ...base, observations: [] } }).class, 'b');
  const c = attribute({ db, q, ask: { ...base, observations: [{ stage: 'candidate', channel: 'words', item_id: item }, { stage: 'gate', item_id: item, decision: 'privacy' }] } });
  assert.deepEqual([c.class, c.reasons], ['c', ['privacy']]);
  const budget = attribute({ db, q, ask: { ...base, observations: [{ stage: 'candidate', channel: 'words', item_id: item }, { stage: 'gate', item_id: item, decision: 'pass' }] } });
  assert.deepEqual(budget.reasons, ['budget_or_rank']);
  assert.equal(attribute({ db, q: byId['fx-abs1_abs'], ask }).class, 'abstention');
  db.close();
});

test('oracle view keeps only evidence sessions; summarize lists a low-scoring type', () => {
  const o = oracleView(byId['fx-m1']);
  assert.deepEqual(o.haystack_session_ids, ['ev_m1a', 'ev_m1b']);
  const rows = [
    ...Array.from({ length: 6 }, () => ({ group: 'multi_session', type: 'multi-session', correct: true, attribution: null })),
    ...Array.from({ length: 4 }, () => ({ group: 'temporal', type: 'temporal-reasoning', correct: false, attribution: { class: 'c', reasons: ['privacy'] } })),
  ];
  const s = summarize(rows);
  assert.equal(s.total.accuracy, 0.6);
  assert.deepEqual(s.lowScoring.map((x) => x.type), ['temporal']);
  assert.deepEqual(s.attribution, { c: 4 });
  assert.deepEqual(s.attributionCReasons, { privacy: 4 });
});

test('CLI stub run: writes record + jsonl, marks ids scored, a second run with the same ledger draws fresh ids', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lme-cli-'));
  const ledger = join(dir, 'ledger.json');
  const script = fileURLToPath(new URL('./run.mjs', import.meta.url));
  const run = (seed) => spawnSync(process.execPath, [script, '--stub', '--seed', seed, '--per-group', '1', '--ledger', ledger, '--out-root', dir, '--date', '2026-01-01', '--oracle-pass'], { encoding: 'utf8' });
  const r1 = run('a');
  assert.equal(r1.status, 0, r1.stderr);
  const rec = JSON.parse(readFileSync(join(dir, 'longmemeval-2026-01-01-a', 'record.json'), 'utf8'));
  for (const k of ['scores', 'models', 'config', 'dataset', 'compileCache', 'callEstimate', 'oracleScores', 'sampledIds']) assert.ok(k in rec, k);
  assert.equal(rec.config.privacy_mode, 'balanced');
  assert.equal(rec.config.archive_used, true);
  assert.ok(existsSync(join(dir, 'longmemeval-2026-01-01-a', 'questions.jsonl')));
  const led = JSON.parse(readFileSync(ledger, 'utf8'));
  assert.equal(Object.values(led.entries).filter((e) => e.status === 'scored').length, 5);
  const r2 = run('b');
  assert.equal(r2.status, 0, r2.stderr);
  const rec2 = JSON.parse(readFileSync(join(dir, 'longmemeval-2026-01-01-b', 'record.json'), 'utf8'));
  assert.equal(rec2.sampledIds.filter((id) => rec.sampledIds.includes(id)).length, 0);
  const r3 = run('c'); // only 2 abstention ids exist; a third draw of 1 per group still works for 1? needs 1 left in each group
  assert.notEqual(r3.status, 0, 'abstention pool (2) exhausted after two runs');
  assert.match(r3.stderr, /Not enough unused/);
  const r4 = spawnSync(process.execPath, [script, '--stub', '--seed', 'a', '--no-archive', '--per-group', '1', '--ledger', join(dir, 'l2.json'), '--out-root', dir, '--date', '2026-02-02'], { encoding: 'utf8' });
  assert.equal(r4.status, 0, r4.stderr);
  assert.equal(JSON.parse(readFileSync(join(dir, 'longmemeval-2026-02-02-a', 'record.json'), 'utf8')).config.archive_used, false);
});

test('empty turns are skipped and the question phase never runs before the last session', async () => {
  const q = structuredClone(byId['fx-u1']);
  q.haystack_sessions[1].push({ role: 'user', content: '   ' });
  q.question_date = '2023/05/10 (Wed) 01:00'; // earlier than the evidence session stamp (10:00 same day)
  const chain = new StubChain();
  const compiler = compilerFor(chain);
  const { db, stats } = await ingestHaystack(q, { compiler });
  assert.equal(stats.userTurns, 2);
  await askPhase(db, q, { compiler });
  const last = db.prepare('SELECT start_ts t FROM sessions ORDER BY start_ts DESC LIMIT 1').get().t;
  assert.ok(last >= parseDate('2023/05/10 (Wed) 10:00'));
  db.close();
});

test('extract-judge copies templates exactly from a python-shaped source and refuses a wrong hash', async () => {
  const { extractTemplates, build } = await import('./extract-judge.mjs');
  const { writeFileSync } = await import('node:fs');
  const src = [
    'def get_anscheck_prompt(task, question, answer, response, abstention=False):',
    '    if not abstention:',
    "        if task in ['a-one', 'a-two']:",
    '            template = "T1 {} \\n {} {}"',
    "        elif task == 'b':",
    '            template = "T2 its {} {} {}"',
    '    else:',
    '        template = "T3 {} {} {}"',
    '    return template',
    '',
    "if __name__ == '__main__':",
    '    template = "NOT THIS {} {} {}"',
  ].join('\n');
  assert.deepEqual(extractTemplates(src), { 'a-one': 'T1 {} \n {} {}', 'a-two': 'T1 {} \n {} {}', b: "T2 its {} {} {}", abstention: 'T3 {} {} {}' });
  const p = join(mkdtempSync(join(tmpdir(), 'lme-x-')), 'e.py');
  writeFileSync(p, src);
  assert.throws(() => build(p), /sha256 mismatch/);
});

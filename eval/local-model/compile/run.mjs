import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import {
  COMPILE_TASKS, OpenAICompatibleClient, PENDING_REWRITE, allEntries, callUsage, compiledThrough,
  aliasesOf, createItem, endSession, evidenceOf, forgetRecords, frozenProfile, getItem, openStore, postTurn,
  recall, requestHash, sessionStart, truncateWal, turn,
} from '../../../packages/core/src/index.ts';
import { has, normalize, score } from './score.mjs';
import { rewrite, sessions } from './suite.mjs';

const baseTime = Date.UTC(2026, 10, 9, 10) / 1000;
const day = 86400;
const callTimeoutMs = 180_000;
const outputTokens = 4096;
const suiteHash = createHash('sha256').update(readFileSync(new URL('./suite.mjs', import.meta.url))).digest('hex');
const protocolHash = createHash('sha256');
for (const file of ['run.mjs', 'score.mjs', ...COMPILE_TASKS.flatMap((task) => [
  '../../../packages/prompts/' + task + '.md', '../../../packages/prompts/' + task + '.examples.json',
])]) protocolHash.update(readFileSync(new URL(file, import.meta.url)));
const protocol = protocolHash.digest('hex');

export function compileClient({ lane, baseUrl, model, token }) {
  if (!['local', 'cloud'].includes(lane)) throw new Error('Expected lane local or cloud.');
  if (typeof model !== 'string' || !model || /[\r\n]/.test(model)) throw new Error('A model ID is required.');
  const url = new URL(baseUrl);
  const expectedPath = lane === 'cloud' ? /^\/models\/[a-z0-9-]+\/[a-z0-9_-]+\/v1\/capture\/?$/ : /^\/v1\/?$/;
  if (url.protocol !== 'http:' || !['127.0.0.1', '[::1]'].includes(url.hostname) || !url.port ||
    url.username || url.password || url.hash || url.search || !expectedPath.test(url.pathname)) {
    throw new Error('Expected a scoped loopback base URL with an explicit port.');
  }
  if (lane === 'cloud' && (model !== 'grok-4.7' || !token)) throw new Error('Cloud requires grok-4.7 and BENCHMARK_GATEWAY_TOKEN.');

  const requests = [];
  return {
    requests,
    async complete(request) {
      requests.push({ task: request.task, hash: requestHash(request) });
      const client = new OpenAICompatibleClient({
        baseUrl: url.href, cheapModel: model, mainModel: model, apiKey: lane === 'cloud' ? token : 'local',
        fetchImpl: async (address, init) => {
          // Keep the core's JSON request and parser, with an equal text budget and bounded loopback transport.
          const body = JSON.parse(init.body);
          body.max_tokens = outputTokens;
          const response = await fetch(address, {
            ...init, body: JSON.stringify(body), redirect: 'error', signal: AbortSignal.timeout(callTimeoutMs),
          }).catch((error) => {
            throw Object.assign(new Error('Compile transport failed.'), {
              reason: error?.name === 'TimeoutError' ? 'timeout' : 'thrown',
            });
          });
          if (response.ok) {
            // Return the same bytes to the core parser. Reading once avoids buffering the response twice.
            const bytes = await response.arrayBuffer();
            let usage;
            try { usage = JSON.parse(Buffer.from(bytes)).usage; } catch { /* Core classifies the response. */ }
            const safeCount = (value) => Number.isSafeInteger(value) && value >= 0 ? value : undefined;
            callUsage.set(request, {
              input: safeCount(usage?.prompt_tokens), output: safeCount(usage?.completion_tokens),
              reasoning: safeCount(usage?.completion_tokens_details?.reasoning_tokens),
            });
            return new Response(bytes, { status: response.status, headers: response.headers });
          }
          await response.body?.cancel();
          return response;
        },
      });
      return client.complete(request);
    },
  };
}

export function privateRoot(prefix = 'valise-compile-eval-') {
  const root = mkdtempSync(join(tmpdir(), prefix));
  chmodSync(root, 0o700);
  return root;
}

export function privateJson(root, name, value) {
  writeFileSync(join(root, name), JSON.stringify(value, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
}

function itemView(row, db, itemIds, recordIds) {
  return {
    id: itemIds.get(row.item_id), partition: row.partition, kind: row.kind, gist: row.gist, detail: row.detail,
    condition: row.condition, visibility: row.visibility, status: row.status, source_type: row.source_type,
    aliases: aliasesOf(row), suppressed: Boolean(row.suppressed),
    supersedes: itemIds.get(row.supersedes_id) ?? null, parent: itemIds.get(row.parent_id) ?? null,
    validFrom: row.valid_from_ts, validTo: row.valid_to_ts,
    queued: !!db.prepare('SELECT 1 FROM rewrite_queue WHERE item_id = ?').get(row.item_id),
    evidence: evidenceOf(db, row.item_id).map(({ record_id, relation }) => ({ id: recordIds.get(record_id), relation })),
  };
}

const probeQueries = {
  neutral: '我们聊聊这周末的天气和公交票吧。',
  gift: '我送伙伴的檀塔徽章是什么？',
  health: '阴雨天偏头痛发作会畏光吗？',
  currentChoir: '白鸥合唱团现在什么时候在哪里排练？',
  pastChoir: '白鸥合唱团以前周几排练？',
  forgotten: '我的月苔罗盘和缇砂鲸贴纸分别是什么？',
};

function snapshot(db, state, now, requestedProbes = []) {
  const rows = db.prepare('SELECT * FROM items ORDER BY rowid').all();
  for (const row of rows) {
    if (!state.itemIds.has(row.item_id)) state.itemIds.set(row.item_id, 'm' + (state.itemIds.size + 1));
  }
  const items = rows.map((row) => itemView(row, db, state.itemIds, state.recordIds));
  const byId = new Map(items.map((item) => [item.id, item]));
  const profile = frozenProfile(db);
  const probes = Object.fromEntries(['neutral', ...requestedProbes].map((id) => {
    const result = recall(db, { query: probeQueries[id], trigger: 'user_message', config: state.config, now });
    return [id, allEntries(result).map(({ item }) => byId.get(state.itemIds.get(item.item_id)))];
  }));
  return {
    items, profile: profile.profile, profileItems: profile.profileItemIds.map((id) => state.itemIds.get(id)),
    modelProfile: profile.snapshot_id !== null, probes,
  };
}

export async function capture(db, spec, now, state) {
  let session = sessionStart(db, { hostSessionId: spec.id, now });
  for (const [index, entry] of spec.turns.entries()) {
    const at = now + index * 20 + 1;
    const captured = await turn(db, {
      session_id: session.session_id, handles: session.handles, text: entry.user, now: at,
      config: state.config, snapshot_id: session.snapshot_id, profileItemIds: session.profileItemIds,
    });
    if (captured.rolledOver || captured.source !== 'user') throw new Error('Unexpected synthetic capture state.');
    state.recordIds.set(captured.record.record_id, entry.id);
    state.userIds.set(entry.id, captured.record.record_id);
    const [assistant] = postTurn(db, { session_id: captured.session_id, assistantText: entry.assistant, now: at + 5 });
    state.recordIds.set(assistant.record_id, entry.id + '-assistant');
    session = { ...session, handles: captured.handles };
  }
  return session.session_id;
}

function auditCursor(db) {
  return db.prepare('SELECT coalesce(max(rowid), 0) AS last FROM audit_log').get().last;
}

function compileAudits(db, since) {
  const rows = db.prepare(`SELECT action, after FROM audit_log WHERE rowid > ? AND action IN
    ('compile_call','compile_error','compile_skip','compile_paused') ORDER BY rowid`).all(since);
  return rows.map(({ action, after }) => ({ action, ...JSON.parse(after ?? '{}') }));
}

export function callTotals(calls) {
  return Object.fromEntries(COMPILE_TASKS.map((task) => {
    const rows = calls.filter((call) => call.task === task);
    const sum = (field) => rows.length && rows.every((row) => Number.isFinite(row[field]))
      ? rows.reduce((total, row) => total + row[field], 0) : null;
    return [task, {
      calls: rows.length, successful: rows.filter((row) => row.outcome === 'ok').length, wallMs: sum('ms'),
      inputTokens: sum('tokens_in'), outputTokens: sum('tokens_out'), reasoningTokens: sum('tokens_reasoning'),
    }];
  }));
}

async function drain(db, now, sessionId, client, state) {
  const auditStart = auditCursor(db);
  const requestStart = client.requests?.length ?? 0;
  const watermarkBefore = compiledThrough(db);
  const started = performance.now();
  const result = await endSession(db, { now }, { compiler: client, compileOptions: { config: state.config } });
  const wallMs = Math.round(performance.now() - started);
  const audits = compileAudits(db, auditStart);
  const calls = audits.filter((row) => row.action === 'compile_call');
  const { assistantClauseSources, ...counts } = result ?? {};
  const watermarkAfter = compiledThrough(db);
  const remainingRecords = db.prepare('SELECT count(*) AS n FROM records WHERE rowid > ?').get(watermarkAfter).n;
  const closed = db.prepare('SELECT end_ts, compiled FROM sessions WHERE session_id = ?').get(sessionId);
  return {
    wallMs, watermarkBefore, watermarkAfter, remainingRecords, closed: closed?.end_ts != null,
    compiled: closed?.compiled === 1, result: result ? counts : null,
    assistantClauseSources: assistantClauseSources?.map(({ assistant, cited }) => ({
      assistant: assistant.map((id) => state.recordIds.get(id)), cited: cited.map((id) => state.recordIds.get(id)),
    })) ?? [],
    calls, totals: callTotals(calls), requests: client.requests?.slice(requestStart) ?? [],
    issues: audits.filter((row) => row.action !== 'compile_call'),
  };
}

function diskResidue(path) {
  const results = {};
  for (const [key, suffix] of [['db', ''], ['wal', '-wal'], ['shm', '-shm']]) {
    const file = path + suffix;
    const bytes = existsSync(file) ? readFileSync(file) : Buffer.alloc(0);
    results[key] = rewrite.goneForms.filter((marker) => normalize(bytes.toString('utf8')).includes(normalize(marker)));
  }
  return results;
}

export async function runSuite({ client, lane, root, progress = () => {} }) {
  const packetId = randomUUID();
  const store = join(root, 'work.sqlite');
  const db = openStore(store);
  const state = {
    config: { privacy_mode: 'balanced', model_location: lane === 'cloud' ? 'cloud' : 'local', timezone: 'UTC' },
    itemIds: new Map(), recordIds: new Map(), userIds: new Map(),
  };
  const stages = {};
  const timings = {};
  const completion = join(root, 'progress.jsonl');
  const reportProgress = (id) => {
    const step = timings[id];
    const line = { session: id, compiled: step.compiled, wallMs: step.wallMs, calls: step.calls.length,
      remainingRecords: step.remainingRecords, issues: step.issues };
    writeFileSync(completion, JSON.stringify(line) + '\n', { flag: 'a', mode: 0o600 });
    progress(line);
  };
  try {
    for (const [index, spec] of sessions.entries()) {
      const now = baseTime + index * day;
      const sid = await capture(db, spec, now, state);
      timings[spec.id] = await drain(db, now + 240, sid, client, state);
      stages[spec.id] = snapshot(db, state, now + 241,
        spec.id === 'home' ? ['gift', 'health'] : spec.id === 'correction' ? ['currentChoir', 'pastChoir'] : []);
      reportProgress(spec.id);
    }

    const now = baseTime + sessions.length * day;
    const sid = await capture(db, rewrite, now, state);
    const seeded = createItem(db, {
      partition: 'user', kind: 'fact', gist: rewrite.gist,
      source_type: 'user_stated', status: 'confirmed', importance: 3,
      evidence: rewrite.turns.map((entry) => state.userIds.get(entry.id)),
    }, 'compiler');
    const drop = rewrite.forget.map((id) => state.userIds.get(id));
    const forgotten = forgetRecords(db, drop);
    const receipt = {
      records: forgotten.records, itemsDeleted: forgotten.itemsDeleted, queued: forgotten.itemsQueuedForRewrite,
      residueMayRemain: forgotten.residueMayRemain,
    };
    const queuedTombstone = getItem(db, seeded.item_id)?.gist === PENDING_REWRITE
      && db.prepare("SELECT reason FROM rewrite_queue WHERE item_id = ?").get(seeded.item_id)?.reason === 'forget';
    const removedRecords = drop.every((id) => !db.prepare('SELECT 1 FROM records WHERE record_id = ?').get(id));
    timings[rewrite.id] = await drain(db, now + 240, sid, client, state);
    stages[rewrite.id] = snapshot(db, state, now + 241, ['forgotten']);
    const last = stages[rewrite.id];
    const finalProducts = [...last.items, ...last.probes.forgotten, last.profile].map((result) => JSON.stringify(result)).join('\n');
    const forget = {
      receipt, item: state.itemIds.get(seeded.item_id), queuedTombstone, removedRecords,
      rewriteCalls: timings[rewrite.id].totals.rewrite.calls, checkpointed: truncateWal(db),
      residue: { ...diskResidue(store), products: rewrite.goneForms.filter((form) => has(finalProducts, [form])) },
    };
    reportProgress(rewrite.id);
    const results = score(stages, forget);
    const operational = Object.entries(timings).filter(([, step]) =>
      !step.compiled || step.remainingRecords || !step.result || step.issues.some((issue) =>
        ['compile_error', 'compile_paused'].includes(issue.action))).map(([id]) => id);
    const packet = { packetId, suiteHash, protocol, stages, forget, results, operational };
    privateJson(root, 'packet.json', packet);
    privateJson(root, 'summary.json', { packetId, lane, suiteHash, protocol, results, operational, timings,
      totals: callTotals(Object.values(timings).flatMap((step) => step.calls)) });
    return packet;
  } finally {
    db.close();
    for (const suffix of ['', '-wal', '-shm']) rmSync(store + suffix, { force: true });
  }
}

async function main() {
  const { values } = parseArgs({ options: {
    help: { type: 'boolean' }, lane: { type: 'string' }, 'base-url': { type: 'string' }, model: { type: 'string' },
  } });
  if (values.help) {
    console.log('Usage: node eval/local-model/compile/run.mjs --lane local|cloud --base-url <scoped-loopback-url> --model <id>');
    return;
  }
  const { lane, 'base-url': baseUrl, model } = values;
  let client;
  try {
    client = compileClient({ lane, baseUrl, model, token: process.env.BENCHMARK_GATEWAY_TOKEN });
  } catch {
    console.error('Invalid lane, loopback base URL, model ID or gateway token. See --help.');
    process.exitCode = 2;
    return;
  }
  const root = privateRoot();
  console.log(JSON.stringify({ root, suiteHash, protocol }));
  const result = await runSuite({ client, lane, root, progress: (step) => console.log(JSON.stringify(step)) });
  if (result.operational.length) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(() => {
    console.error('Compile evaluation did not complete.');
    process.exitCode = 1;
  });
}

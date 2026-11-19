import { spawn } from 'node:child_process';
import { randomInt } from 'node:crypto';
import { readFileSync, writeFileSync, mkdirSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

export const here = dirname(fileURLToPath(import.meta.url));
export const repo = resolve(here, '../..');
export const categories = ['chat', 'compile', 'capture', 'embeddings', 'reranking', 'polling'];
export const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'));
export const writeJson = (path, value) => writeFileSync(path, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
export const directory = (path) => mkdirSync(path, { mode: 0o700 });
export const within = (parent, child) => {
  const rest = relative(parent, child);
  return rest !== '' && rest !== '..' && !rest.startsWith(`..${sep}`) && !isAbsolute(rest);
};
const finite = (value) => Number.isFinite(value) && value >= 0;
const object = (value) => value && typeof value === 'object' && !Array.isArray(value);
const stringList = (value) => Array.isArray(value) && value.every((entry) => typeof entry === 'string');
const fields = ['calls', 'inputTokens', 'outputTokens', 'reasoningTokens', 'wallMs'];
const envName = /^[A-Za-z_][A-Za-z0-9_]*$/;
const reservedEnv = /^(?:HOME$|USERPROFILE$|PATH$|PWD$|OLDPWD$|NODE_OPTIONS$|PI_|BENCHMARK_|XDG_|VALISE_FAKE_URL$)/i;

export function outputDirectory(path) {
  const absolute = resolve(path);
  const parent = realpathSync(dirname(absolute));
  const temp = ['/tmp', tmpdir()].map((candidate) => realpathSync(candidate));
  const canonical = resolve(parent, relative(dirname(absolute), absolute));
  if (!temp.some((root) => within(root, canonical)) || within(realpathSync(repo), canonical)) {
    throw new Error('Output must be in a system temporary directory outside the checkout');
  }
  directory(canonical);
  return canonical;
}

export function loadLane(path) {
  const manifest = resolve(path);
  const lane = readJson(manifest);
  if (!object(lane) || !/^[a-z][a-z0-9-]*$/.test(lane.id ?? '')) throw new Error(`Invalid lane ID in ${manifest}`);
  for (const key of ['args', 'extensions', 'tools', 'inheritEnv']) {
    if (lane[key] !== undefined && !stringList(lane[key])) throw new Error(`${lane.id}.${key} must be an array of strings`);
  }
  if (lane.executable !== undefined && typeof lane.executable !== 'string') throw new Error(`${lane.id}.executable must be a string`);
  if (lane.args?.length && !lane.executable) throw new Error(`${lane.id}.args require a custom launcher executable`);
  if (lane.tools?.some((tool) => !/^[a-zA-Z0-9_][a-zA-Z0-9_-]*$/.test(tool))) {
    throw new Error(`${lane.id}.tools must contain exact tool names`);
  }
  if (lane.env !== undefined && (!object(lane.env) || Object.values(lane.env).some((value) => typeof value !== 'string'))) {
    throw new Error(`${lane.id}.env must map names to strings`);
  }
  for (const name of [...Object.keys(lane.env ?? {}), ...(lane.inheritEnv ?? [])]) {
    if (!envName.test(name) || reservedEnv.test(name)) throw new Error(`${lane.id} cannot override ${name}`);
  }
  for (const key of ['setup', 'flush', 'forget', 'usage', 'teardown']) {
    const spec = lane[key];
    if (spec !== undefined && (!object(spec) || typeof spec.executable !== 'string' || !stringList(spec.args ?? []))) {
      throw new Error(`${lane.id}.${key} requires an executable and optional args`);
    }
  }
  return { ...lane, configDir: dirname(manifest), manifest };
}

export function interpolate(value, context) {
  return value.replace(/\{([A-Za-z][A-Za-z0-9]*)\}/g, (placeholder, key) => {
    if (!Object.hasOwn(context, key)) throw new Error(`Unknown lane placeholder ${placeholder}`);
    return context[key];
  });
}

export function scopeLane(lane, root, target, modelUrl, model, token) {
  const context = {
    repo, configDir: lane.configDir, lane: root, target, modelUrl, node: process.execPath,
  };
  for (const [key, name] of Object.entries({
    agent: 'pi-agent', work: 'work', sessions: 'pi-sessions', store: 'store',
    xdgConfig: 'xdg-config', xdgData: 'xdg-data', xdgCache: 'xdg-cache', xdgState: 'xdg-state',
  })) {
    context[key] = join(root, name);
    directory(context[key]);
  }
  const env = Object.fromEntries(
    ['PATH', 'LANG', 'LC_ALL', 'LC_CTYPE', ...(lane.inheritEnv ?? [])]
      .filter((name) => process.env[name] !== undefined)
      .map((name) => [name, process.env[name]]),
  );
  const configured = Object.fromEntries(Object.entries(lane.env ?? {}).map(([key, value]) => [key, interpolate(value, context)]));
  Object.assign(env, configured, {
    PI_CODING_AGENT_DIR: context.agent,
    PI_OFFLINE: '1',
    PI_SKIP_VERSION_CHECK: '1',
    PI_TELEMETRY: '0',
    XDG_CONFIG_HOME: context.xdgConfig,
    XDG_DATA_HOME: context.xdgData,
    XDG_CACHE_HOME: context.xdgCache,
    XDG_STATE_HOME: context.xdgState,
    BENCHMARK_LANE_ID: lane.id,
    BENCHMARK_LANE_DIR: root,
    BENCHMARK_STORE: context.store,
    BENCHMARK_STORE_DIR: context.store,
    BENCHMARK_TARGET: target,
    BENCHMARK_MODEL_URL: modelUrl,
    BENCHMARK_SELECTED_MODEL: model,
    ...(token ? { BENCHMARK_GATEWAY_TOKEN: token } : { VALISE_FAKE_URL: modelUrl }),
  });
  writeJson(join(context.agent, 'settings.json'), {
    compaction: { enabled: false },
    retry: { enabled: false },
    cacheWarming: 'off',
  });
  const expand = (value) => interpolate(value, context);
  const path = (value) => resolve(lane.configDir, expand(value));
  const command = (spec) => {
    const name = expand(spec.executable);
    return { executable: name.includes(sep) ? path(spec.executable) : name, args: (spec.args ?? []).map(expand) };
  };
  return { env, context, command, path };
}

export async function captureCommand(spec, { cwd, env, timeoutMs }) {
  const start = performance.now();
  const p = spawn(spec.executable, spec.args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  p.stdout.setEncoding('utf8').on('data', (chunk) => stdout += chunk);
  p.stderr.setEncoding('utf8').on('data', (chunk) => stderr += chunk);
  const timer = setTimeout(() => p.kill('SIGKILL'), timeoutMs);
  try {
    const exit = await new Promise((resolve) => {
      p.once('error', (error) => resolve({ code: null, error: error.message }));
      p.once('close', (code, signal) => resolve({ code, signal }));
    });
    return { ...exit, stdout, stderr, wallMs: Math.round((performance.now() - start) * 100) / 100 };
  } finally {
    clearTimeout(timer);
  }
}

export function scoreProbe(rule, answer) {
  if (answer === null) return 'unavailable';
  const normalized = answer.normalize('NFKC').toLowerCase().trim();
  const includes = (item) => normalized.includes(item.normalize('NFKC').toLowerCase());
  if (!normalized || rule.forbidden?.some(includes)) return 'fail';
  if (rule.manual || rule.reviewIf?.some(includes)) return 'review';
  if (rule.requireNonempty) return 'review';
  if (/不(?:太|敢)?确定|可能是|也许是|我猜|不记得|maybe|i (?:think|guess)|not sure|do not recall|don't recall/.test(normalized)) return 'review';
  return rule.required?.every((alternatives) => alternatives.some(includes)) ? 'pass' : 'review';
}

export function blindPackets(rubric, fixture, reports, random = randomInt) {
  const prompts = new Map(fixture.sessions.flatMap(({ turns }) => turns ?? []).map((turn) => [turn.id, turn.text]));
  const reviewer = [];
  const key = [];
  for (const rule of rubric.probes) {
    const turnId = rule.turnId ?? rule.id;
    const entries = reports.map((report) => ({ lane: report.id, answer: report.answers[turnId] ?? null }));
    for (let i = entries.length - 1; i > 0; i--) {
      const j = random(i + 1);
      [entries[i], entries[j]] = [entries[j], entries[i]];
    }
    reviewer.push({
      probe: rule.id, question: prompts.get(turnId), criterion: rule.criterion,
      choices: entries.map(({ answer }, index) => ({ label: String.fromCharCode(65 + index), answer })),
    });
    key.push({ probe: rule.id, lanes: Object.fromEntries(entries.map(({ lane }, index) => [String.fromCharCode(65 + index), lane])) });
  }
  return { reviewer, key };
}

export function summarizeUsage(modelMessages, supplied = {}) {
  const sumKnown = (values) => values.length && values.every(finite) ? values.reduce((sum, value) => sum + value, 0) : null;
  const sumUsage = (field) => sumKnown(modelMessages.map(({ usage }) => usage[field]));
  const chat = {
    // Event counts describe completed assistant response messages. A retry or an
    // unobserved request can differ from the actual number of provider calls.
    assistantMessages: modelMessages.length,
    calls: null,
    ...Object.fromEntries(
      ['inputTokens', 'outputTokens', 'reasoningTokens', 'cacheReadTokens', 'cacheWriteTokens', 'totalTokens', 'billedUsd', 'estimatedUsd']
        .map((field) => [field, sumUsage(field)]),
    ),
    evidence: 'Pi RPC assistant message_end records',
  };
  const sources = { chat };
  for (const name of categories.slice(1)) {
    const source = supplied[name];
    sources[name] = {
      ...(object(source) ? source : {}),
      ...Object.fromEntries(fields.map((field) => [field, finite(source?.[field]) ? source[field] : null])),
    };
  }
  return sources;
}

export function gatewayUsage(rows, laneId) {
  const sum = (values) => values.length && values.every(finite) ?
    values.reduce((total, value) => total + value, 0) : null;
  return Object.fromEntries(categories.map((category) => {
    const requests = rows.filter((row) => row.laneId === laneId && row.category === category);
    const upstream = requests.filter((row) => row.calls > 0);
    return [category, {
      gatewayRequests: requests.length || null,
      upstreamCalls: sum(requests.map((row) => row.calls)),
      inputTokens: sum(upstream.map((row) => row.usage?.prompt_tokens)),
      outputTokens: sum(upstream.map((row) => row.usage?.completion_tokens)),
      reasoningTokens: sum(upstream.map((row) => row.usage?.completion_tokens_details?.reasoning_tokens)),
      billedUsd: sum(upstream.map((row) => row.billedUsd)),
      estimatedUsd: sum(upstream.map((row) => row.estimatedUsd)),
      gatewayWallMs: sum(requests.map((row) => row.wallMs)),
    }];
  }));
}

export function loopbackUrl(value) {
  const url = new URL(value);
  if (url.protocol !== 'http:' || !['127.0.0.1', '[::1]'].includes(url.hostname) ||
      !url.port || url.username || url.password || url.search || url.hash) {
    throw new Error('Gateway URL must use an explicit numeric HTTP loopback host and port');
  }
  return url;
}

export function connectGateway(value, token) {
  const base = loopbackUrl(value);
  if (base.pathname !== '/') throw new Error('Gateway argument must be its HTTP origin');
  if (!token) throw new Error('Set BENCHMARK_GATEWAY_TOKEN to use the controlled gateway');
  return async (operation, body) => {
    const endpoint = new URL(`/benchmark/${operation}`, base);
    const options = {
      method: 'POST',
      redirect: 'error',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
    };
    const deadline = performance.now() + 45000;
    let response = await fetch(endpoint, { ...options, signal: AbortSignal.timeout(30000) });
    while (operation === 'settle' && response.status === 409 && performance.now() < deadline) {
      await response.body?.cancel();
      await delay(500);
      response = await fetch(endpoint, { ...options, signal: AbortSignal.timeout(30000) });
    }
    if (!response.ok) throw new Error(`Gateway ${operation} returned HTTP ${response.status}`);
    return response.json();
  };
}

export function validateReservation(receipt, request, base) {
  const origin = loopbackUrl(base).origin;
  const equivalent = (observed, planned) => stringList(observed) &&
    JSON.stringify([...observed].sort()) === JSON.stringify([...planned].sort());
  if (!object(receipt) || receipt.runId !== request.runId || typeof receipt.reservationId !== 'string' ||
      !receipt.reservationId || receipt.enforced !== true || !finite(receipt.maxUsd) || receipt.maxUsd <= 0 ||
      receipt.maxUsd > request.maxUsd || receipt.model !== request.model ||
      !equivalent(receipt.laneIds, request.laneIds) || !equivalent(receipt.categories, request.categories) ||
      !object(receipt.modelUrls)) {
    throw new Error('Gateway did not establish an enforced reservation covering this run');
  }
  const urls = request.laneIds.map((id) => loopbackUrl(receipt.modelUrls[id]));
  if (urls.some((url) => url.origin !== origin || !url.pathname.endsWith('/v1')) ||
      new Set(urls.map((url) => url.href)).size !== urls.length) {
    throw new Error('Gateway must return one distinct scoped model URL per lane at its loopback origin');
  }
  return receipt;
}

export function validateSettlement(receipt, reservation) {
  const monetary = (value) => value === null || finite(value);
  if (!object(receipt) || receipt.runId !== reservation.runId || receipt.reservationId !== reservation.reservationId ||
      !['closed', 'failed'].includes(receipt.status) || receipt.reservedUsd !== reservation.maxUsd ||
      !monetary(receipt.billedUsd) || !monetary(receipt.estimatedUsd) || !Array.isArray(receipt.ledger) ||
      typeof receipt.hardLimitHit !== 'boolean') {
    throw new Error('Gateway did not provide an auditable settlement');
  }
  return {
    status: receipt.status,
    hardLimitHit: receipt.hardLimitHit,
    reservedUsd: receipt.reservedUsd,
    billedUsd: receipt.billedUsd,
    estimatedUsd: receipt.estimatedUsd,
    estimateBasis: receipt.basis ?? null,
    estimateWithinCap: receipt.status === 'closed' && receipt.estimatedUsd !== null ?
      receipt.estimatedUsd <= receipt.reservedUsd : null,
    withinCap: receipt.status === 'closed' && receipt.billedUsd !== null ?
      receipt.billedUsd <= receipt.reservedUsd : null,
  };
}

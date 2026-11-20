import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { PiRpc } from './rpc.mjs';
import { startStub } from './stub.mjs';
import { localCaptureMaxTokens, localGptOssOrigin, startLocalGptOss } from './gateway/local-gpt-oss.mjs';
import {
  blindPackets, captureCommand, categories, connectGateway, directory, here, loadLane,
  gatewayUsage, outputDirectory, readJson, repo, scopeLane, scoreProbe, summarizeUsage, validateReservation,
  validateSettlement, within, writeJson,
} from './protocol.mjs';

const PINNED_PI = '1.5.2';
const STUB_MODEL = 'valise-fake/echo';
const piHarness = join(repo, 'eval/harnesses/pi');
const pinnedPi = join(piHarness, 'node_modules/.bin/pi');
const fakeProvider = join(piHarness, 'e2e/fake-provider.ts');
const systemPrompt = join(here, 'system.md');
const fixturePath = join(here, 'fixture.json');
const rubricPath = join(here, 'rubric.json');
const fixture = readJson(fixturePath);
const rubric = readJson(rubricPath);
const digest = (path) => createHash('sha256').update(readFileSync(path)).digest('hex');
const elapsed = (start) => Math.round((performance.now() - start) * 100) / 100;

function options() {
  const { values } = parseArgs({
    options: {
      lane: { type: 'string', multiple: true },
      output: { type: 'string' },
      stub: { type: 'boolean' },
      gateway: { type: 'string' },
      'local-gpt-oss': { type: 'string' },
      model: { type: 'string' },
      'max-usd': { type: 'string' },
      'timeout-ms': { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) {
    console.log('Usage: node eval/benchmark/run.mjs --lane <JSON> [--lane <JSON>] --output <new temp directory> --stub');
    console.log('Controlled paid mode: replace --stub with --gateway <loopback origin> --model benchmark/grok-4.7 [--max-usd <remaining cap>]');
    console.log('Local GPT-OSS mode: replace --stub with --local-gpt-oss <127.0.0.1 HTTP origin> --model <exact served ID>');
    return null;
  }
  const local = values['local-gpt-oss'] === undefined ? null : localGptOssOrigin(values['local-gpt-oss']);
  if (!values.lane?.length || !values.output || [values.stub, values.gateway, local].filter(Boolean).length !== 1) {
    throw new Error('Provide lane manifest(s), a new --output directory and exactly one of --stub, --gateway or --local-gpt-oss');
  }
  if (values.stub && values.model || values.gateway && !/^benchmark\/[A-Za-z0-9._-]+$/.test(values.model ?? '')) {
    throw new Error('Use the fixed model in --stub or specify the paid gateway model benchmark/<id>');
  }
  if (local && !/^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/.test(values.model ?? '')) {
    throw new Error('Specify the exact served model ID in --local-gpt-oss mode');
  }
  const timeoutMs = Number(values['timeout-ms'] ?? 300000);
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 600000) throw new Error('Invalid --timeout-ms');
  const maxUsd = Number(values['max-usd'] ?? 5);
  if (!Number.isFinite(maxUsd) || maxUsd <= 0 || maxUsd > 5 || (!values.gateway && values['max-usd'] !== undefined)) {
    throw new Error('--max-usd requires controlled paid mode and must be above 0 and at most 5');
  }
  const lanes = values.lane.map(loadLane);
  if (lanes.length > 26 || new Set(lanes.map(({ id }) => id)).size !== lanes.length) {
    throw new Error('Supply up to 26 distinct lane IDs');
  }
  return { ...values, lanes, timeoutMs, maxUsd, local, model: values.stub ? STUB_MODEL : local ? `benchmark/${values.model}` : values.model,
    ...(local && { localModel: values.model }) };
}

function helperOptions(scope, timeoutMs, extraEnv = {}) {
  return { cwd: scope.context.work, env: { ...scope.env, ...extraEnv }, timeoutMs };
}

async function runHelper(lane, key, scope, artifacts, timeoutMs, extraEnv = {}) {
  if (!lane[key]) return null;
  const result = await captureCommand(scope.command(lane[key]), helperOptions(scope, timeoutMs, extraEnv));
  writeFileSync(join(artifacts, `${key}.stdout`), result.stdout);
  writeFileSync(join(artifacts, `${key}.stderr`), result.stderr);
  if (result.code !== 0) throw new Error(`Lane ${lane.id} ${key} helper failed; see local artifacts`);
  let payload;
  try {
    payload = JSON.parse(result.stdout);
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new Error();
  } catch {
    throw new Error(`Lane ${lane.id} ${key} helper must return a JSON object`);
  }
  return { wallMs: result.wallMs, payload };
}

function piInvocation(lane, scope, config) {
  const cli = lane.executable ? scope.command(lane) : { executable: pinnedPi, args: [] };
  const extensions = [config.stub ? fakeProvider : join(here, 'gateway-provider.ts'),
    ...(lane.extensions ?? []).map(scope.path)];
  const flags = [
    '--mode', 'rpc', '--no-approve', '--no-context-files', '--no-skills', '--no-prompt-templates',
    '--no-extensions', '--no-mcp', '--no-tools', '--thinking', 'off',
    '--model', config.model, '--system-prompt', systemPrompt, '--session-dir', scope.context.sessions,
    ...((lane.tools ?? []).length ? ['--tools', lane.tools.join(',')] : []),
    ...extensions.flatMap((extension) => ['-e', extension]),
  ];
  return { cli, flags, extensions };
}

async function runPiSession(session, invocation, scope, report, artifacts, config, sessionIds) {
  const start = performance.now();
  const client = new PiRpc(invocation.cli.executable, [...invocation.cli.args, ...invocation.flags], {
    ...helperOptions(scope, config.timeoutMs), artifacts,
  });
  const entry = { id: session.id, turns: [] };
  report.sessions.push(entry);
  try {
    const state = await client.command('get_state');
    entry.startupMs = elapsed(start);
    entry.sessionId = state.sessionId;
    if (!entry.sessionId || sessionIds.has(entry.sessionId)) throw new Error('Pi session ID was repeated or unavailable');
    sessionIds.add(entry.sessionId);
    if (`${state.model?.provider}/${state.model?.id}` !== config.model || state.autoCompactionEnabled) {
      throw new Error('Pi session model or compaction differs from the paired benchmark settings');
    }
    const initial = await client.command('get_messages');
    if (!Array.isArray(initial?.messages) ||
        initial.messages.some(({ role }) => ['user', 'assistant', 'toolResult'].includes(role))) {
      throw new Error('Pi session started with prior chat messages');
    }

    for (const turn of session.turns) {
      const { answer, ...stats } = await client.prompt(turn.text);
      entry.turns.push({ id: turn.id, ...stats });
      report.answers[turn.id] = answer;
    }
    const endState = await client.command('get_state');
    if (endState.sessionId !== entry.sessionId || !endState.sessionFile) {
      throw new Error('Pi session transcript was unavailable or changed mid-session');
    }
    const transcript = realpathSync(endState.sessionFile);
    if (!within(scope.context.sessions, transcript)) throw new Error('Pi wrote a transcript outside the lane scope');
    entry.transcript = transcript;
  } finally {
    entry.close = await client.close();
  }
  if (entry.close.code !== 0) throw new Error(`Pi session ${session.id} failed during close`);
  const errors = client.events.some(({ event }) => event?.type === 'extension_error');
  if (errors) throw new Error(`Pi session ${session.id} reported an extension error`);
  const stderr = readFileSync(join(artifacts, 'stderr.log'), 'utf8');
  if (/Error loading extension|Failed to load extension/i.test(stderr)) throw new Error(`Pi session ${session.id} could not load an extension`);
  const flush = await runHelper(scope.lane, 'flush', scope, artifacts, config.timeoutMs, {
    BENCHMARK_SESSION_ID: entry.sessionId,
    BENCHMARK_SESSION_LABEL: session.id,
  });
  if (flush) {
    entry.backendFlush = flush;
    if (flush.payload.status !== 'flushed') throw new Error(`Backend did not flush Pi session ${session.id}`);
  }
}

function behavioralDeletion(probes, receipt) {
  const before = probes['forget-before'];
  const after = probes['forget-after'];
  const survivingControl = probes['surviving-control'];
  return {
    receiptStatus: receipt?.status ?? 'unsupported',
    preForget: before,
    postForget: after,
    survivingControl,
    pairedPrerequisites: receipt?.status === 'deleted' && before === 'pass',
  };
}

function summarizeTimings(sessions) {
  const turns = sessions.flatMap((session) => session.turns);
  const distribution = (values) => {
    const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
    const count = sorted.length;
    const midpoint = Math.floor(count / 2);
    return {
      samples: count,
      medianMs: !count ? null : count % 2 ? sorted[midpoint] :
        Math.round((sorted[midpoint - 1] + sorted[midpoint]) * 50) / 100,
      p95Ms: !count ? null : sorted[Math.ceil(count * 0.95) - 1],
    };
  };
  return {
    firstText: distribution(turns.map((turn) => turn.firstTextMs)),
    visibleTurn: distribution(turns.map((turn) => turn.visibleMs)),
    postTurnFlush: distribution(turns.map((turn) => turn.postTurnFlushMs)),
    closeFlush: distribution(sessions.map((session) => session.close?.closeFlushMs)),
    backendFlush: distribution(sessions.map((session) => session.backendFlush?.wallMs)),
  };
}

async function runLane(lane, root, context) {
  const { config, modelUrls, token } = context;
  const report = { id: lane.id, status: 'incomplete', sessions: [], answers: {} };
  const scope = { lane, ...scopeLane(lane, root, fixture.target, modelUrls[lane.id], config.model, token) };
  if (config.local) {
    scope.env.BENCHMARK_LOCAL_GPT_OSS = '1';
    if (scope.env.VALISE_MODEL_LOCATION) report.valiseModelLocation = scope.env.VALISE_MODEL_LOCATION;
  }
  const invocation = piInvocation(lane, scope, config);
  const modelMessages = () => report.sessions.flatMap(({ turns }) => turns.flatMap((turn) => turn.modelMessages));
  const sessionIds = new Set();
  const start = performance.now();
  let needsTeardown = false;
  try {
    const version = await captureCommand(
      { executable: invocation.cli.executable, args: [...invocation.cli.args, '--version'] },
      helperOptions(scope, config.timeoutMs),
    );
    writeJson(join(root, 'launch.json'), {
      lane: lane.id,
      manifestHash: digest(lane.manifest),
      piVersion: version.stdout.trim(),
      piVersionStderr: version.stderr,
      extensions: invocation.extensions,
      model: config.model,
      environmentNames: Object.keys(scope.env).sort(),
    });
    if (version.code !== 0 || version.stdout.trim() !== PINNED_PI) throw new Error(`Lane ${lane.id} must use Pi ${PINNED_PI}`);

    needsTeardown = Boolean(lane.teardown);
    const setup = await runHelper(lane, 'setup', scope, root, config.timeoutMs);
    if (setup) report.setup = setup;
    for (const session of fixture.sessions) {
      const artifacts = join(root, session.id);
      directory(artifacts);
      if (session.action === 'forget') {
        report.forget = await runHelper(lane, 'forget', scope, artifacts, config.timeoutMs) ??
          { wallMs: null, payload: { status: 'unsupported' } };
        if (!['deleted', 'not_found', 'unsupported'].includes(report.forget.payload.status)) {
          throw new Error('Unexpected native forget receipt status');
        }
        writeJson(join(artifacts, 'receipt.json'), report.forget);
      } else {
        await runPiSession(session, invocation, scope, report, artifacts, config, sessionIds);
      }
    }
    report.status = 'completed';
  } catch (error) {
    report.error = error.message;
  }

  let supplied;
  try {
    supplied = await runHelper(lane, 'usage', scope, root, config.timeoutMs);
    if (supplied && (!supplied.payload.sources || typeof supplied.payload.sources !== 'object' ||
        Array.isArray(supplied.payload.sources))) throw new Error('Usage helper did not provide a sources object');
  } catch (error) {
    report.usageError = error.message;
    supplied = null;
  }
  if (needsTeardown) {
    try {
      report.teardown = await runHelper(lane, 'teardown', scope, root, config.timeoutMs);
    } catch (error) {
      report.status = 'incomplete';
      report.teardownError = error.message;
    }
  }
  report.wallMs = elapsed(start);
  report.timing = summarizeTimings(report.sessions);
  report.usage = summarizeUsage(modelMessages(), supplied?.payload.sources);
  report.usageHelperWallMs = supplied?.wallMs ?? null;
  report.probes = Object.fromEntries(rubric.probes.map((rule) => [
    rule.id, scoreProbe(rule, report.answers[rule.turnId ?? rule.id] ?? null),
  ]));
  report.probeCounts = Object.fromEntries(['pass', 'fail', 'review', 'unavailable'].map((verdict) =>
    [verdict, Object.values(report.probes).filter((value) => value === verdict).length],
  ));
  report.deletion = behavioralDeletion(report.probes, report.forget?.payload);
  return report;
}

async function main(config) {
  process.umask(0o077);
  if (rubric.fixtureId !== fixture.id) throw new Error('Fixture and rubric are out of sync');
  const token = config.gateway ? process.env.BENCHMARK_GATEWAY_TOKEN : undefined;
  const gateway = config.gateway ? connectGateway(config.gateway, token) : null;
  const root = outputDirectory(config.output);
  console.log(`Local artifacts: ${root}`);
  const runId = randomUUID();
  const reports = [];
  const laneDirs = new Map(config.lanes.map((lane) => {
    const path = join(root, lane.id);
    directory(path);
    return [lane.id, path];
  }));
  const summary = {
    runId,
    fixture: { id: fixture.id, sha256: digest(fixturePath), rubricSha256: digest(rubricPath) },
    systemPromptSha256: digest(systemPrompt),
    model: config.model,
    piVersion: PINNED_PI,
    mode: config.stub ? 'stub' : config.local ? 'local-gpt-oss' : 'controlled-gateway',
    cost: { billedUsd: null, estimatedUsd: null, withinCap: null },
  };
  let stub;
  let local;
  let reservation;
  try {
    let modelUrls;
    if (config.stub) {
      stub = await startStub(laneDirs);
      modelUrls = stub.urls;
      summary.cost.mode = 'loopback-stub';
    } else if (config.local) {
      summary.local = {
        origin: config.local, model: config.localModel, reasoning: 'server-default',
        captureDefaultMaxTokens: localCaptureMaxTokens,
      };
      summary.cost.mode = 'loopback-local-inference';
      local = await startLocalGptOss({ origin: config.local, model: config.localModel,
        laneIds: config.lanes.map(({ id }) => id), ledgerPath: join(root, 'local-usage.jsonl') });
      modelUrls = local.urls;
    } else {
      const request = {
        runId, fixtureId: fixture.id, laneIds: config.lanes.map(({ id }) => id),
        model: config.model, maxUsd: config.maxUsd, categories,
      };
      const receipt = await gateway('reserve', request);
      reservation = validateReservation(receipt, request, config.gateway);
      modelUrls = reservation.modelUrls;
      writeJson(join(root, 'reservation.json'), reservation);
    }
    for (const lane of config.lanes) {
      const report = await runLane(lane, laneDirs.get(lane.id), { config, modelUrls, token: local?.token ?? token });
      reports.push(report);
      console.log(`${lane.id}: ${report.status}`);
      if (report.error) console.error(report.error);
      if (gateway && (report.status !== 'completed' || report.usageError)) break;
    }
  } catch (error) {
    summary.error = error.message;
    console.error(summary.error);
  } finally {
    await stub?.close();
    if (local) {
      try {
        await local.close();
      } catch (error) {
        summary.error ??= error.message;
      }
      for (const report of reports) report.gatewayUsage = gatewayUsage(local.rows, report.id);
      if (local.rows.some(({ outcome }) => outcome === 'error')) {
        summary.error ??= 'Local GPT-OSS reported a transport error; see local-usage.jsonl';
      }
    }
    if (reservation) {
      try {
        const receipt = await gateway('settle', { runId, reservationId: reservation.reservationId });
        writeJson(join(root, 'settlement.json'), receipt);
        summary.cost = validateSettlement(receipt, reservation);
        for (const report of reports) report.gatewayUsage = gatewayUsage(receipt.ledger, report.id);
      } catch (error) {
        summary.cost.error = error.message;
      }
    }
    const { reviewer, key } = blindPackets(rubric, fixture, reports);
    writeJson(join(root, 'blind-review.json'), reviewer);
    writeJson(join(root, 'blind-key.json'), key);
    summary.lanes = reports.map(({ answers: _answers, ...report }) => report);
    writeJson(join(root, 'summary.json'), summary);
  }
  if (summary.error || summary.cost.error || summary.cost.status === 'failed' || summary.cost.withinCap === false ||
      summary.cost.estimateWithinCap === false || summary.cost.hardLimitHit ||
      reports.some((report) => report.status !== 'completed' || report.usageError) ||
      reports.length !== config.lanes.length) process.exitCode = 1;
}

try {
  const config = options();
  if (config) await main(config);
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}

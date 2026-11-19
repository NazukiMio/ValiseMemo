import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { appendFileSync, openSync, closeSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

const ms = (difference) => Math.round(difference * 100) / 100;
const text = (message) => (message?.content ?? [])
  .filter((part) => part.type === 'text')
  .map((part) => part.text)
  .join('');

export function reportedUsage(usage) {
  const number = (value) => Number.isFinite(value) && value >= 0 ? value : null;
  // Pi starts each provider stream with zeroes. All-zero totals without an explicit
  // provider signal cannot establish that the provider sent a usage record.
  const reported = (number(usage?.totalTokens) ?? 0) > 0 || usage?.cost?.totalFromProvider === true;
  const cost = number(usage?.cost?.total);
  return {
    inputTokens: reported ? number(usage.input) : null,
    outputTokens: reported ? number(usage.output) : null,
    cacheReadTokens: reported ? number(usage.cacheRead) : null,
    cacheWriteTokens: reported ? number(usage.cacheWrite) : null,
    reasoningTokens: reported ? number(usage.reasoning) : null,
    totalTokens: reported ? number(usage.totalTokens) : null,
    billedUsd: usage?.cost?.totalFromProvider === true ? cost : null,
    estimatedUsd: reported && usage?.cost?.totalFromProvider !== true && cost > 0 ? cost : null,
  };
}

export class PiRpc {
  constructor(executable, args, { cwd, env, artifacts, timeoutMs }) {
    this.events = [];
    this.emitter = new EventEmitter();
    this.timeoutMs = timeoutMs;
    this.nextId = 0;
    this.start = performance.now();
    this.commandsFile = join(artifacts, 'commands.jsonl');
    this.eventsFile = join(artifacts, 'events.jsonl');
    const stderr = openSync(join(artifacts, 'stderr.log'), 'wx', 0o600);
    try {
      this.child = spawn(executable, args, { cwd, env, stdio: ['pipe', 'pipe', stderr] });
    } finally {
      closeSync(stderr);
    }
    this.closed = new Promise((resolve) => {
      const abort = (details) => {
        this.exit = details;
        this.emitter.emit('progress');
        resolve(details);
      };
      this.child.once('error', (error) => abort({ code: null, error: error.message }));
      this.child.once('close', (code, signal) => abort({ code, signal }));
    });
    this.child.stdin.on('error', (error) => {
      this.stdinError = error;
      this.emitter.emit('progress');
    });
    createInterface({ input: this.child.stdout }).on('line', (line) => {
      const at = performance.now();
      let event;
      try {
        event = JSON.parse(line);
      } catch {
        event = { type: 'non_json_stdout', line };
      }
      if (event?.type === 'response' && event.command === 'get_state' && event.data?.model) {
        // Model configs can contain credential-bearing headers or a token-bearing base URL.
        const { provider, id, name, api } = event.data.model;
        event.data.model = { provider, id, name, api };
      }
      this.events.push({ at, event });
      this.write(this.eventsFile, at, event);
      this.emitter.emit('progress');
    });
  }

  write(path, at, value) {
    appendFileSync(path, JSON.stringify({ atMs: ms(at - this.start), value }) + '\n', { mode: 0o600 });
  }

  send(command) {
    const id = String(++this.nextId);
    const start = this.events.length;
    const at = performance.now();
    const value = { id, ...command };
    this.write(this.commandsFile, at, value);
    this.child.stdin.write(JSON.stringify(value) + '\n');
    return { id, start, at };
  }

  wait(start, predicate, description) {
    return new Promise((resolve, reject) => {
      let cursor = start;
      const finish = (error, value) => {
        clearTimeout(timer);
        this.emitter.off('progress', check);
        if (error) reject(error);
        else resolve(value);
      };
      const check = () => {
        for (; cursor < this.events.length; cursor++) {
          const record = this.events[cursor];
          if (record.event?.type === 'extension_error') {
            return finish(new Error(`Pi extension error during ${description}; see events.jsonl`));
          }
          if (predicate(record.event)) return finish(undefined, { ...record, index: cursor });
        }
        if (this.exit || this.stdinError) {
          finish(new Error(`Pi exited or closed stdin while waiting for ${description}`));
        }
      };
      const timer = setTimeout(() => finish(new Error(`Timed out waiting for ${description}`)), this.timeoutMs);
      this.emitter.on('progress', check);
      check();
    });
  }

  async command(type) {
    const sent = this.send({ type });
    const { event } = await this.response(sent, type);
    return event.data;
  }

  async response(sent, type) {
    const record = await this.wait(sent.start, (event) => event?.type === 'response' && event.id === sent.id, type);
    if (!record.event.success) throw new Error(`Pi rejected ${type}; see events.jsonl`);
    return record;
  }

  async prompt(message) {
    const sent = this.send({ type: 'prompt', message });
    const [, settled] = await Promise.all([
      this.response(sent, 'prompt'),
      this.wait(sent.start, (event) => event?.type === 'agent_settled', 'agent_settled'),
    ]);
    if (settled.event.aborted) throw new Error('Pi aborted the model turn; see events.jsonl');
    return turnMetrics(this.events.slice(sent.start, settled.index + 1), sent.at, settled.at);
  }

  async close() {
    const at = performance.now();
    this.child.stdin.end();
    const timer = setTimeout(() => this.child.kill('SIGKILL'), this.timeoutMs);
    try {
      const exit = await this.closed;
      return { ...exit, closeFlushMs: ms(performance.now() - at) };
    } finally {
      clearTimeout(timer);
    }
  }
}

export function turnMetrics(records, sentAt, settledAt) {
  let firstText;
  let lastText;
  let agentEnd;
  const answers = [];
  const modelMessages = [];
  const toolCalls = [];
  for (const { event, at } of records) {
    if (event?.type === 'message_update') {
      const update = event.assistantMessageEvent;
      if (update?.type === 'text_delta' && update.delta?.length) {
        firstText ??= at;
        lastText = at;
      }
    }
    if (event?.type === 'tool_execution_end') {
      toolCalls.push({ name: event.toolName, error: event.isError, wallMs: event.durationMs ?? null });
    }
    if (event?.type === 'agent_end' && !event.willRetry) agentEnd = at;
    if (event?.type !== 'message_end' || event.message?.role !== 'assistant') continue;
    const answer = text(event.message);
    if (answer) {
      firstText ??= at;
      lastText = at;
      answers.push(answer);
    }
    modelMessages.push({ stopReason: event.message.stopReason, usage: reportedUsage(event.message.usage) });
  }
  const final = modelMessages.at(-1);
  if (!agentEnd || !final || ['error', 'aborted'].includes(final.stopReason)) {
    throw new Error('Pi did not complete a successful model turn; see events.jsonl');
  }
  return {
    answer: answers.join('\n'),
    firstTextMs: firstText === undefined ? null : ms(firstText - sentAt),
    visibleMs: lastText === undefined ? null : ms(lastText - sentAt),
    agentEndMs: ms(agentEnd - sentAt),
    settledMs: ms(settledAt - sentAt),
    postTurnFlushMs: lastText === undefined ? null : ms(settledAt - lastText),
    modelMessages,
    toolCalls,
  };
}

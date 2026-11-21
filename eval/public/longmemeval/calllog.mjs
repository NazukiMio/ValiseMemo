// Tags every model call with the question it belongs to, without threading an id through core hooks.
import { AsyncLocalStorage } from 'node:async_hooks';

const als = new AsyncLocalStorage();
export const runWithQuestion = (id, fn) => als.run(id, fn);
export const currentQuestion = () => als.getStore() ?? null;

/** Aggregate call records (as written to calls.jsonl, `event: 'call'`) into per task/provider/model rows. */
export function summarizeCalls(records) {
  const by = {};
  let totalCalls = 0;
  const switches = [];
  const retries = { count: 0, byProvider: {} };
  for (const c of records) {
    if (c.event === 'switch') {
      const { event, ...rest } = c;
      switches.push(rest);
      continue;
    }
    if (c.event === 'retry') {
      retries.count++;
      retries.byProvider[c.provider] = (retries.byProvider[c.provider] ?? 0) + 1;
      continue;
    }
    totalCalls++;
    const k = `${c.task}|${c.provider}|${c.model}`;
    const r = (by[k] ??= { task: c.task, provider: c.provider, model: c.model, calls: 0, errors: 0, errors429: 0, ms: 0, input: 0, output: 0, reasoning: 0, cost: 0, costKnown: true });
    r.calls++;
    if (c.outcome !== 'ok') r.errors++;
    if (c.outcome === 'error:http:429') r.errors429++;
    r.ms += c.ms;
    r.input += c.tokens?.input ?? 0;
    r.output += c.tokens?.output ?? 0;
    r.reasoning += c.tokens?.reasoning ?? 0;
    if (c.cost === null || c.cost === undefined) r.costKnown = false; // cost stays unknown when the provider reports none
    else r.cost += c.cost;
  }
  return { rows: Object.values(by), switches, retries, totalCalls };
}

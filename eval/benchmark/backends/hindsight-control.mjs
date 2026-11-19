import { appendFile, readFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const config = JSON.parse(await readFile(process.env.HINDSIGHT_CONFIG, "utf8").catch((error) => {
  if (error.code !== "ENOENT") throw error;
  return "{}";
}));
const api = new URL(config.apiUrl ?? process.env.HINDSIGHT_API_URL);
if (api.protocol !== "http:" || api.hostname !== "127.0.0.1" || !api.port || api.username || api.password) {
  throw new Error("Hindsight API must be an explicit 127.0.0.1 HTTP endpoint");
}
const base = new URL("/v1/default/banks/pi-benchmark/", api);
const pollFile = join(process.env.BENCHMARK_STORE_DIR, "hindsight-polls.jsonl");
const flushTimeoutMs = 540_000;

async function request(path, method = "GET", { allowNotFound = false, poll = false } = {}) {
  const started = performance.now();
  const response = await fetch(new URL(path, base), { method, signal: AbortSignal.timeout(10_000) });
  if (poll) await appendFile(pollFile, JSON.stringify({ wallMs: performance.now() - started }) + "\n");
  if (allowNotFound && response.status === 404) return null;
  if (!response.ok) throw new Error(`Hindsight ${method} ${path}: HTTP ${response.status}`);
  return response.json();
}

async function flush() {
  const deadline = performance.now() + flushTimeoutMs;
  while (performance.now() < deadline) {
    const list = await request("operations?limit=100", "GET", { allowNotFound: true, poll: true });
    const operations = list?.operations ?? [];
    const failures = operations.filter((item) => item.status === "failed");
    if (failures.length) throw new Error(`Hindsight has ${failures.length} failed async operations`);
    if (list && list.total > operations.length) throw new Error("Hindsight operation listing exceeded the benchmark's bound");
    if (!operations.some((item) => ["pending", "processing"].includes(item.status))) {
      return { status: "flushed", listedOperations: operations.length };
    }
    await sleep(250);
  }
  throw new Error(`Hindsight async operations did not settle before the ${flushTimeoutMs / 1000} s deadline`);
}

async function forget(target) {
  if (!target) throw new Error("A nonempty forget target is required");
  const query = new URLSearchParams({ q: target, limit: 100, tags: "source:chat" });
  const documentsPath = `documents?${query}`;
  const result = await request(documentsPath);
  if (result.total_is_estimate || result.total > result.items.length) {
    throw new Error("Hindsight document matches exceeded the benchmark's bound");
  }
  const sources = result.items.filter((item) => item.matched_fields.includes("original_text"));
  let deletedMemoryUnits = 0;
  for (const source of sources) {
    const path = `documents/${encodeURIComponent(source.id)}`;
    const deleted = await request(path, "DELETE");
    deletedMemoryUnits += deleted.memory_units_deleted;
    if (await request(path, "GET", { allowNotFound: true })) throw new Error("Deleted Hindsight document remains readable");
  }
  const after = await request(documentsPath);
  if (after.items.some((item) => item.matched_fields.includes("original_text"))) {
    throw new Error("A native Hindsight document still contains the forget marker");
  }
  const units = await request(`memories/list?${new URLSearchParams({ q: target })}`);
  return {
    status: sources.length ? "deleted" : "not_found",
    nativeScope: "conversation_document",
    documentsDeleted: sources.length,
    deletedMemoryUnits,
    remainingMatchingMemoryUnits: units.total,
  };
}

async function usage() {
  const source = process.env.HINDSIGHT_BENCHMARK_STUB_METRICS ?? process.env.HINDSIGHT_EMBEDDING_METRICS_URL;
  const result = source ? await (await fetch(source, { signal: AbortSignal.timeout(5_000) })).json() : { sources: {} };
  const polls = (await readFile(pollFile, "utf8").catch((error) => {
    if (error.code !== "ENOENT") throw error;
    return "";
  })).trim().split("\n").filter(Boolean).map(JSON.parse);
  if (config.apiUrl && process.env.BENCHMARK_GATEWAY_TOKEN && !process.env.HINDSIGHT_RERANKER_URL) {
    result.sources.reranking = {
      calls: 0, inputTokens: null, outputTokens: null, reasoningTokens: null, wallMs: null,
      mode: "native_rrf_no_external_model",
    };
  }
  result.sources.polling = {
    calls: polls.length, inputTokens: null, outputTokens: null, reasoningTokens: null,
    wallMs: polls.reduce((total, poll) => total + poll.wallMs, 0),
  };
  return result;
}

const [action, target] = process.argv.slice(2);
if (!["flush", "forget", "usage"].includes(action)) throw new Error("Expected flush, forget, or usage");
console.log(JSON.stringify(await { flush, forget, usage }[action](target)));

import { appendFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";

const [upstream, ledger, readyPath] = process.argv.slice(2);
const target = new URL("/v1/embeddings", upstream);
if (target.protocol !== "http:" || target.hostname !== "127.0.0.1" || !target.port || target.username || target.password) {
  throw new Error("Embedding upstream must use explicit 127.0.0.1 HTTP");
}
const counts = new Map();

function reply(response, status, body) {
  response.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(body));
}

const server = createServer(async (request, response) => {
  const match = request.url.match(/^\/(hindsight|mem0)\/(metrics|v1\/embeddings)$/);
  if (!match) return reply(response, 404, {});
  const [, lane, action] = match;
  if (!counts.has(lane)) {
    counts.set(lane, { calls: 0, inputTokens: null, outputTokens: null, reasoningTokens: null, wallMs: 0, failures: 0 });
  }
  const aggregate = counts.get(lane);
  if (request.method === "GET" && action === "metrics") {
    return reply(response, 200, { sources: { embeddings: aggregate } });
  }
  if (request.method !== "POST" || action !== "v1/embeddings") return reply(response, 405, {});
  const started = performance.now();
  let receipt;
  try {
    const chunks = [];
    let bytes = 0;
    for await (const chunk of request) {
      bytes += chunk.length;
      if (bytes > 4_000_000) throw new Error("Embedding payload is too large");
      chunks.push(chunk);
    }
    const payload = JSON.parse(Buffer.concat(chunks));
    if (payload.dimensions !== undefined && payload.dimensions !== 1024) {
      return reply(response, 400, { error: { message: "The shared Qwen embedder serves 1024 dimensions" } });
    }
    const result = await fetch(target, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...payload, encoding_format: "float" }),
      signal: AbortSignal.timeout(45_000),
    });
    const data = await result.json();
    receipt = {
      lane, status: result.status, inputTokens: data.usage?.prompt_tokens ?? null, wallMs: performance.now() - started,
    };
    reply(response, result.status, data);
  } catch {
    receipt = { lane, status: 502, inputTokens: null, wallMs: performance.now() - started };
    reply(response, 502, { error: { message: "Local embedding request failed" } });
  } finally {
    if (receipt) {
      aggregate.calls++;
      aggregate.wallMs += receipt.wallMs;
      if (receipt.status !== 200) aggregate.failures++;
      aggregate.inputTokens = typeof receipt.inputTokens === "number" ? (aggregate.inputTokens ?? 0) + receipt.inputTokens : aggregate.inputTokens;
      await appendFile(ledger, JSON.stringify(receipt) + "\n", { mode: 0o600 }).catch((error) => {
        console.error(error.message);
        server.close();
      });
    }
  }
});
server.listen(0, "127.0.0.1", async () => {
  const origin = `http://127.0.0.1:${server.address().port}`;
  await writeFile(readyPath, JSON.stringify({ origin }) + "\n", { mode: 0o600, flag: "wx" });
  console.log(origin);
});

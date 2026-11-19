import { spawn } from "node:child_process";
import { openSync, closeSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";

const launcher = fileURLToPath(new URL("hindsight-launch.py", import.meta.url));
const store = process.env.BENCHMARK_STORE_DIR;
const config = process.env.HINDSIGHT_CONFIG;
const state = join(store, "hindsight-service.json");

function endpoint(value) {
  const url = new URL(value);
  if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || !url.port || url.username || url.password) {
    throw new Error("Hindsight service requires explicit 127.0.0.1 HTTP endpoints");
  }
  return url.href.replace(/\/$/, "");
}

async function freePort() {
  const server = createServer();
  const port = await new Promise((resolve, reject) => {
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => resolve(server.address().port));
  });
  await new Promise((resolve) => server.close(resolve));
  return port;
}

function configure(url) {
  return writeFile(config, JSON.stringify({
    apiUrl: url, bankId: "pi-benchmark", serverMode: "self-hosted",
    resolveWorktrees: false, autoSeed: false, codebaseSurvey: false, autoUpdate: false, gitIngest: "none",
  }) + "\n", { flag: "wx", mode: 0o600 });
}

async function setup() {
  if (process.env.HINDSIGHT_API_URL) {
    const url = endpoint(process.env.HINDSIGHT_API_URL);
    await configure(url);
    return { status: "ready", managed: false };
  }

  const python = process.env.HINDSIGHT_PYTHON;
  const definition = process.env.BENCHMARK_GATEWAY_TOKEN
    ? {
        chat: endpoint(process.env.BENCHMARK_MODEL_URL) + "/capture",
        embeddings: endpoint(process.env.HINDSIGHT_EMBEDDING_URL),
        rerank: process.env.HINDSIGHT_RERANKER_URL ? endpoint(process.env.HINDSIGHT_RERANKER_URL) : "rrf",
        model: process.env.BENCHMARK_SELECTED_MODEL.replace(/^benchmark\//, ""),
        dimensions: "1024",
      }
    : {
        chat: endpoint(process.env.HINDSIGHT_BENCHMARK_STUB_URL) + "/v1",
        embeddings: endpoint(process.env.HINDSIGHT_BENCHMARK_STUB_URL) + "/v1",
        rerank: endpoint(process.env.HINDSIGHT_BENCHMARK_STUB_URL),
        model: "benchmark-memory",
        dimensions: "8",
      };
  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  const root = join(store, "hindsight-runtime");
  await mkdir(root, { recursive: true, mode: 0o700 });
  const log = openSync(join(root, "api.log"), "a", 0o600);
  const child = spawn(python, [
    "-B", launcher, python, root, String(port), definition.chat, definition.embeddings, definition.rerank,
  ], {
    cwd: dirname(root), detached: true, stdio: ["ignore", log, log],
    env: {
      HINDSIGHT_BENCHMARK_CHAT_MODEL: definition.model,
      HINDSIGHT_BENCHMARK_CHAT_KEY: process.env.BENCHMARK_GATEWAY_TOKEN ?? "benchmark-local",
      HINDSIGHT_BENCHMARK_EMBEDDING_DIMENSIONS: definition.dimensions,
    },
  });
  closeSync(log);
  await new Promise((resolve, reject) => { child.once("spawn", resolve); child.once("error", reject); });
  let exited = false;
  child.once("exit", () => { exited = true; });
  child.unref();
  try {
    await writeFile(state, JSON.stringify({ pid: child.pid }) + "\n", { flag: "wx", mode: 0o600 });
    const end = performance.now() + 70_000;
    while (performance.now() < end && !exited) {
      const response = await fetch(url + "/v1/version", { signal: AbortSignal.timeout(1000) }).catch(() => undefined);
      if (response?.ok) {
        await configure(url);
        return { status: "ready", managed: true, reranker: definition.rerank === "rrf" ? "native_rrf" : "tei" };
      }
      await sleep(250);
    }
    throw new Error("Hindsight API did not start. See hindsight-runtime/api.log");
  } catch (error) {
    if (!exited) child.kill("SIGTERM");
    throw error;
  }
}

async function teardown() {
  const receipt = await readFile(state, "utf8").catch((error) => {
    if (error.code !== "ENOENT") throw error;
    return null;
  });
  if (!receipt) return { status: "unmanaged" };
  const { pid } = JSON.parse(receipt);
  if (!Number.isInteger(pid) || pid < 2) throw new Error("Invalid run-scoped Hindsight service PID");
  try { process.kill(pid, "SIGTERM"); } catch (error) {
    if (error.code !== "ESRCH") throw error;
  }
  return { status: "stop_requested" };
}

const action = process.argv[2];
if (action !== "setup" && action !== "teardown") throw new Error("Expected setup or teardown");
console.log(JSON.stringify(await { setup, teardown }[action]()));

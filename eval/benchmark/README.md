# Paired Pi memory benchmark

This is a small synthetic evaluation of memory behavior and operating cost. The fixture uses invented Chinese dialogue, with one bilingual planting turn. Both lanes use the exact same 17 user messages, base system prompt, Pi 1.5.2, chat model, and process boundaries.

The first two sessions plant facts and apply a correction. Each following probe runs alone in a fresh Pi process. Probe processes share their lane's memory store, so an earlier probe and its answer can affect later probes. The fixed order also places an unrelated privacy probe before the related sleep probe. The separate gift privacy criterion uses the ordinary question about Mira's city. The native delete runs after the pre-delete gift probe and before the two final sessions. The target was planted in the same session as other content, so a document-level backend may delete related conversation material as collateral. The surviving city fact was planted in the previous session.

## Run the ValiseMemo and Mem0 OSS loopback pair

Install pinned Pi with `npm ci --prefix eval/harnesses/pi` from the checkout root if needed. Prepare the isolated Mem0 SDK with uv from the checkout root.

```sh
deps="$(pwd -P)/.benchmark-deps"
export UV_NO_CONFIG=1 UV_CACHE_DIR="$deps/uv-cache" UV_PYTHON_INSTALL_DIR="$deps/python"
uv venv --python 3.12.12 "$deps/mem0"
uv pip install --python "$deps/mem0/bin/python" 'mem0ai==2.2.1' 'qdrant-client==1.18.0'
bash eval/benchmark/backends/qualify.sh
```

The qualification script runs both lanes from empty stores, with deterministic local chat and embedding responses. For a quick transport control without the Mem0 SDK, run ValiseMemo against plain Pi.


```sh
scratch="$(mktemp -d /tmp/valise-benchmark.XXXXXXXX)"
node eval/benchmark/run.mjs \
  --lane eval/benchmark/valisememo.json \
  --lane eval/benchmark/pi-only.json \
  --output "$scratch/run" --stub
```

The output directory must be new, under a system temporary directory and outside the checkout. Each lane gets isolated Pi settings, working directory, transcripts, XDG directories and a memory-store directory. The loopback provider uses the harness's stub provider extension with the fixed `valise-fake/echo` model. Its answers are fixed and exercise transport, not answer quality. The provider records synthetic request payloads locally. The runner needs permission to bind a loopback port. One `--lane` is enough for qualification.

## Configure a lane

Use an explicit JSON manifest. See `valisememo.json` for an example with native forget and usage. Include only trusted launchers/extensions and explicitly configured benchmark data sources. Child processes receive a restricted environment and runner-supplied isolation paths. The runner does not read an existing Pi agent directory.

| Manifest field | Use |
| --- | --- |
| `id` | Unique lower-case lane ID with letters, digits and hyphens |
| `executable`, `args` | Optional Pi launcher and argument prefix. The launcher accepts `--version` and forwards the runner's Pi flags. When omitted, use the harness's pinned Pi 1.5.2. |
| `extensions`, `tools` | Explicit extension paths and exact extension tool names. Pi configuration and extension discovery, built-in tools and MCP are disabled. Each lane can expose its own memory tools. |
| `env`, `inheritEnv` | Explicit environment values and additional names forwarded from the caller. Global home, Pi, XDG and runner-owned keys cannot be overridden. |
| `setup`, `teardown` | Optional services lifecycle helpers, around the lane's sessions and usage collection. |
| `flush` | Optional post-close helper for asynchronous persistence. Wait for backend work to settle and return `{"status":"flushed"}`. The runner supplies `BENCHMARK_SESSION_ID` and `BENCHMARK_SESSION_LABEL`. |
| `forget` | Native deletion helper invoked between sessions. Return `status` as `deleted`, `not_found` or `unsupported`, and include the scope and effect when available. An omitted helper records `unsupported`. |
| `usage` | Import auxiliary usage and separate capture, embeddings, reranking, polling and compilation. A helper may print an existing measurement file with the matching schema. |

Each helper is an object with an `executable` and optional `args`. Use the lane working directory and environment. The process must exit and write exactly one JSON object to stdout. Put diagnostics in stderr. Helpers that spawn a service should redirect its output to a private lane file, so their own stdout and stderr can close. Store usage comes from `{"sources":{"embeddings":{"calls":2,"inputTokens":null}}}` or the same per-source schema. Recognized numerical fields are `calls`, `inputTokens`, `outputTokens`, `reasoningTokens`, and `wallMs`. Use null when a count is unavailable and zero when measured as zero. Keep detailed counts and provenance on the respective source.

Placeholders include `{repo}`, `{configDir}`, `{lane}`, `{agent}`, `{work}`, `{sessions}`, `{store}`, `{xdgConfig}`, `{xdgData}`, `{xdgCache}`, `{xdgState}`, `{target}`, `{modelUrl}`, and `{node}`. `{target}` is the synthetic brand Zorblat. `{modelUrl}` is the scoped HTTP endpoint for this lane up to and including `/v1`. The runner also provides `BENCHMARK_MODEL_URL`, `BENCHMARK_SELECTED_MODEL`, `BENCHMARK_LANE_ID`, `BENCHMARK_LANE_DIR`, `BENCHMARK_TARGET`, and `BENCHMARK_STORE` / `BENCHMARK_STORE_DIR`. Stub mode supports streaming and non-streaming chat, a capture path at `/v1/capture/chat/completions`, and fixed embeddings at `/v1/embeddings`.

## Run with a controlled gateway

Once the trusted gateway and lanes are configured, replace `--stub` with `--gateway <loopback-origin> --model benchmark/grok-4.7` and provide its run token in `BENCHMARK_GATEWAY_TOKEN`. The runner will not start a lane until it has validated an enforced reservation of at most $5 covering the run's lanes and usage categories. All payable traffic must pass through that gateway and other backend traffic must be scoped to the selected isolated service. Gateway endpoints are HTTP loopback only. The benchmark runner does not control network egress from arbitrary extensions or startup helpers.

The gateway contract uses `POST /benchmark/reserve` and `POST /benchmark/settle`. The reservation request has `runId`, `fixtureId`, `laneIds`, `model`, `maxUsd`, and `categories`. The response adds `reservationId`, `enforced: true`, and `modelUrls`, keyed by lane. Settlement receives `runId` and `reservationId` and supplies `status`, `reservedUsd`, `billedUsd`, `estimatedUsd`, `ledger`, and `hardLimitHit`. The ledger reports measured gateway observations separately from backend-provided counters. The current gateway meters chat, compile and capture. Local embeddings and backend polling can be reported separately by a lane. A subscription may provide a tariff-equivalent estimate without an actual billed amount.

If a paired attempt is incomplete, settle its reservation before retrying. A retry can use a fresh store for just the incomplete lane and `--max-usd` to reserve only the remaining pair allowance. Record the failed attempt and its usage separately in the pair report.

An early upstream transport failure can be retried once if the request has emitted no text or tool call. Each attempt gets its own reservation and ledger row. When a failed attempt lacks an upstream usage receipt, its reservation stays held. An admission-control rejection closes the remaining capacity for that reservation.

The scored pair uses `valisememo.json` and `backends/mem0.json`. Start the local 1024-dimension Qwen3-Embedding-0.6B Q8_0 model in llama.cpp with `--embedding --pooling last --ctx-size 8192 --ubatch-size 8192` and an explicit loopback host and port. The measured arm64 setup used llama.cpp b12541 and model revision `370f27d7550e0def9b39c1f16d3fbaa13aa67728`. [Asset identities and checksums](../../handoff/reports/E-pi-2.md#runtime-identities)

Start `backends/embedding-meter.mjs` with the embedder's loopback origin, a new private ledger path, and a new private ready-file path. Set `MEM0_EMBEDDING_URL` to the meter origin plus `/mem0/v1` and `MEM0_METRICS_URL` to the same origin plus `/mem0/metrics`. The runner supplies the scoped generation endpoint.

## Run with local GPT-OSS

With the same pinned Pi, Mem0 worker, and metered embedder, run the pair against a running Rapid-MLX service. Supply the exact ID advertised by that service. This example uses the service at `127.0.0.1:8000`.

```sh
scratch="$(mktemp -d /tmp/valise-gpt-oss.XXXXXXXX)"
node eval/benchmark/run.mjs \
  --lane eval/benchmark/valisememo.json \
  --lane eval/benchmark/backends/mem0.json \
  --output "$scratch/run" \
  --local-gpt-oss http://127.0.0.1:8000 \
  --model mlx-community/gpt-oss-20b-MXFP4-Q8
```

The runner sends chat, compilation and Mem0 capture to the same local service and leaves reasoning effort at the server default. Pi keeps the 1,024 output-token limit. Mem0 supplies its SDK limit, with an 8,192-token default when the SDK supplies none. The selection in `summary.json` includes the exact served model ID and the inference origin. The ValiseMemo lane still uses the frozen manifest's balanced privacy policy and `VALISE_MODEL_LOCATION=cloud` routing treatment for the synthetic fixture.

The relay binds only to IPv4 loopback and uses a direct connection to the explicit origin. Its ephemeral lane token is used within the run. `local-usage.jsonl` records per-call categories, timings, status and available usage with owner-only access. The usage it observes also appears under each lane's `gatewayUsage`. Absent token counts and currency fields are null.

## Read the results

- `summary.json` has per-probe provisional counts, timings, usage and deletion evidence. An unanswered question is unavailable. Ambiguous or semantic checks require blind review. A pre-delete recall and native deletion receipt are needed before crediting a later abstention as a successful forgetting pair.
- `blind-review.json` has answers in independently shuffled order for each check. Send only this packet to a blind reviewer. Judge each answer against the criterion, then choose A, B or tie when there are two answers. Apply `blind-key.json` after reviewing. Tool output and self-identifying text can still reveal a lane when present in the visible answer.
- First-text timing is from sending the prompt to the first model text delta or, if absent, the completed text message. Visible turn timing ends at the last text message completed. Post-turn flush measures the elapsed interval until Pi reports settlement. Close flush spans RPC EOF to process exit. Backend flush is an additional helper measurement for persistence after Pi has exited. None of these intervals exposes the exact time of hidden work unless the lane supplies independent usage or phase instrumentation.
- Pi RPC assistant messages and provider calls are separate counts. The ValiseMemo lane imports compile attempts and token fields from the native audit. Missing provider and backend measurements remain null. A cost estimate within the reserved cap does not establish an actual billed total.
- Per-session `commands.jsonl`, `events.jsonl` and stderr, plus each lane's `pi-sessions/` and helper artifacts, hold the auditable synthetic run. Keep the raw artifacts outside version control. Native forgetting does not remove Pi host transcripts or benchmark logs. No path in the fixture, rubric or runner reads personal datasets.

To inspect a synthetic ValiseMemo run, use the native controls with the run's explicit database path:

```sh
node --no-warnings packages/core/src/control/valise.ts \
  --db "$scratch/run/valisememo/store/memory.db" inspect injections --limit 3
```

Use an injection ID with `inspect injection <id>` for the details. The benchmark correction is the user's ordinary dialogue in the second session. Backend-specific interactive edit controls are outside this runner's common protocol.

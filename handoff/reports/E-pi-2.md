# E-pi-2 — Hindsight and Mem0 OSS qualification

## Result

Both OSS lanes completed the frozen shared Pi 1.5.2 fixture against real native storage and locally scripted model responses. `bash eval/benchmark/backends/qualify.sh` exited 0 and reported `hindsight: completed` and `mem0: completed`. Outputs are in `/private/tmp/pi-oss-qualification.4PqZQmgK/run`. The scripted extraction and chat payloads qualify the protocol and the persistence paths. The artifact's behavioral scores are unsuitable for ranking memory quality.

The scored lane definitions also support the shared budget gateway and were handed to the Orchestrator. The live paths use the same verified local Qwen embedder. Grok requests and the scored results are recorded by the Orchestrator. This dev session made zero provider calls.

## What changed

- `hindsight.json`, `hindsight-service.mjs`, `hindsight-launch.py` and `hindsight-control.mjs` launch Hindsight API with run-local pg0, load the byte-identical official Pi extension, wait for native async operations and delete matching chat documents through the public API.
- `mem0.json`, `mem0-pi.mjs` and `mem0-worker.py` wire Pi's native lifecycle to Mem0 OSS. The extension uses `Memory.search` before a user turn and `Memory.add` after a completed turn. The helper uses native `get_all`, `delete`, `get` and `history`. Qdrant and SQLite are native local stores. The bridge preserves Mem0's extraction prompt, inference defaults, retrieval rank and deletion behavior.
- `model-stub.py` and `qualify.sh` provide the two-lane no-charge reproduction. `embedding-meter.mjs` counts separate scoped local embedding calls. `backend-usage.mjs` imports those metrics for Mem0.

All code above is under `eval/benchmark/backends`. No product code was changed. No files were staged.

## Runtime identities

| Component | Identity and evidence |
| --- | --- |
| Host | macOS arm64. Docker, Podman, Ollama and PostgreSQL CLI unavailable on PATH. Stock Python 3.15.0. Managed Python was installed in the isolated directory. |
| Python | uv-managed CPython 3.12.12 macOS ARM64 |
| Hindsight server | PyPI `hindsight-api-slim[embedded-db]==1.2.1`, measured `pg0-embedded==0.17.0`, PostgreSQL/pgvector migrations completed |
| Official Hindsight Pi extension | npm `@vectorize-io/hindsight-coding-agents@0.8.7`, integrity `sha512-GuGJdqvcPQpUuu9jWOjJa5OtaI/eAx20DgsiLKKEhfuSCDZXDBWH8Aa7lyj03dAVLMt40K7IciUBtD81QhdTBg==`. Copied official `dist/pi.js` SHA-256 `04afba77cb5a320e2910d75eae9bf05b6fb1f925d3d679a23634144223d47d91`. |
| Mem0 SDK | PyPI `mem0ai==2.2.1`, `qdrant-client==1.18.0`. Base SDK was installed. Runtime confirmed optional fastembed BM25 and spaCy NLP are unavailable. No separate reranker is configured. |
| Shared real local embedding | Official Qwen3-Embedding-0.6B Q8_0 GGUF, revision `370f27d7550e0def9b39c1f16d3fbaa13aa67728`, SHA-256 `06507c7b42688469c4e7298b0a1e16deff06caf291cf0a5b278c308249c3e439`. llama.cpp `b12541` macOS arm64 binary archive SHA-256 `464ed76a5faebf527a264efc87f41f8c97319dd4f7cbd21e59dc51c1582cc813`. |

The official npm installer writes into the user's Pi directory. The bundled runtime also calls `syncCompanionSkill(harness, {install:true})` on startup independently of `autoSeed` and Pi's agent directory. The lane explicitly loads the unchanged bundle from a directory without either of the sibling skill paths the bundle checks. This leaves the skill-copy branch inert. It fixes the package's known hard-coded destination side effect without altering its memory implementation. The shared runner uses its controlled skill policy. The Hindsight lane scopes `HINDSIGHT_CONFIG`, logs, diagnostic files, temporary cache, PostgreSQL installation root and database root, disables Git ingestion, auto-seeding, codebase survey and auto-update, and binds HTTP on `127.0.0.1`. The eligible Pi session directories are synthetic and outside the repository. Mem0 sets `MEM0_DIR`, disables telemetry before import and uses the runner's explicit environment allowlist. These settings were checked against the installed sources and exercised through the shared runner.

## Measured no-charge results

| Evidence | Hindsight | Mem0 |
| --- | --- | --- |
| Native capture / backend LLM requests | 87 including startup, retain, consolidation and reflect | 17 |
| Native client embedding requests | 64 | 40 |
| External rerank protocol requests | 11 TEI | 0 configured |
| Async polling HTTP requests | 28 | No background polling |
| Native forget | 1 source conversation document and 2 associated memory units deleted. Target document GET was absent and 0 matching units remained. | 1 active memory deleted. Native get returned absent. Native history still returned old target text. |
| Physical and history evidence after delete | Literal marker hit 39 times in six files under PostgreSQL `base/` and 30 times in one WAL file. The retained Pi benchmark transcript also contains the marker in one file. | Read-only SQLite query found one marker row recorded as ADD and one recorded as DELETE. The final rolling `messages` table contained zero matching rows. Nine Pi benchmark JSONL files contained the marker. |

Token totals in stub usage receipts are synthetic. The rows above are request counts observed at the loopback endpoints. Byte counts describe literal UTF-8 occurrences in the two scoped PostgreSQL directories and can vary with storage activity. A byte occurrence does not identify an independently recoverable record. Native active API absence and physical data erasure are separate observations.

In another measured sacrificial Hindsight run at `/private/tmp/pi-hindsight-native-ux.ef13aR`, the public list and get returned two extracted facts belonging to the same document. Patching the targeted Chinese fact from a blue drawer to a green drawer succeeded and GET returned the edit. The original document still returned the blue drawer. Native document deletion caused 404 on the document and both fact IDs. A fact in a separate document survived. Six old-literal matches remained in five PostgreSQL base files and six in one WAL file. The qualified mixed-session fixture similarly lost two units when removing the single target document. The other fact was the co-planted update according to the fixed extractor's response.

A focused native Mem0 SDK run created a Chinese fact, read it with `get(id)`, changed it with `update(id, text)`, read back the edit and observed `ADD` plus `UPDATE` history. After deletion, the active ID was gone and the old values were still visible through `history(id)`. The same check deliberately supplied an unreachable inherited stub URL. The worker used the runner's correctly scoped simulated capture URL in the presence of the runner's gateway token. Both the actual Mem0 request and Hindsight-shaped request were recorded as `capture` and translated `json_object` to the fake upstream's response format.

### Inspect, correct and forget

- Hindsight places its pages and reflect tools inside Pi. Native record inspection uses `GET /v1/default/banks/<bank>/memories/list` with `q` or `document_id`, then `GET .../memories/<id>`. Native correction uses `PATCH .../memories/<id>` with `{"text":"..."}`. The API also exposes reversible curation via `{"state":"invalidated"}`. The pinned public API exposes source removal at `DELETE .../documents/<document-id>`; the lane resolves matching documents by searching the stored original text. It verifies document disappearance and reads remaining matches. [Hindsight memories API](https://hindsight.vectorize.io/developer/api/memories), [Hindsight documents API](https://hindsight.vectorize.io/developer/api/documents)
- Mem0 OSS has no Pi interface bundled with the SDK. This lane's extension provides lifecycle integration, so explicit inspection and correction use the SDK calls `get_all(filters={"user_id":"pi-benchmark"})`, `get(id)`, `update(id,text)`, `delete(id)` and `history(id)`. The runner forget goes through that native single-ID path. The SQLite row for `DELETE` contains the preceding text. [Pin's public native SDK source](https://github.com/mem0ai/mem0/blob/v2.2.1/mem0/memory/main.py)

## Model and budget compatibility

Measured Hindsight Chat Completions used plain text for start-up verification, `response_format.type=json_schema` and `json_object` with temperature, and both omitted and explicit output limits. The lightweight server accepted OpenAI Embeddings using `dimensions`, `encoding_format`, `input` and `model`. Native TEI reranking first used `GET /info` and then `POST /rerank` with `query`, `texts` and `return_text`. The scored config forces Hindsight's native RRF ordering when a reranker endpoint is absent, yielding zero external reranker requests. It preserves the official extension's memory behavior and native capture/recall/reflect processing. Mem0 used nonstreaming `json_object` with `max_tokens`, `temperature` and `top_p`. The focused gateway simulation observed forwarding of temperature and JSON mode. The gateway revision at that time omitted `top_p`. Default Mem0 OpenAI connector `top_p` is 0.1. The gateway implementation and its ledger belong to the Orchestrator.

The pinned official plugin defaults to 20 s for automatic low-budget reflect, 330 s for explicit reflect-tool calls, 7 s for bounded injection/fallback queries and 10 s for the plugin's own session shutdown flush. The runner separately checks native async operation settlement after session exit. The live run's cancellations, fallback outcomes and flush measurements are tracked in the Orchestrator's score report.

Measured local model preflight passed two Chinese and English texts through the same local embedding proxy and returned distinct 1024-dimensional vectors with 19 total prompt tokens. One call was recorded. A fresh metering process was launched for scored work. Its routes are lane-scoped. The proxy records response status, returned input token count and elapsed time in JSONL. Embeddings are local and use no paid API. The Grok gateway owns the hard reservation and captures provider token receipts separately. Hindsight's independent native OAuth requires its own xAI device authorization and profile file. Pi's public `ModelRuntime` interface can broker existing OAuth in a separate gateway process without exposing the token to either memory backend. [Hindsight models](https://hindsight.vectorize.io/developer/models), [Qwen published model](https://huggingface.co/Qwen/Qwen3-Embedding-0.6B-GGUF), [llama.cpp published build](https://github.com/ggml-org/llama.cpp/releases/tag/b12541)

## Reproduce

Use the isolated benchmark checkout root and the existing pinned Pi installation from `lab/pi/package-lock.json`. No global installation is needed. Run package and binary downloads with approved access to the named public registries.

```bash
repo="$(pwd -P)"
deps="$repo/.benchmark-deps"
mkdir -p "$deps/npm" "$deps/models" "$deps/llama"
touch "$deps/empty-user.npmrc" "$deps/empty-global.npmrc"
export UV_NO_CONFIG=1 UV_CACHE_DIR="$deps/uv-cache" UV_PYTHON_INSTALL_DIR="$deps/python"
UV_PYTHON_BIN_DIR="$deps/bin" uv python install 3.12.12 --no-bin
uv venv --python 3.12.12 "$deps/hindsight"
uv venv --python 3.12.12 "$deps/mem0"
uv pip install --index-url https://pypi.org/simple --python "$deps/hindsight/bin/python" 'hindsight-api-slim[embedded-db]==1.2.1' 'pg0-embedded==0.17.0'
uv pip install --index-url https://pypi.org/simple --python "$deps/mem0/bin/python" 'mem0ai==2.2.1' 'qdrant-client==1.18.0'
env npm_config_userconfig="$deps/empty-user.npmrc" \
  npm_config_globalconfig="$deps/empty-global.npmrc" npm_config_cache="$deps/npm" \
  npm install --prefix "$deps/hindsight-js" --registry=https://registry.npmjs.org \
  --ignore-scripts --no-audit --no-fund --save-exact @vectorize-io/hindsight-coding-agents@0.8.7
mkdir -p "$deps/official-hindsight/dist"
cp "$deps/hindsight-js/node_modules/@vectorize-io/hindsight-coding-agents/dist/pi.js" "$deps/official-hindsight/dist/pi.mjs"
shasum -a 256 "$deps/official-hindsight/dist/pi.mjs"
bash eval/benchmark/backends/qualify.sh
```

For real local embeddings, fetch the pinned official assets and compare their checksums to the values above. Start `llama-server` in a terminal, then run the meter in another. Give the meter a new directory for each independently measured pair.

```bash
curl -fsSL -o "$deps/llama-b12541.tgz" \
  https://github.com/ggml-org/llama.cpp/releases/download/b12541/llama-b12541-bin-macos-arm64.tar.gz
curl -fsSL -o "$deps/models/Qwen3-Embedding-0.6B-Q8_0.gguf" \
  https://huggingface.co/Qwen/Qwen3-Embedding-0.6B-GGUF/resolve/370f27d7550e0def9b39c1f16d3fbaa13aa67728/Qwen3-Embedding-0.6B-Q8_0.gguf
shasum -a 256 "$deps/llama-b12541.tgz" "$deps/models/Qwen3-Embedding-0.6B-Q8_0.gguf"
tar -xzf "$deps/llama-b12541.tgz" -C "$deps/llama"
env -i PATH=/usr/bin:/bin TMPDIR="$deps/models" "$deps/llama/llama-b12541/llama-server" \
  -m "$deps/models/Qwen3-Embedding-0.6B-Q8_0.gguf" \
  --embedding --pooling last --ctx-size 8192 --ubatch-size 8192 --host 127.0.0.1 --port 62406

meter="$(mktemp -d /tmp/pi-embedding-meter.XXXXXXXX)"
node eval/benchmark/backends/embedding-meter.mjs http://127.0.0.1:62406 "$meter/ledger.jsonl" "$meter/ready.json"
```

Use the origin printed by the meter as `$meter_url`. Make `HINDSIGHT_API_URL` absent so the runner creates a fresh controlled server. Set `HINDSIGHT_EMBEDDING_URL=$meter_url/hindsight/v1`, `HINDSIGHT_EMBEDDING_METRICS_URL=$meter_url/hindsight/metrics`, `MEM0_EMBEDDING_URL=$meter_url/mem0/v1`, `MEM0_EMBEDDING_DIMENSIONS=1024` and `MEM0_METRICS_URL=$meter_url/mem0/metrics`. Pass `eval/benchmark/backends/hindsight.json` or `eval/benchmark/backends/mem0.json` alongside the common comparison lane to the runner's authorized gateway mode. The runner supplies the capture URL and capability to the backend. All artifacts go into a newly allocated temp output. No Anthropic, OpenAI or xAI env key is needed by the lanes.

A minimal post-delete byte scan works on an explicitly selected synthetic pg0 data directory while the database is stopped.

```bash
python3 - "$pg0_data_directory" 'Zorblat' <<'PY'
import sys
from pathlib import Path
root, marker = Path(sys.argv[1]), sys.argv[2].encode()
for name in ("base", "pg_wal"):
    counts = [p.read_bytes().count(marker) for p in (root / name).rglob("*") if p.is_file()]
    print(name, "files_with_literal", sum(n > 0 for n in counts), "literal_hits", sum(counts))
PY
```

For Mem0's logical SQLite residuals, inspect the run-local `history.db` read-only and count `instr(old_memory, ?)` and `instr(new_memory, ?)` matches grouped by event, plus `instr(content, ?)` matches in the `messages` table. A zero count in the rolling messages table reflects the rows present at measurement.

## Limits and remaining work

- The instrumented score run is owned by the Orchestrator and must make its own budget and answer-quality determinations. Source and fact deletion scope, current active visibility, literal-on-disk traces and automatic recall behavior each have different evidence.
- The hosted credential flow used by Hindsight is optional. Native Mac ARM64 startup, pg0 migration, real Pi plugin operation and full synthetic verification succeeded, so the Agentmemory fallback was not needed.
- Docker was unavailable. The first normal-sandbox loopback bind returned EPERM. Approved isolated loopback execution succeeded. One approval interval ended before a retry could execute. After approval became available the full qualifier completed.
- No design conflict was identified.

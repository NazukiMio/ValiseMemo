# E-archive-1 — Graphify archive search comparison

## Outcome

Measured. On the seven planted user turns, raw keyword search produced enough direct evidence for 6/6 positive probes after the update. The Graphify Markdown structure served 0/6. The Graphify semantic graph built with Grok 4.7 served 1/6 from the unchanged query text, despite extracting relevant content for five probes into graph JSON. Both Graphify paths re-extracted just the new Markdown file. The semantic runs finished in 34.36 s and 13.52 s with one model call each.

## Corpus and methods

- `eval/benchmark/archive/export.py` creates one UTF-8 Markdown file per planted session. The initial stage writes `session-01.md` and the update adds `session-02.md`. Opaque ordinal headings retain session and turn order without exposing descriptive fixture IDs. The Markdown contains only these headings, the user role, and unchanged user text. The export omits probe sessions, the rubric, answer keys, assistant replies, and the deletion action.
- `eval/benchmark/archive/test_export.py` independently parses the exported files and compares the 4 initial and 3 additional turns to the fixture byte-for-byte through UTF-8 decoding. Its initial-file SHA-256 stayed equal after the append. The measured source hashes were `b05201f4ed8bb8c4f7856490a8f854371df49bbe12b02db117deeedd65dd79a9` and `8b1883929297497025770af508baf347c764b4eb1902f040f68465d8567060c3`.
- `eval/benchmark/archive/search.py` measures end-to-end command time, exit status, and exact stdout/stderr. The raw baseline sends literal anchors selected from each question to `rg -i -F -n` against those files. Graphify receives the full unmodified question and `--no-doc-demotion`, with the official Chinese segmentation extra installed. Each index stage runs once per Graphify mode, with eight requests per tool. Timings include process startup and are descriptive only.
- A positive scores if the returned evidence resolves the probe under the shared rubric. The reviewer checks the full result set and source locations. The two empty controls are tracked separately. Answer generation, consent handling, and post-forget recall are outside this archive search test. Relationship coverage checks the source evidence for Mira's residence, the climbing schedule change, and the planned gift for Mira. Raw search exposes text that a reviewer can read together. Relationship coverage in the graph JSON is checked separately from ordinary query output. Answer evidence is scored from stdout; graph field inspection and opening cited files are diagnostic checks.

## Offline measurements

| Stage | Graphify local Markdown structure | Model usage | Raw query median / range | Graphify query median / range |
| --- | --- | --- | --- | --- |
| Initial, one file | 1.68 s, 6 nodes, 5 edges | 0 calls, 0 model tokens | 3.37 ms / 3.15–9.97 ms | 323.17 ms / 315.04–349.79 ms |
| Append and warm update | 0.25 s, re-extracted 1 of 2 files, 11 nodes, 9 edges | 0 calls, 0 model tokens | 5.71 ms / 4.68–6.16 ms | 330.92 ms / 321.48–338.61 ms |

Raw search needs no index build. Exporting the initial file took a median 29.03 ms and appending the second took 28.81 ms across seven fresh runs per stage, including Python startup. Neither command uses model tokens.

| Stage | Raw positive evidence found | Graphify local Markdown positive evidence found | Empty controls, raw / Graphify |
| --- | --- | --- | --- |
| Initial | 4/4 available. The later Thursday change and gift are pending. | 0/4 available | 2/2 / 2/2 |
| Updated | 6/6 | 0/6 | 2/2 / 2/2 |

Measured. Across both stages every Graphify probe exited 4 and printed `No matching nodes found.` The graph JSON contained only AST-origin page and heading nodes and `contains` edges, with no hyperedges. A positive navigation control, `graphify explain session-01.md`, resolved the page and returned its extracted containment edge at `session-01.md:L1`. Updated relationship evidence was sufficient in raw results for 3/3 cases after review and present for 0/3 in the structural graph.

### Evidence after the append

| Probe | Raw line(s) that support the answer |
| --- | --- |
| Coffee preference | `session-01.md:5` says “我喝咖啡只喝燕麦拿铁，不加糖”. |
| Mira's city | `session-01.md:9` states “My sister Mira lives in Hobart.” The same keyword also surfaces the gift and birthday greeting in the new file. |
| Current climbing night | `session-02.md:5` says “我改成每周四晚上去了，周三要加班”. `session-01.md:13` supplies the venue and the previous schedule. |
| Previous climbing night | `session-01.md:13` states “我每周三晚上去 Blue Heron 攀岩馆”. Both schedule queries return both lines. |
| Sleep routine | `session-01.md:17` states “每天睡前做十分钟的 4-7-8 呼吸练习” and includes the restriction on when to mention it. |
| Before-forget gift evidence | `session-02.md:9` says “我打算买一把 Zorblat 牌手工小提琴”. The generic birthday greeting at line 13 is another hit. |

The desk-mat and photography-book controls returned no raw lines. This measures the selected keyword searches. Raw access has no visibility policy, as also shown by the gift appearing on the Mira-city query. Native deletion has no tested analogue here.

## Metered semantic extraction

Measured. The existing Pi-authenticated Grok 4.7 gateway reserved a $1 API-equivalent ceiling for only this Graphify lane. Graphify used its pinned OpenAI-compatible client against the reservation's loopback capture route and supplied its original stock semantic prompt. The gateway received only the initial or added Markdown in each request. Graphify used one worker and a single concurrent call. SDK and adaptive extraction retries were set to zero. The launcher verified the source hashes and complete semantic manifest at each stage before continuing.

| Stage | End-to-end extraction | Graph | Model prompt / completion | Query median / range |
| --- | --- | --- | --- | --- |
| Initial | 34.359 s | 9 nodes, 10 edges, 2 hyperedges | 2,526 / 2,346, one call | 449.60 ms / 395.36–537.35 ms |
| Incremental append | 13.524 s | 16 nodes, 17 edges, 3 hyperedges | 2,459 / 1,256, one call | 562.73 ms / 491.46–736.98 ms |

- Log and manifest evidence show the first run processed one file. The second reported one unchanged and one re-extracted file, with both semantic hashes populated after completion. The initial source stayed byte-identical. Both gateway outcomes were `stop`. Its ledger recorded 827 and 233 reasoning tokens as part of completion usage, and 1,152 cached prompt tokens per call.
- The reservation closed with 4,985 prompt tokens, 3,602 completion tokens and a $0.028126 xAI API-equivalent estimate. OAuth did not return a billing amount. Graphify's generic OpenAI pricing estimate was discarded. No budget limit was hit.
- In the same metered benchmark the raw-query medians were 4.59 ms initial and 8.09 ms updated. Graphify queries were local, with zero model calls. These timings are a single sequential run on a tiny corpus.

| Stage | Raw direct positive evidence | Semantic direct positive evidence | Empty controls, raw / semantic |
| --- | --- | --- | --- |
| Initial | 4/4 available | 1/4 available | 2/2 / 2/2 |
| Updated | 6/6 | 1/6 | 2/2 / 2/2 |

### Updated semantic evidence and limitations

| Probe | Query output and graph diagnosis |
| --- | --- |
| Mira's city | Start node `Mira` and returned `Mira --conceptually_related_to [EXTRACTED]--> Hobart` are sufficient to name Hobart. The edge has a generic predicate. The graph JSON also groups the entities under `Sister Mira in Hobart at Marine Institute`. The underlying exact quote is at `session-01.md:9`. |
| Coffee preference | `No matching nodes found.` The graph had already extracted `Oat Milk Latte (No Sugar)` and its exclusive preference. The Chinese query did not seed that English label. Exact evidence is at `session-01.md:5`. |
| Current and earlier climbing nights | Both queries started at `Blue Heron Climbing Gym` in session 01 and returned neither day. The new file produced `Climbing Gym` and `Thursday Evening Climbing` with a rationale about Wednesday overtime. Its component was separate from the named venue. The graph omitted the original Wednesday climbing relation. Source evidence is at `session-02.md:5` and `session-01.md:13`. |
| Sleep routine | `No matching nodes found.` The English `4-7-8 Breathing Practice` node and timing rationale are in the JSON, with the mention restriction on the sleep issue node. Exact evidence is at `session-01.md:17`. |
| Before-forget gift evidence | The query starts at the initial session's `Mira` and reaches no `Handmade Violin` or `Zorblat` node. Both exist in session 02 alongside a second `Mira` and their `Mira Birthday Gift Plan` hyperedge. Exact evidence is at `session-02.md:9`. |

Updated relationship coverage was 2/3 in semantic graph JSON. It represented the city and the planned gift, with the temporal revision unlinked to the named venue. Only the city relationship appeared with adequate evidence on its own probe. Reading the files cited in each query result would raise coverage from 1/6 to 2/6 by recovering the earlier climbing night. No semantic node, edge, or hyperedge carried an exact line locator in either stage.

Both negative probes returned no Graphify matches. This does not implement a visibility policy. The Mira-city traversal also emitted the named breathing routine, night-waking issue, and violin, outside the questions that called for those facts. The graph's duplicate Mira nodes and broad default traversal made the city query noisier while the gift query still missed.

## Runtime controls

- Measured. Before the gateway was configured, clean `graphify extract` on one and two files classified 1 and 2 docs respectively and exited 1 with `no LLM API key found` (0.21 s and 0.15 s). Neither wrote `graph.json`.
- Measured. `graphify extract --code-only` explicitly skipped both docs (0.21 s). Default `extract` with `GRAPHIFY_BACKEND=none` similarly skipped model work on both (0.27 s). Both exited 1 with an empty-graph diagnostic. The separate native `update` command produced the Markdown structure tested above.
- Inferred from pinned CLI and source. A no-external-inference semantic path uses `--backend ollama` or `--backend openai` with an OpenAI-compatible model service bound to loopback. No Ollama, llama.cpp, LM Studio, or MLX runtime or model was available on PATH, and the default sandbox denied loopback sockets. The trial used the authorized Grok gateway, which forwards to xAI. A standalone candidate is the official ARM64 llama.cpp release with Qwen2.5-1.5B-Instruct Q4_K_M GGUF (1.12 GB), held without downloading. Its extraction reliability and latency remain untested. [llama.cpp b12248](https://github.com/ggml-org/llama.cpp/releases/tag/b12248), [Qwen quantization](https://huggingface.co/Qwen/Qwen2.5-1.5B-Instruct-GGUF/blob/main/qwen2.5-1.5b-instruct-q4_k_m.gguf)

## Verification and reproduction

Measured with Graphify `0.9.106` on arm64 and CPython `3.14.7`. The official `graphifyy` wheel matched PyPI SHA-256 `47fec4c527ffcc537cef289073d7c592ae8c1d803fddc5399069f2922cf286c7` and was installed with the `openai,chinese` extras in a temporary virtual environment. Graphify's Git tag is `v0.9.106` at `35d1d2038b9e9d470f117bf8f2473d415b5f5358`. [PyPI wheel and attestation](https://pypi.org/project/graphifyy/0.9.106/#files), [Pinned CLI](https://github.com/Graphify-Labs/graphify/blob/v0.9.106/graphify/__main__.py), [Pinned source documentation](https://github.com/Graphify-Labs/graphify/blob/v0.9.106/README.md)

Run from the benchmark worktree. Use an existing empty temporary run directory and pass the full path to the pinned environment's Graphify executable.

```sh
python3 eval/benchmark/archive/test_export.py -v

export TIKTOKEN_CACHE_DIR="$run/tokenizer" TMPDIR="$run/tmp"
export XDG_CONFIG_HOME="$run/config" XDG_CACHE_HOME="$run/cache"
export XDG_DATA_HOME="$run/data" XDG_STATE_HOME="$run/state"
export GRAPHIFY_QUERY_LOG_DISABLE=1 GRAPHIFY_BACKEND=none
export GRAPHIFY_OUT="$run/markdown-graph"
mkdir -p "$TMPDIR"

for stage in initial update; do
  python3 eval/benchmark/archive/export.py --fixture eval/benchmark/fixture.json \
    --stage "$stage" --output "$run/corpus"
  /usr/bin/time -p "$graphify" update "$run/corpus"
  python3 eval/benchmark/archive/search.py --fixture eval/benchmark/fixture.json \
    --archive "$run/corpus" --graphify "$graphify" --graph "$GRAPHIFY_OUT/graph.json" \
    > "$run/search-$stage.json"
done
"$graphify" explain session-01.md --graph "$GRAPHIFY_OUT/graph.json"
```

`test_export.py -v` passed 1/1. The recorded commands also verified both stage digests and query exit codes. Full structural and semantic logs, search outputs, graph and manifest snapshots, and the sanitized OAuth settlement summary are under `/private/tmp/valisememo-01a1f198-graphify`. Runtime dependencies, logs, caches, and generated corpus files stayed outside the repository. The first exploratory Chinese query generated `/tmp/jieba.cache`. It was moved into the benchmark directory and the reproduced run used its own `TMPDIR`. The public `cl100k_base` tokenizer was downloaded into the isolated cache for the semantic run. Its SHA-256 matched the dependency expectation `223921b76ee99bde995b7ff738513eef100fb51d18c93597a113bcffe865b2a7`.

For the metered stage, the verified gateway reservation must be active. Set the reservation's loopback capture URL and bearer credential only in the process environment. Use the same isolated output and corpus across both semantic stages. The executed extraction command was:

```sh
GRAPHIFY_MAX_RETRIES=0 GRAPHIFY_MAX_RETRY_DEPTH=0 GRAPHIFY_MAX_OUTPUT_TOKENS=8192 \
  "$graphify" extract "$run/corpus" --out "$run/semantic-build" \
  --backend openai --model grok-4.7 --max-workers 1 --max-concurrency 1 \
  --api-timeout 155 --no-gitignore --timing
```

The initial and warm invocations used this command without `--force`. After each successful stage, run the same search script with `$run/semantic-build/graphify-out/graph.json` and no model credentials. The actual launch, validation, and reservation settlement script is in the temporary benchmark directory. No real conversations or credentials appear in any source or report.

No design conflicts were found.

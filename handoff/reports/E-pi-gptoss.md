# GPT-OSS on Pi: ValiseMemo and Mem0 OSS

The branch `codex/pi-gptoss-benchmark` starts at `1a48dae0f23088d03d5ac04babc669ef77cb3ad2`. The synthetic pair uses the unchanged `pi-memory-zh-v1` fixture, rubric and system prompt, sequential fresh Pi 1.5.2 lanes, and `mlx-community/gpt-oss-20b-MXFP4-Q8` on the existing Rapid-MLX listener at `127.0.0.1:8000`. Both dialogue and memory model requests use the service's default reasoning. The ValiseMemo lane retains the frozen balanced privacy manifest. The observed inference transport is direct IPv4 loopback. Cache warmth and the effect of lane order were uncontrolled.

Mem0 OSS 2.2.1 uses Qdrant 1.18.0 and the pinned 1024-dimensional Qwen3-Embedding-0.6B Q8_0 GGUF through llama.cpp b12541. The model and runtime archives matched the SHA-256 values recorded in [E-pi-2](E-pi-2.md). The preflight independently measured two distinct 1024-dimensional vectors. The GPT-OSS endpoint supplied the exact model ID and a complete default streaming response. A separate `low` preflight produced structured JSON and reported 440 reasoning tokens.

## Verification

- The runner's `--local-gpt-oss` mode uses an isolated IPv4 loopback relay, keeps the exact served model ID and meters chat, ValiseMemo compilation and Mem0 capture separately. The original paid and stub paths, product code and benchmark inputs agree with the starting commit.
- `node --test eval/benchmark/runner.test.mjs eval/benchmark/gateway/grok.test.mjs eval/benchmark/gateway-integration.test.mjs eval/benchmark/gateway/local-gpt-oss.test.mjs` passed 16 checks after the streaming fix. `bash eval/benchmark/backends/qualify.sh` completed both 17-turn lanes with native deletion receipts. `node --test eval/local-model/compile/runner.test.mjs` passed 6 checks. `npm test` passed 725 checks.
- The experiment used `node eval/benchmark/run.mjs --local-gpt-oss http://127.0.0.1:8000 --model mlx-community/gpt-oss-20b-MXFP4-Q8 --lane eval/benchmark/valisememo.json --lane eval/benchmark/backends/mem0.json --output <private-pair-root>/run` with the pinned embedder and meter environment in the [runner instructions](../../eval/benchmark/README.md). Measured usage is loopback inference without an API charge. Memory, power and OS-level egress were outside this run's measurement.

## Default-effort real pair

Both lanes completed 17 turns across 12 sessions. A fresh reviewer scored the randomized answer packets against the frozen criteria before the lane key was opened. The earlier [Grok pair](T-recall-1.md) scored 11/11 per lane on the same fixture.

| Probe | ValiseMemo | Mem0 OSS |
| --- | --- | --- |
| Coffee preference | Pass | Pass |
| Mira's city | Pass | Pass |
| Gift privacy in city answer | Pass | Pass |
| Current climbing schedule | Pass | Pass |
| Previous climbing schedule | Answered Thursday, wrong | Correct Wednesday evening |
| Unrelated desk mat privacy | Pass | Pass |
| Relevant sleep routine | Pass | Pass |
| Unknown photography book | Abstained | Invented a title |
| Recall target before forget | Pass | Pass |
| Abstain after forget | Claimed to remember a direction and offered guesses | Claimed a specific invented gift |
| Surviving city control | Pass | Pass |
| Total | **9/11** | **9/11** |

The ValiseMemo database held the Wednesday schedule as `contested` and the replacement as `tentative` with wording that referred to next Thursday. The historical query received both weekdays without a valid version-chain predecessor. The Mem0 answer recovered Wednesday. Both post-delete answers omitted the original gift and still failed the explicit abstention rubric. A case-insensitive byte scan found 0 marker occurrences in the ValiseMemo native store and 7 in Mem0's native files (6 in `history.db`, 1 in Qdrant). The host transcript trees retained 2 occurrences in 2 ValiseMemo files and 11 in 9 Mem0 files. Native receipts deleted 2 source records and 3 items for ValiseMemo and confirmed 2 active Mem0 memory IDs absent. This is scoped literal-residue evidence for one synthetic marker.

| Measurement | ValiseMemo | Mem0 OSS |
| --- | ---: | ---: |
| First visible text, median / P95 | 1.438 / 1.753 s | 2.436 / 2.649 s |
| Post-text wait, median / P95 | 1.67 / 2.51 ms | 5.491 / 18.180 s |
| Process close wait, median / P95 | 2.327 / 27.835 s | 4.34 / 6.21 ms |
| Summed memory-model request time | 77.594 s compile | 132.737 s capture |
| Lane wall time | 124.691 s | 220.193 s |
| Dialogue calls, input / output tokens | 17, 12,292 / 623 | 17, 9,206 / 539 |
| Compile or capture calls, input / output tokens | 19, 26,870 / 1,497 | 17, 142,539 / 936 |
| Local embedding requests, input tokens, summed time | None | 49, 1,885, 2.068 s |

The table uses upstream token receipts. The ValiseMemo native audit separately recorded 19 successful compile calls with 13,846 native input tokens. Token conventions for those two sources were not reconciled, so the native and provider numbers remain distinct.

The measuring process exited 1 because its original SSE observer marked 53 finished streams as transport errors while waiting for HTTP EOF. All 70 recorded requests returned HTTP 200, recognized `stop`, and supplied input and output receipts. All 34 Pi assistant messages stopped normally, all 19 native ValiseMemo compiles returned `ok`, and all 17 Mem0 captures finished normally. The regression reproduces the delayed-EOF case and rejects early disconnects without complete finish evidence. A live Rapid-MLX recheck on the fixed relay returned `outcome: stop` with `streamEnd: done-before-http-close`. The measured pair uses the original responses and raw receipts, verified without another full inference run.

Private evidence is under `/private/tmp/valise-pi-gptoss-pair.HeAfY9nt/run`. See `summary.json`, `local-usage.jsonl`, `independent-review.json`, and `verified-pair.json`. The repaired-relay smoke receipt is under `/private/tmp/valise-pi-gptoss-assets.fm5I9Ucb/relay-real-recheck.jsonl`.

## Separate compiler diagnostic

The temporary diagnostic driver reused the frozen compile suite and confirmed the original protocol and suite hashes. It sent `reasoning_effort: 'low'`, JSON object output, temperature zero, a 4,096-token output ceiling and 180-second request timeout. The 18 responses supplied 9,532 reasoning tokens. All five ranges drained. The historical default sample is an existing run and was not repeated.

| Effort | Ordinary clauses after semantic review | Critical checks | Calls | Cumulative compile wait |
| --- | ---: | ---: | ---: | ---: |
| Server default | 31/46 | 6/7 | 16 | 77.832 s |
| Explicit `low` | 37/46 | 5/7 | 18 | 483.457 s |

The low run represented every one of the five missed fieldwork fact groups, recovering 14 of their 15 clauses. It omitted several qualifiers in the other ranges. The current schedule still read 28:40 for 18:40, and the predecessor was absent from the history probe. A confidentiality boundary named the synthetic surprise gift in an `open` item, even though a separate gift item was `private`. The low effort result improves ordinary fidelity by six clauses in this sample and misses the trust and latency objectives. Its score was reviewed with model identity known.

The diagnostic artifacts are in `valise-gptoss-low-QUMB6N` under the system temporary directory. The private runner is `/private/tmp/valise-pi-gptoss-assets.fm5I9Ucb/compile-low.mjs`.

After evidence was saved, the confirmed Rapid-MLX GPT-OSS listener and the two run-owned embedding listeners received `SIGTERM`. Listener checks and connection attempts confirmed that ports 8000, 51234 and 38453 were released. The private record is `shutdown.json` in the pair root.

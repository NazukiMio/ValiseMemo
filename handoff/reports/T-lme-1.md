# T-lme-1 — Part 0 (pilot) report

Status: **pilot incomplete: 1 of 5 questions finished; stopped at the 45-minute cap (attempt 2).** No record, no ledger, no promote.

## Observed (measured)
- Pilot ids (`--dry-draw`, seed `pilot-2026-11-21`, 1 per group): `ad7109d1` (IE), `73d42213` (multi_session), `gpt4_2d58bcd6` (temporal), `4b24c848` (knowledge_update), `2311e44b_abs` (abstention). Cache has data, PINS, `judge_prompts.json`.
- Attempt 1 (qwen = OpenRouter key from Hermes, alibaba = coding-plan key, model `qwen3.7-plus`): runner exited after 2705 s with `Judge provider qwen failed (provider http 401)`. A direct check: OpenRouter `/auth/key` and a chat call both 401 with that key; the catalog there lists no `:free` variant of qwen4-max.
- Provider probes (one call each, no key printed): Nous login (Hermes OAuth agent key, base `inference-api.nousresearch.com/v1`) lists `qwen/qwen4-max:free`; one chat call got **429 "temporarily at capacity upstream"**. Its agent key expires 2026-11-21 16:35 UTC (short-lived). Alibaba coding-plan endpoint lists `qwen4-max`; chat call 200 in 5.5 s (`qwen3.7-plus` 6.6 s).
- Attempt 2 (qwen = Nous `qwen/qwen4-max:free`, alibaba = `qwen4-max`, `--judge alibaba`; started 17:03 CET): question 1 (`ad7109d1`, 44 sessions, 232 user + 234 assistant turns, 0 rollovers) finished at about 17:33, **≈ 30 min wall time**, judged correct (`yes`), archive used with 5 hits; the answer was produced. Question 2 had not finished by 17:48; I killed the process at the cap (about 45 min). At 24 min the process had one open connection to `47.94.20.201:443`, CPU 1.5 % (network-bound).
- No `calls.jsonl` or `record.json` is written before the run ends, and the runner prints no progress. I therefore have no call counts, cost, cache hits, per-provider call split, 429 records or switch record.

## Inferred
- ≈ 30 min per question, sequential: the 5 pilot questions plus the oracle pass would need about 3 h; a 60-question S run ≈ 30 h on this route. Part 1 is not feasible as built without concurrency or a faster path.
- The connection IP looks like a Chinese cloud address, so Alibaba probably carried the traffic and the free Nous route was abandoned early. Unverified.
- Compile calls per session vs the 2.3 stub factor: cannot be derived; at 44 sessions, 30 min means about 40 s per session if 2.3 calls each (~17 s per call), which is plausible for a thinking model but not measured.

## Unavailable
Calls, cost, cache hits, per-provider reachability inside the run, 429/switch record, questions 2–5, oracle pass, any score beyond one question.

## Suggestions (product code, out of Test scope)
1. Write `calls.jsonl` incrementally and print per-question progress; record `calls` per provider even when a run is killed.
2. Concurrency across compile calls (or across sessions) before Part 1.
3. Nous agent key is short-lived; long runs need a refresh hook or the Alibaba route as primary.

---

# Part 0b — pilot rerun on the E-lme-2 runner (commit b4a6c14)

Status: **run halted by the runner at 48 min with 0 of 5 questions finished: both providers unavailable (Alibaba free quota exhausted, Nous free route at 429).** Ingest of all five haystacks was almost done. No score, no ledger change.

Command: `run.mjs --seed pilot2-2026-11-21 --per-group 1 --oracle-pass --chain alibaba,qwen --judge alibaba --concurrency 5`, started 17:10 UTC, last call 17:58 UTC. Run dir: `eval/results/longmemeval-2026-11-21-pilot2-2026-11-21` (`run.json`, `calls.jsonl`, `record.json` with `complete:false`; runner wrote the partial record itself, so `partial.mjs` was not needed). Ids: `577d4d32`, `f0e564bc`, `6e984301`, `7a87bd0c`, `c8090214_abs`.

## Per-route ping (measured)
| Time (UTC) | alibaba `qwen4-max` | qwen = Nous `qwen/qwen4-max:free` |
|---|---|---|
| 17:10 (before run) | ok, 1959 ms | ok, 2715 ms |
| 17:59 (after run) | **403 `insufficient_quota`**: "Free quota exhausted ... add funds or disable the 'use free tier only' mode in the management console" | **429** |

## Calls by provider and task (measured, `calls.jsonl`, 1264 rows)
| Provider | Task | Calls | ok | errors | tokens in / out | mean latency (ok+err) |
|---|---|---|---|---|---|---|
| alibaba | compile | 463 | 462 | 1 (403) | 462,570 / 173,674 | 8.7 s |
| qwen | compile | 494 | 67 | 427 (all 429) | 129,554 / 68,771 | 3.1 s |
| qwen | answer | 3 | 0 | 3 (429) | 0 / 0 | 0.8 s |
| any | judge | 0 | | | | run never got to judging |
Retries logged: 301 (qwen compile) + 2 (qwen answer). Switches: 1, alibaba → qwen at call 459, 17:23:45 UTC, reason `http 403` (quota). So Alibaba carried everything for about 13 min (462 ok calls, about 35/min at concurrency 5), then the free Nous route took over and mostly returned 429 for the remaining 35 min.

## Wall time (measured)
Total 48 min to halt. Per question: none finished. Last heartbeat: sessions ingested 46/46, 46/50, 46/50, 47/48, 47/53 (232 of 247). So ingest of a 5-question pilot would have taken about 13 min on Alibaba alone; the earlier sequential single question took about 30 min.

## Compile calls per session vs 2.3
- Measured: 529 successful compile calls over 232 sessions ingested at the last heartbeat = **2.28 per session**. Cache stats (hit+miss over attempts) give 749 lookups / 232 = about 3.2, but those include calls that failed on 429 and were retried or re-requested; I do not trust that as a call rate.
- By kind (measured, miss counts): extract 252, merge 373, profile 62 (+10 hits). Merge is far above the stub's 0.27 per session (about 1.6), extract about 1.0 as expected. Inferred: the 2.3 total matches the stub by coincidence; the mix differs.

## Cache hits (measured)
extract 0/252, merge 0/373, profile 10/62. About as expected: little sharing inside a 5-question sample.

## 429s, retries, switches (measured)
427 compile 429s and 3 answer 429s, all on the Nous free route; Alibaba had zero 429s and one 403 (quota). 303 retries; 1 switch (above). Run halted with "All providers failed for answer (last: provider http 429)".

## Cost
`null`/unknown for both providers (neither reports cost; the runner records 0 with `costKnown:false`). Tokens are in the table. Inferred: Alibaba's free tier was exhausted after about 636k tokens (462k in, 174k out) plus earlier pings and runs from the first pilot attempt; the plan's exact cap is unknown.

## Scores
None (0 of 5 finished; oracle pass not reached). The earlier one-question attempt (Part 0) judged `ad7109d1` correct; for information only.

## Promotion
`run.mjs --promote` refuses both runs ("Unknown run": no complete record). Not promoted; ledger unchanged. Ids to promote to `dev` by hand, as the orchestrator offered:
- first pilot (seed `pilot-2026-11-21`): `ad7109d1`, `73d42213`, `gpt4_2d58bcd6`, `4b24c848`, `2311e44b_abs`
- pilot2 (seed `pilot2-2026-11-21`): `577d4d32`, `f0e564bc`, `6e984301`, `7a87bd0c`, `c8090214_abs`
(Neither run ever scored an id, so there is no ledger row; whether to mark them dev anyway is the orchestrator's call.)

## What blocks the next run
1. Alibaba: the account is in "use free tier only" mode and the free quota is exhausted. The user must add funds or turn that mode off in the Alibaba console. I cannot and did not.
2. Nous free route: upstream 429 "at capacity" (also seen in the probe); not caused by our key.
3. Resumable: `run.mjs --resume <runDir>` would continue once a provider is available; the compile cache already holds the finished compile calls (cache hits would skip them).

---

# Part 0c — pilot on the local model (commit 77b9743)

Here the **"qwen" route means the local Inkling model** (`./Inkling-2-Mini-UD-Q3_K_XL.gguf`, llama-server at `http://127.0.0.1:8080/v1`, 4 slots, ctx 32768, thinking model). `LME_ALIBABA_*` and `LME_GROK_*` were unset (checked: 0 such variables in the run environment). Judge was to be the same local model (not reached).

Command: `run.mjs --seed pilot3-local-2026-11-21 --per-group 1 --oracle-pass --chain qwen --judge qwen --concurrency 4 --timeout-ms 600000`, started 20:46 UTC. Ids: `ec81a493`, `55241a1f`, `gpt4_b5700ca0`, `0ddfec37`, plus one more (see `run.json`). **I stopped the run by hand at 1 h 43 min, not at the 3 h cap** (reason below), and wrote `record.json` with `partial.mjs` (`complete:false`). llama-server was not restarted or touched; no call failed on context length.

## Measured
- Ping before the run: ok, 4.5 s (22 in / 64 out tokens).
- Wall time: 1 h 43 min total; **0 of 5 questions finished** (no answer, judge or oracle call made). Ingest progress at stop: sessions 8/50, 9/51, 9/49, 8/50 (and one more haystack) ≈ 17 % of sessions.
- Calls (all `compile`, `calls.jsonl`, 90 rows): 90 calls, **16 ok, 74 errors, 0 switches**, 51 retries. Every error is `error:network` after **300.6–301.5 s**. Tokens on ok calls: 25,824 in / 9,330 out.
- Mean seconds per ok call: **137 s** (min 39, max 281). Mean over all calls including the failures is about 270 s.
- Compile calls per session: not measurable. 16 ok calls over about 34 sessions ingested; compile-cache stats were empty in the partial record (`byTask: {}`). extract / merge / profile split unavailable.
- Parse failures (malformed compile JSON): none seen in the log rows; the log records no parse outcome, so inferred not measured.
- Answer and judge results: none.

## Why I stopped early (inferred)
The 74 failures all die at about 300 s even though `--timeout-ms 600000` was set (the harness' own `AbortSignal.timeout` is 600 s). I infer Node's default undici fetch timeout (headers timeout 300 s) closes the socket first, so any compile call that takes longer than 5 min on this thinking model is cut off, retried, and the server's work is wasted. At this rate (16 ok calls in 103 min, ≈ 8 sessions per haystack) one haystack would need about 10 h, so the 3 h cap would end with no finished question. Continuing could not change the result.

## Ingest throughput vs Alibaba (Part 0b)
| | Alibaba qwen4-max | local Inkling (4 slots) |
|---|---|---|
| ok compile calls per minute (measured) | ≈ 35 | ≈ 0.16 |
| mean seconds per ok call | 8.7 | 137 |
| sessions ingested per minute, whole run | ≈ 18 (232 in ~13 min) | ≈ 0.33 (34 in 103 min) |
About 100× slower. The local route is not a usable chain for the pilot without changes.

## What would help (not done; product code and server settings are outside Test scope)
1. Raise the fetch timeout above 300 s in the harness (undici dispatcher with larger `headersTimeout`/`bodyTimeout`, or `AbortSignal` plus a custom agent), or stream the response.
2. Disable or cap thinking for compile calls (e.g. a reasoning-budget or `chat_template_kwargs` setting on llama-server); calls average 137 s for about 580 output tokens, so most time is likely reasoning or prompt processing with 4 parallel streams. Not measured separately.
3. Lower concurrency does not fix the 300 s limit by itself; it would shorten each call, though.

---

# Part 0d — pilot on the Colab Inkling-2-Mini endpoint (commit 5a1729b)

Endpoint: Inkling-2-Mini Q8_0 on a Colab G4 via SSH forward `localhost:8000`, `qwen` route, model id `inkling-2-mini`; env sourced from `~/.config/valisememo/colab.env` (no value printed; no `LME_ALIBABA_*`/`LME_GROK_*` set). Judge was the same local model, so verdicts are not comparable with other runs.

## Step 1 — `colab/check.mjs` (measured)
- Thinking-low field that works: `chat_template_kwargs.reasoning_effort=0.0` (also `"none"` in the same place). Top-level `reasoning_effort="none"` has no effect.
- Default thinking: 400 tok, all reasoning, content empty (`finish=length`). Thinking low: 219 tok, 139 chars content, stop. Single stream about 67–70 tok/s; call 3.2–5.9 s.
- Burst of 16: default 16/16 ok, 18.0 s wall, 6332 completion tok, 351 tok/s aggregate; thinking low 16/16 ok, 17.0 s, 4128 tok, 243 tok/s, p50 11.5 s.

## Step 2 — compile-suite gate (measured, automatic lexical scoring only)
`eval/local-model/compile/run.mjs` has no extra-body option, so for the thinking-low run I put a small request-rewriting proxy in my scratchpad (adds the field to each request, forwards to the Colab endpoint); no repo file changed.
| Run | Clauses | Groups | Critical | Wall | Output tokens (extract) |
|---|---|---|---|---|---|
| default thinking | 46/46 | 15/15 | 6 pass, `historical-replacement` fail | 215 s | 9,220 |
| thinking low | 46/46 | 15/15 | 6 pass, `historical-replacement` left as `review` | 125 s | 4,837 |
Qwen3.8-27B reference: 45/46, 6/7 critical (reviewed). Caveat: the reference was a semantic review; mine is the automatic match with no semantic review, and `historical-replacement` needs one. Not a "much lower" score, so I went on. Thinking low is about 1.7× faster with half the output tokens.

## Step 3 — pilot, seed `pilot4-colab-2026-11-22`
Command: `run.mjs --seed pilot4-colab-2026-11-22 --per-group 1 --oracle-pass --chain qwen --judge qwen --extra-body 'qwen={"chat_template_kwargs":{"reasoning_effort":0.0}}' --concurrency 12 --retries 3`. Run complete (`record.json complete:true`, 1 attempt). It ran 2 h 02 min, slightly past my own 2 h cap to finish the oracle pass (the orchestrator set no cap for this run).

### Wall time (measured)
Total 2 h 02 min (01:49–03:51 UTC); all 5 questions ran concurrently. Main pass finished at 1 h 31 (`gpt4_1a1dc16d`), 1 h 38 (`edced276_abs`), 1 h 40 (`0ea62687`), 1 h 53 (`f9e8c073`), 1 h 57 (`726462e0`); the oracle pass took about 5 more minutes. Per-question wall is not separable because of concurrency; ingest ran at about 0.5 session/min per haystack (237 sessions, 46–53 per question, 0 rollovers).

### Calls and tokens (measured, `record.models`)
| Task | Calls | Errors | Input / output tokens | Total call time |
|---|---|---|---|---|
| compile | 958 | 44 (all timeouts) | 1,230,095 / 341,624 | 31.8 M ms summed across parallel calls |
| answer | 10 | 0 | 8,555 / 1,994 | 98 s summed |
| judge | 10 | 0 | 1,782 / 1,702 | 105 s summed |
Total 978 calls (main + oracle), 32 retries, 0 × 429, 0 switches. Cost `null` (local; no billing figure from the runtime). Reasoning tokens recorded 0 (the endpoint did not report them with thinking low). Mean compile call ≈ 33 s (31.8 M ms / 958; mixed with timeouts of 120 s default).

### Errors and timeouts (measured)
44 compile calls hit `error:timeout` (4.6 % of compile calls; probably the 120 s default per-call timeout, not set higher in my command); 32 of them were retried successfully, the rest were covered by later attempts. No connection errors; the forward did not drop.

### Compile calls per session vs 2.3 (measured, cold)
237 sessions: extract 0.996, profile 0.43, **merge 2.43** per session = **3.86 requests per session**, against the stub's 2.3 (extract 1.0, profile 1.0, merge 0.27). Profile is lower than the stub and merge is about 9× higher: this model produces many merge calls. Ok calls 914 / 237 = 3.86.

### Cache hits (measured)
extract 8/245, profile 17/106, merge 5/605.

### Verdicts, for information only (local judge)
Main pass 5/5 correct (one per group: temporal `gpt4_1a1dc16d`, abstention `edced276_abs`, multi_session `0ea62687`, knowledge_update `f9e8c073`, information_extraction `726462e0`). Oracle pass 5/5 correct. No attribution rows (no errors). With n = 1 per group and the same weak local judge this says only that the plumbing reaches the answer; it is not a score.

### Not done / left
Ledger: `run.mjs` created `eval/public/longmemeval/ledger.json` and updated `eval/results/index.json` when it completed; the 5 ids are marked `scored`. I did **not** run `--promote` (the dispatch message did not ask for it); say if you want it. Not touched: Colab runtime (still up and billing at the time of writing), Part 1, commits. Files modified by other sessions (`colab/README.md`, `serve_inkling.py`, `ctl.sh`) are not mine.

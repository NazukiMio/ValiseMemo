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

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

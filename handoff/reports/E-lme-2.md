# E-lme-2 report — LongMemEval runner: incremental logs, concurrency, resume, Alibaba first

Dev (Sonnet). Not committed. Files: only `eval/public/longmemeval/` and this report. No core change, no `eval/results/` or ledger change, no dataset question run, no credential read or printed.

## What changed (files, under `eval/public/longmemeval/`)
- `calllog.mjs` (new): async-context question tag; `summarizeCalls` (one aggregation for live and file-based summaries; counts 429s and retries).
- `chain.mjs`: `ChainClient` now emits every call, retry and switch through `onRecord` as it happens; transient failures back off exponentially with jitter, Retry-After honoured, capped (`maxBackoffMs` 30 s), up to `attempts` (default 3) per provider; abandonment of a provider is shared by all concurrent questions and only moves forward (one switch recorded, not one per question); `halt()` makes later calls fail fast (`RunHalted`); judge stays fixed, never falls back. `providersFromEnv(..., {timeoutMs})`.
- `cache-client.mjs`: single-flight for identical in-flight requests (joiners count as hits); atomic write kept.
- `ingest.mjs`: `onSession(done, total)` callback.
- `progress.mjs` (new): `run.json` manifest, jsonl helpers (a torn last line is ignored), `Monitor` (per-question `[running]` heartbeat and `[done n/N]` lines to stderr), `buildRecord(runDir)` for full and partial records.
- `partial.mjs` (new): `node eval/public/longmemeval/partial.mjs <runDir>` writes `record.json` with `complete:false` until every sampled question (and the oracle pass, if on) is finished; refuses to overwrite a complete record; never touches the ledger.
- `run.mjs`: `--concurrency` (default 6), `--chain` (default `alibaba,qwen`, plus `grok` if `LME_GROK_READY`), `--timeout-ms`, `--retries`, `--heartbeat`, `--resume`, `--per-group` default 6 (30 questions). Run dir now holds `run.json`, `calls.jsonl` (append, `event: call|retry|switch`, plus question id), `questions.jsonl` (append per question), `oracle.jsonl` (append per oracle result), `record.json`. Fatal error (judge failure, all providers failing) halts the chain, writes a partial record, exits non-zero, leaves the ledger alone. Ledger ids become `scored` only after a complete record. `--out-root` runs no longer add to `eval/results/index.json`.
- `ping.mjs` (new): one short call per configured route.
- `stub.mjs`: same call tagging and `onRecord`. `README.md` updated (commands, behaviour notes, `--judge alibaba` in the example).
- Tests: `runner.test.mjs` (8 new). `chain-cache.test.mjs` updated for the new default of 3 attempts and the extra `at` / `question_id` fields in a call record.

## Verification
| Command | Result | How known |
|---|---|---|
| `node --test eval/public/longmemeval/*.test.mjs` | 29 pass, 0 fail | measured |
| `npm test` | 746 pass, 2 skipped, 0 fail | measured |
| `npm run typecheck` | clean | measured |
| `node eval/harnesses/pi/e2e/e2e.mjs` | **not run** (needs `npm ci`, needs network) | not verified |

New tests cover: SIGKILL after 2 of 5 questions leaves `calls.jsonl` and 2 rows and no record or ledger; partial record `complete:false`, 2/5; resume skips the 2 finished questions (no later call carries their ids), `record.attempts` = attempt 1: 2 questions, attempt 2: 3 questions, ledger gets 5 `scored` only then; resume with a different seed is refused; stub `--concurrency 6` equals `--concurrency 1` in answers, judge replies, attribution, scores and oracle scores (10 questions); cache: 8 concurrent identical requests make 1 inner call, 40 concurrent writes from two clients leave 21 valid files and no temp files; retry then success, Retry-After wait ≥ 50 ms, backoff cap, 429 count; three concurrent questions failing the same provider record one switch and carry their ids; a judge failure rejects `runBenchmark` and leaves the finished rows delivered; heartbeat line format; ping output has no URL or key.

## Real check (plan item 7)
- **Real routes: not run.** No `LME_*` variable is set in this shell, so `ping.mjs` printed "not run: no provider configured". I did not look for keys. Test does the real-route check in the pilot rerun (`node eval/public/longmemeval/ping.mjs`).
- **Wiring against a local fake server (measured, no real provider):** a throwaway HTTP server on 127.0.0.1 returning canned JSON and every 7th Alibaba request a 429. `ping.mjs` and a full `run.mjs` (real code path: `--data-file` = the invented fixture, `--chain alibaba,qwen --judge alibaba --concurrency 3`, temp out-root and ledger) completed 5/5 questions: 3 retries after 429, 0 switches, 429 count and per-provider calls in the heartbeat lines and the record. This shows the chain, retry, log and resume plumbing work; it says nothing about real latency, rate limits or reply quality.

## Limits and notes
- Wall-time gain from concurrency is **not measured** (needs a real run; Test). Six workers may hit Alibaba rate limits that the pilot did not; the 429 count is in the heartbeat, `calls.jsonl` and `record.models.rows[].errors429`.
- Cost is `null`/`costKnown:false` when a provider reports none; no pricing is guessed.
- A resumed run's `callEstimate` covers its latest attempt only (stated by `attempt` in the entry). `record.compileCache` sums all attempts.
- The compile cache namespace is the chain order (`alibaba:m+qwen:m`), so a different `--chain` order starts a fresh cache. `--resume` refuses a changed chain.
- `LME_STUB_DIE_AFTER` is a stub-only test hook (self-SIGKILL), documented in the README.
- Schema: `record.schemaVersion` is now 2 (adds `complete`, `finished`, `attempts`, `models.retries`, `errors429`); `run.json` is new.
- A killed process loses at most the call in flight; a torn last jsonl line is skipped on read.
- Out of scope, untouched: compile behaviour and prompts, retrieval, Grok live runs (the grok path is unchanged and still not exercised live), the scored run.

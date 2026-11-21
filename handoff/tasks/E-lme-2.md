# E-lme-2 — LongMemEval runner: progress, concurrency, resume, Alibaba first

Entry: `codex/public-benchmark` at the commit that adds this sheet. Suggested tier: Sonnet / high (see `CLAUDE-ROUTING.md`). Own `eval/public/longmemeval/` and `handoff/reports/E-lme-2.md`. Do not change `packages/core/` behavior; if the runner needs a hook the core does not expose, stop and report it. Rules: `docs/07_evaluation.md` §7.8.

## Why

The T-lme-1 pilot (`handoff/reports/T-lme-1.md`, Part 0) finished 1 of 5 questions in 45 minutes: about 30 minutes per question, run one after another, network-bound (1.5% CPU). The runner writes `calls.jsonl` and `record.json` only at the end and prints no progress, so the killed run left no call counts, cost, cache hits or switch record. The free Nous route answered 429 and its key is short-lived; the Alibaba `qwen4-max` route answered in about 5 s.

## Finish line

1. **Evidence survives a kill.** Every model call is appended to `calls.jsonl` when it completes (task, provider, model, ms, tokens, cost, outcome, question id; never prompt text or credentials). Each finished question is appended to `questions.jsonl` at once. The runner prints one progress line per finished question and a periodic heartbeat for running ones (question id, sessions ingested / total, elapsed, calls by provider, 429 count). A command builds a partial `record.json` from a run directory, marked `complete: false`, with the same summaries as a full record over the finished questions.
2. **Concurrency.** `--concurrency N` runs N questions at once (default 6). Each question keeps its own store; the shared compile cache must be safe under concurrent writers (no torn or lost entries). Under the stub, a run with `--concurrency 6` produces the same per-question answers, verdicts and attribution as `--concurrency 1` (test).
3. **Chain order and limits.** The provider order is set by `--chain` (for example `alibaba,qwen,grok`); the default puts Alibaba first. A 429 or timeout backs off and retries within a cap, then moves to the next provider; every retry and switch is in `calls.jsonl` and the summary. Per-call timeout is configurable. The judge stays fixed for the run and never falls back (an unrecoverable judge failure stops the run with the evidence written so far).
4. **Resume.** `--resume <runDir>` continues a stopped run with the same seed and config: finished questions are skipped, the compile cache is reused, and the record states which questions came from which attempt. Ledger ids become `scored` only when the run is complete; a partial run never changes the ledger.
5. **Sample size.** `--per-group` defaults to 6 (30 questions, 6 per group), the current size in `docs/appendix/parameters.md`. 12 per group stays available by flag.
6. **Checks.** `node --test eval/public/longmemeval/*.test.mjs` covers incremental logging after a simulated kill, partial record, concurrency equality, cache under concurrent writes, retry/switch logging, resume skipping finished questions, ledger untouched by a partial run. `npm test` and `npm run typecheck` pass. Pi e2e is still out of reach without `npm ci`; say so if not run.
7. **Real check, small.** One real call per configured provider route (Alibaba, and qwen via Nous if its key is valid), using the env names in the harness README, to confirm the chain wiring. No dataset question run; the pilot rerun belongs to Test.

Not in scope: changing compile behavior or prompts, retrieval changes, Grok live runs, the scored run.

Send a plan first and wait for approval. Report commands, results and limits; say for each key claim whether it was measured, inferred or guessed. Do not commit. Never print credentials. Never touch `eval/datasets/` or `future/`.

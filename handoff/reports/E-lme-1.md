# E-lme-1 report — LongMemEval offline harness

Dev session, Sonnet. Nothing committed. Only `eval/public/longmemeval/` and this report were added; `packages/core/`, `eval/synth/`, `eval/results/` and the ledger are untouched.

## What changed (all new, `eval/public/longmemeval/`)
`fetch.mjs`, `dataset.mjs`, `sample.mjs`, `ledger.mjs`, `ingest.mjs`, `cache-client.mjs`, `chain.mjs`, `judge.mjs`, `attribute.mjs`, `stub.mjs`, `run.mjs`, `fixture/longmemeval_fixture.json` (12 invented questions, all types + 2 abstention), `README.md` (commands, credential env names), `SOURCE.md` (pins `TODO-pin`), and 3 test files (19 tests). `ledger.json` is not committed yet: the first draw against the real dataset creates it (ids need the downloaded data).

## Verification (measured, run in this worktree)
| Command | Result |
|---|---|
| `node --test eval/public/longmemeval/*.test.mjs` | 19 pass, 0 fail |
| `npm test` | 746 pass, 0 fail, 2 skipped (748 total) |
| `npm run typecheck` | clean |
| `node eval/harnesses/pi/e2e/e2e.mjs` | **NOT VERIFIED**: fails with "Pi is not installed for the evaluation harness" (`eval/harnesses/pi/node_modules` is absent in this fresh worktree). Needs `npm ci` there (network); I did not run it. I touched no Pi file, so I infer, not measured, that it is unaffected. |
| `node eval/public/longmemeval/run.mjs --stub --seed 1 --per-group 2 --oracle-pass` | end to end offline; record, questions.jsonl, calls.jsonl written to a temp dir |

## Design as built (matches approved plan unless listed under deviations)
- Ingest uses only `startSession`/`preTurn`/`postTurn`/`endSession` with dataset dates as `now`; compile happens at session boundaries; rollover disabled inside dataset sessions via `RolloverConfig` (Infinity limits). Stub fixture showed 0 rollovers (measured).
- Attribution uses `RecallObservation` (`observe` hook exists, no core change needed) plus `item_evidence` → `records` → `sessions.host_session_id` (= dataset session id). Evidence is matched at turn level via `has_answer` turns, falling back to session level; the granularity is recorded per question. No `candidates-only` fallback was needed.
- Ledger marks ids `scored` only after record.json is written; `--promote <runId>` moves them to `dev`.
- Index entry uses `kind: public_benchmark`, evidence `pending_review`; stub runs never touch the index or the real ledger.

## Estimate for the orchestrator (from the stub; inferred, not real-model behaviour)
Cold-cache compile requests per haystack session: extract 1.0, profile 1.0, merge ~0.27 (stub fixture, 26 sessions) → ~2.3 per session; plus 1 answer and 1 judge call per question (x2 with `--oracle-pass`, though oracle haystacks are short). Expected count for 60 S-variant questions ≈ 2.3 × (total sampled sessions) + 120. Multiply by the sessions per question in the real sample (known only after download; I did not assume a number). Real models may extract several candidates, trigger more merges, and chunk long sessions, so merge/profile counts are likely higher. Cache hits will mostly be `extract` across shared filler sessions (fixture: extract hit 22/40, profile 8/40, merge 6/13 across main+oracle pass).

## Deviations and gaps
1. Judge prompts: not reproduced, per orchestrator. `judge.mjs` loads `<cache>/longmemeval/judge_prompts.json` (format in the file); producing that from the pinned upstream evaluation source is **left**; a real run refuses to start without it. Only the stub judge is exercised.
2. Abstention wrong answers get class `abstention` (no a–d trace), an addition to a–d.
3. Grok path (`grokProvider`) follows `grok.mjs` reserve/settle shapes by reading its source; it was **not run against a live gateway**. Whether the lane URL accepts the gateway token as bearer is inferred.
4. Alibaba/qwen request shape is plain OpenAI chat completions; untested against the real providers. Qwen free model id and Alibaba base URL/model are env-supplied.
5. Runs sequentially (no concurrency); a 60-question S run will be slow. Not built, noted.
6. `archive_used` default on, `--no-archive` supported. Archive lookup is a single pre-run call (the one-shot answer cannot call tools), recorded in config.
7. `questions.jsonl` stores the injected context per question (public data, as agreed); `calls.jsonl` stores no prompt/reply text or credentials (tested with a fake key).
8. Fixture and sampling cannot be validated against the real dataset's counts until download; the 12-per-group draw logic (IE split 6/4/2 over 70/56/30 pools) is tested as arithmetic only.

## Design conflicts
None found. Ledger-on-first-draw instead of pre-listing ids is a consequence of the dataset not being downloadable here.

## Left
Pin values and licence in `SOURCE.md`/`fetch.mjs`; judge prompt extraction; first `--dry-draw` on the real dataset; `npm ci` in `eval/harnesses/pi` to run the e2e; T-lme-1 scored run.

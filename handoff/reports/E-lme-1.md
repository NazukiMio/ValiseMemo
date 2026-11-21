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

## E-lme-1b — pins, judge prompts, real-data validation

Same rules: no commit, no download, nothing drawn into `ledger.json` (it still does not exist), no dataset content printed (counts and ids only). Files in the cache were re-hashed and match the pins (measured).

### What changed
- `fetch.mjs`: real `PINS` (HF revision `98d7416c…`, GitHub `9e0b455f…`, sizes, sha256, licence MIT). The loader maps variant `s` to `longmemeval_s_cleaned.json`, `oracle` to `longmemeval_oracle.json` (`dataset.mjs`). `fetch.mjs` still verifies sha256 and now also covers `evaluate_qa.py` and the licence; URLs are built from repo+revision (not exercised: no download). A real run now checks the data file against the pinned sha256 before starting.
- `SOURCE.md`: all `TODO-pin` replaced; upstream judge model recorded.
- `extract-judge.mjs` (new): checks the source sha256, extracts each template literal from `get_anscheck_prompt` exactly, requires the 7 keys with 3 `{}` slots each. Ran it: `judge_prompts.json` written to the cache; every template string was also checked as a verbatim substring of `evaluate_qa.py` (measured). `judge.mjs` now fills slots as `str.format` does, sends the template as the only user message and uses upstream's label rule (`yes` substring). Not capped at `max_tokens` 10 (thinking models); upstream used gpt-4o-2024-08-06 at temperature 0, so scores compare to published ones only with the same judge (§7.8 rule 6).
- `ingest.mjs`: two fixes found by validating on the real file (see below): empty turns are skipped; the question phase runs at `max(question_date, last session stamp + 1h)`.
- Tests: 21 pass (2 new: empty turns / question-phase time, extractor on a python-shaped source and wrong-hash refusal). `npm test`: 746 pass, 2 skipped, 0 fail. `npm run typecheck`: clean. Pi e2e not rerun (still needs `npm ci`).

### Loader validated on the real S and oracle files (measured)
- 500 questions in both; oracle ids are all in S; no duplicate ids; all dates parse; `answer_session_ids` non-empty for all 500 (abstention included); `has_answer` marks exist in 479 questions; 32 answers are numbers (judge uses `String(answer)`).
- By `question_type`: single-session-user 70, single-session-assistant 56, single-session-preference 30, multi-session 133, temporal-reasoning 133, knowledge-update 78. Abstention (`_abs`): 30 (single-session-user 6, multi-session 12, temporal-reasoning 6, knowledge-update 6).
- Harness groups (abstention removed from the others): information_extraction 150 (64 / 56 / 30 by sub-type), multi_session 121, temporal 127, knowledge_update 72, abstention 30. The 12-per-group draw is feasible; dry draw (seed `dry-1`) gave 60 ids, 12 per group, IE split 5/5/2, reproducible. **Capacity: only 2 full 60-question draws exist** (abstention pool 30 → 12 + 12, 6 left; knowledge_update allows 6). So the "not enough unused ids" switch rule of §7.8 fires after two scored runs regardless of the 90% rule.
- Data quirks the harness now handles: 12 empty turns; 1,942 sessions start with an assistant turn (fine: `postTurn`); 211 questions list sessions out of date order (sorted); 95 questions have two sessions with the same timestamp (stable order); in 76 questions, 1,475 sessions are stamped up to 24 h after `question_date` (same day; previously the question phase would have run before them and archive lookup would have cut them off).

### Real call estimate for one 60-question S sample (measured counts; the per-session factor is inferred)
- Sessions per question: mean 47.7, p50 48, p90 52, min 38, max 62. Turns per question: mean 494 (user 245), p50 491, p90 532; 10.3 turns per session. Text ≈ 489k characters per question (p90 500k), i.e. ≈ 29M characters for the sample (≈ 7M tokens at 4 chars/token, inferred).
- Over 20 seeded draws: sample sessions mean 2,866 (range 2,820–2,902); distinct session ids mean 2,789. Sharing is low: **≈ 77 sessions (2.7%) repeat within a sample**, so extract cache hits ≈ 77 (about 1 in 37). Across all of S, 3,942 of 19,195 distinct session ids appear in more than one question, but a 60-question sample rarely draws two of them.
- Expected compile calls at the stub factor 2.3 per session (extract 1.0, profile 1.0, merge ~0.27): ≈ 6,600 cold, ≈ 6,500 after extract hits. Plus 60 answer and 60 judge calls: **≈ 6,600 model calls**. The factor comes from the stub (one candidate per user turn); a real model may extract several candidates per session, trigger more merges and split long sessions, so treat 6,600 as a floor-ish estimate, not a ceiling. `--oracle-pass` adds roughly the evidence sessions (few per question; not measured here) plus 120 answer/judge calls.
- User-turn `preTurn` recalls (≈ 14,700 per sample) are local and make no model call, but they cost CPU time; no timing measured.
- A free-tier qwen chain will probably hit rate limits at this volume; the harness falls back and records the switch, but the orchestrator should expect Alibaba or Grok to take part of the run, and Grok is capped by `--max-usd`.

### Left
`judge_prompts.json` lives in the cache (regenerate with `extract-judge.mjs`); first provider smoke test (qwen/Alibaba/Grok) with a 1–2 question dry run belongs to T-lme-1; `npm ci` for the Pi e2e.

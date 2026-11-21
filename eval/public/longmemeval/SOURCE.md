# LongMemEval source

Status: **unpinned**. `fetch.mjs` refuses to run until every `TODO-pin` below and in `fetch.mjs` is filled by the orchestrator after the user approves the download.

| Item | Value |
|---|---|
| Benchmark | LongMemEval (long-term interactive memory for chat assistants) |
| Variants used | `s` (long haystack) and `oracle` (evidence sessions only) |
| Source URL | TODO-pin |
| Revision / commit | TODO-pin |
| sha256 `longmemeval_s.json` | TODO-pin |
| sha256 `longmemeval_oracle.json` | TODO-pin |
| Official evaluation source (judge prompts) | TODO-pin (URL, revision, sha256) |
| Licence | TODO-pin (record the upstream licence text and name here before the first scored run) |

Dataset files live outside the repo: `$VALISE_BENCH_CACHE/longmemeval/` (default `~/.cache/valisememo-bench/longmemeval/`). They are never committed. The repo stores question ids only (`ledger.json`).

Judge prompts: not reproduced in this repo. After the approved fetch, a follow-up step extracts the official per-type templates from the pinned evaluation source into `<cache>/longmemeval/judge_prompts.json` (format documented in `judge.mjs`); a real run refuses to start without it.

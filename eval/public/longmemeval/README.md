# LongMemEval harness (E-lme-1)

Scores ValiseMemo on a fresh stratified sample of LongMemEval (docs/07 §7.8). Offline-testable; the first real run is a separate Test task.

## Files
`fetch.mjs` (download + sha256 pin, never run by tests) · `dataset.mjs` · `sample.mjs` (seeded stratified draw) · `ledger.mjs` / `ledger.json` (ids + status only) · `ingest.mjs` (haystack replay through `startSession` / `preTurn` / `postTurn` / `endSession`, then the question phase) · `cache-client.mjs` (public-data compile cache) · `chain.mjs` (model chain + call log) · `judge.mjs` + `extract-judge.mjs` (official prompts, extracted from the pinned source) · `attribute.mjs` (failure classes a–d) · `run.mjs` (CLI) · `fixture/` (invented stub dataset) · `*.test.mjs`.

## Commands
```bash
node --test eval/public/longmemeval/*.test.mjs                              # offline tests
node eval/public/longmemeval/run.mjs --stub --seed 1 --per-group 2 --oracle-pass   # offline stub run (temp dirs; ledger and results untouched)
node eval/public/longmemeval/extract-judge.mjs                              # regenerate judge_prompts.json from the pinned evaluate_qa.py (checks sha256)
node eval/public/longmemeval/run.mjs --seed <s> --dry-draw                  # real dataset: show the draw, change nothing
node eval/public/longmemeval/run.mjs --seed <s> [--oracle-pass] [--no-archive] [--judge qwen] [--max-usd 2]
node eval/public/longmemeval/run.mjs --promote longmemeval-<date>-<seed>    # after the run was reported: scored -> dev
```
A real run needs the fetched dataset, filled pins, the official judge prompts file and at least one provider. It writes `eval/results/longmemeval-<date>-<seed>/{record.json,questions.jsonl,calls.jsonl}`, adds the run to `eval/results/index.json` with evidence `pending_review`, and marks the ids `scored` only after the record is written.

## Credentials (environment only; never printed or stored)
| Provider | Variables |
|---|---|
| qwen (first) | `LME_QWEN_BASE_URL`, `LME_QWEN_API_KEY`, optional `LME_QWEN_MODEL` (default `qwen/qwen4-max:free`), `LME_QWEN_MODEL_MAIN` |
| Alibaba (second) | `LME_ALIBABA_BASE_URL`, `LME_ALIBABA_API_KEY`, `LME_ALIBABA_MODEL`, optional `LME_ALIBABA_MODEL_MAIN` |
| Grok (third) | `LME_GROK_READY` = path to the ready JSON written by `eval/benchmark/gateway/grok.mjs`; cap with `--max-usd` (reservation) |

The user maps their existing keys to these names; the harness reads no other config file. A provider whose variables are missing is skipped.

## Behaviour notes
- Fallback: a provider that fails an attempt and its retry (transient errors only are retried) is abandoned for the rest of the run; each switch is recorded (`record.models.switches`).
- Judge: one provider fixed per run (`--judge`, default the first configured); it never falls back.
- Compile cache: `<cache>/longmemeval-compile/<compile chain id>/<task>/<hash>.json`, owner-only, public data only. Expect hits mostly on `extract`; `merge` and `profile` prompts include store state. Per-task hits and misses are in `record.compileCache`.
- Rollover is disabled inside dataset sessions; dataset sessions are the logical sessions. `record.config` states privacy mode (`balanced` default), archive on/off and compile chain.

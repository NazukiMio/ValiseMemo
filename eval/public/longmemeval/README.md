# LongMemEval harness (E-lme-1, E-lme-2)

Scores ValiseMemo on a fresh stratified sample of LongMemEval (docs/07 §7.8). Offline-testable; the first real run is a separate Test task.

## Files
`fetch.mjs` (download + sha256 pin, never run by tests) · `dataset.mjs` · `sample.mjs` (seeded stratified draw) · `ledger.mjs` / `ledger.json` (ids + status only) · `ingest.mjs` (haystack replay through `startSession` / `preTurn` / `postTurn` / `endSession`, then the question phase) · `cache-client.mjs` (public-data compile cache) · `chain.mjs` (model chain + call log) · `judge.mjs` + `extract-judge.mjs` (official prompts, extracted from the pinned source) · `attribute.mjs` (failure classes a–d) · `run.mjs` (CLI) · `progress.mjs` / `partial.mjs` (run-dir evidence, partial record) · `calllog.mjs` · `transport.mjs` (HTTP without the 300 s fetch cut) · `ping.mjs` · `fixture/` (invented stub dataset) · `*.test.mjs`.

## Commands
```bash
node --test eval/public/longmemeval/*.test.mjs                              # offline tests
node eval/public/longmemeval/run.mjs --stub --seed 1 --per-group 2 --oracle-pass   # offline stub run (temp dirs; ledger and results untouched)
node eval/public/longmemeval/extract-judge.mjs                              # regenerate judge_prompts.json from the pinned evaluate_qa.py (checks sha256)
node eval/public/longmemeval/run.mjs --seed <s> --dry-draw                  # real dataset: show the draw, change nothing
node eval/public/longmemeval/run.mjs --seed <s> --chain alibaba,qwen --judge alibaba [--extra-body qwen='{"chat_template_kwargs":{"enable_thinking":false}}'] [--concurrency 6] [--per-group 6] [--oracle-pass] [--no-archive] [--max-usd 2]
node eval/public/longmemeval/run.mjs --resume <runDir>                      # continue a stopped run (same seed, config, chain; finished questions are skipped)
node eval/public/longmemeval/partial.mjs <runDir>                           # record.json (complete:false) from a stopped or running run dir
node eval/public/longmemeval/ping.mjs                                       # one short call per configured route; no dataset content
node eval/public/longmemeval/run.mjs --promote longmemeval-<date>-<seed>    # after the run was reported: scored -> dev
```
A real run needs the fetched dataset, filled pins, the official judge prompts file and at least one provider. The default sample is 30 questions (`--per-group 6`); `--per-group 12` gives 60. It writes `eval/results/longmemeval-<date>-<seed>/{run.json,calls.jsonl,questions.jsonl,oracle.jsonl,record.json}`, adds the run to `eval/results/index.json` with evidence `pending_review`, and marks the ids `scored` only after the record is written.

## Credentials (environment only; never printed or stored)
| Provider | Variables |
|---|---|
| qwen | `LME_QWEN_BASE_URL`, `LME_QWEN_API_KEY`, optional `LME_QWEN_MODEL` (default `qwen/qwen4-max:free`), `LME_QWEN_MODEL_MAIN` |
| Alibaba (default first) | `LME_ALIBABA_BASE_URL`, `LME_ALIBABA_API_KEY`, `LME_ALIBABA_MODEL`, optional `LME_ALIBABA_MODEL_MAIN` |
| Grok (last, only when `LME_GROK_READY` is set) | `LME_GROK_READY` = path to the ready JSON written by `eval/benchmark/gateway/grok.mjs`; cap with `--max-usd` (reservation) |

Optional per provider: `LME_QWEN_EXTRA_BODY`, `LME_ALIBABA_EXTRA_BODY` (a JSON object merged into every chat request body for that provider).

The user maps their existing keys to these names; the harness reads no other config file. A provider whose variables are missing is skipped.

## Behaviour notes
- Evidence survives a kill: every call, retry and switch is appended to `calls.jsonl` when it happens (`event: call|retry|switch`; task, provider, model, ms, tokens, cost, outcome, question id; no prompt, reply or key). Each finished question is appended to `questions.jsonl`, each oracle result to `oracle.jsonl`. Cost stays `null` when a provider reports none; pricing is not guessed. One `[done n/N]` line per question and a `[running]` heartbeat (`--heartbeat <s>`, default 60; 0 = off) go to stderr.
- Concurrency: `--concurrency N` (default 6) runs N questions at once, each with its own store. Calls are tagged with their question through an async context, no core hook needed. The compile cache is safe for concurrent writers (atomic rename; identical in-flight requests make one call).
- Chain: `--chain alibaba,qwen,grok` sets the order (default `alibaba,qwen`, plus `grok` when `LME_GROK_READY` is set). A transient failure (429, 5xx, timeout, network) backs off exponentially with jitter (Retry-After honoured, capped at 30 s) and retries up to `--retries` attempts (default 3); then the provider is abandoned for the rest of the run, for all questions, and the switch is recorded. `--timeout-ms` sets the per-call timeout (default 120000).
- Long calls: chat calls use `transport.mjs` (`node:http`/`https`), not the global `fetch`, whose undici closes a request with no response headers after 300 s regardless of `--timeout-ms`. `--timeout-ms` is the only clock and covers connect, headers and body; it ends as `error:timeout`, while resets and refusals are `error:network`.
- Extra body: `--extra-body name='<json>'` (repeatable; a bare `<json>` applies to every provider in the chain) or `LME_<NAME>_EXTRA_BODY`; the flag wins. It is merged into the request after the defaults (`temperature`, `response_format` can be overridden); `model`, `messages` and `stream` are refused. It is written to `run.json` and `record.json` (`config.extra_body`), so **never put secrets in it**. It changes the compile cache namespace (`qwen:<model>#<hash>`), so thinking-on and thinking-off runs never share entries. `--resume` needs the same value (flag or env) again and refuses a changed or missing one. Not allowed with `--stub`.
- Empty replies: a reply with empty or whitespace-only `content` (with or without `reasoning_content`) is `error:empty_content`, retried like a malformed reply, then the chain moves on. For the judge it stops the run; for an answer call, once every provider has failed, the normal fatal-error rule applies. Reasoning token counts (`usage.completion_tokens_details.reasoning_tokens`) are kept as `tokens.reasoning`, also on error rows, and summed in `record.models.rows[].reasoning`.
- Judge: one provider fixed per run (`--judge`, default the first in the chain; write it explicitly); it never falls back. An unrecoverable judge failure (or all providers failing) halts the run: later calls fail fast, the evidence written so far stays, a partial record is written, the exit code is non-zero, and the ledger is unchanged.
- Resume: `--resume <runDir>` reads `run.json` (seed, ids, config, chain) and runs only unfinished questions; each row records its `attempt`, and `record.attempts` lists which questions came from which attempt. A flag that disagrees with the stored run is an error. Ledger ids become `scored` only when a run completes; a partial or killed run never writes the ledger.
- Test hook: `LME_STUB_DIE_AFTER=<n>` (stub runs only) kills the process after n finished questions, to test the kill path.
- Compile cache: `<cache>/longmemeval-compile/<compile chain id>/<task>/<hash>.json`, owner-only, public data only. Expect hits mostly on `extract`; `merge` and `profile` prompts include store state. Per-task hits and misses are in `record.compileCache`.
- Rollover is disabled inside dataset sessions; dataset sessions are the logical sessions. `record.config` states privacy mode (`balanced` default), archive on/off and compile chain.

# E-lme-3 — LongMemEval runner: long calls and extra request fields

Entry: `codex/public-benchmark` at the commit that adds this sheet. Suggested tier: Sonnet / high. Own `eval/public/longmemeval/` and `handoff/reports/E-lme-3.md`. No `packages/core/` behavior change. Rules: `docs/07_evaluation.md` §7.8.

## Why

T-lme-1 Part 0c (`handoff/reports/T-lme-1.md`): with `--timeout-ms 600000`, 74 of 90 local-model calls died as `error:network` at 300.6–301.5 s. Most likely Node's default undici headers/body timeout (300 s) closes the socket before the runner's own timeout. Next runs use a self-hosted Inkling-2-Mini endpoint (Colab, OpenAI-compatible, vLLM or llama.cpp) where thinking must be switchable per request.

## Finish line

1. A call that takes longer than 300 s but less than `--timeout-ms` completes. Test with a local fake server that answers after a delay longer than a shortened default (do not sleep 300 s in tests; make the dispatcher timeouts follow `--timeout-ms` and prove it with a small value). Timeouts are still recorded as `error:timeout`, distinct from other network errors.
2. `--extra-body <json>` (and an env per provider, e.g. `LME_QWEN_EXTRA_BODY`) merges extra fields into every chat request for that provider, e.g. `{"chat_template_kwargs":{"enable_thinking":false}}`. The value is recorded in `run.json` and `record.json` config; `--resume` refuses a changed value. It must change the compile cache namespace (a thinking-on and thinking-off run never share cache entries).
3. Replies that carry `reasoning_content` and empty `content` are recorded as such (outcome `error:empty_content`), not parsed as an empty answer; reasoning token counts are kept if the server reports them.
4. `node --test eval/public/longmemeval/*.test.mjs`, `npm test`, `npm run typecheck` pass.

Not in scope: Colab setup (a separate infra session does it), compile behavior, the benchmark run.

Send a plan first and wait for approval. Do not commit. Never print credentials. Never touch `eval/datasets/` or `future/`.

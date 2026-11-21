# E-lme-3 report — long calls and per-provider extra request fields

Dev (Sonnet). Not committed. Files: only `eval/public/longmemeval/` and this report. No core change, no `eval/results/` or ledger change, no real provider called, no credential read or printed.

## What changed (under `eval/public/longmemeval/`)
- `transport.mjs` (new): default HTTP transport on `node:http`/`https` with the shape the chain reads (`ok`, `status`, `headers.get`, `json()`). It has no hidden timeout; the caller's `AbortSignal.timeout(--timeout-ms)` is the only clock and covers connect, headers and body. `ChatProvider` uses it unless a `fetchImpl` is injected (tests).
- `chain.mjs`:
  - `error:timeout` (our timer) stays distinct from `error:network` (reset, refused).
  - `checkExtraBody`, `resolveExtraBodies`, `extraBodyTag`; `ChatProvider({extraBody})` merges the object after the defaults (it may override `temperature`, `response_format`; `model`, `messages`, `stream` are refused). `providersFromEnv(..., {extraBodies})`; `LME_<NAME>_EXTRA_BODY` env per provider, `--extra-body` wins.
  - Empty or whitespace-only `content` (with or without `reasoning_content`) → `ProviderError('empty_content')`, outcome `error:empty_content`, retried like a malformed reply, then the chain moves on. Reasoning tokens (`completion_tokens_details.reasoning_tokens`) kept as `tokens.reasoning` on ok and error rows.
- `calllog.mjs`: `summarizeCalls` sums `reasoning`.
- `run.mjs`: `--extra-body` (repeatable; `name=json` or bare json for all providers); stored in `run.json` and `record.json` as `config.extra_body`; the cache namespace becomes `qwen:<model>#<8 hex of canonical sha256>` only when an extra body is set (no-extra namespaces and existing caches are unchanged); `--resume` refuses a changed or missing value and prints the stored one; `--extra-body` with `--stub` is an error.
- `README.md` updated. Tests: 4 new in `runner.test.mjs`.

## Verification
| Command | Result | How known |
|---|---|---|
| `node --test eval/public/longmemeval/*.test.mjs` | 33 pass, 0 fail | measured |
| `npm test` | 746 pass, 2 skipped, 0 fail | measured |
| `npm run typecheck` | clean | measured |
| `node eval/harnesses/pi/e2e/e2e.mjs` | not run (needs `npm ci`, network) | not verified |

New tests, all offline against local servers on 127.0.0.1 (default transport, no `fetchImpl`):
- A reply delayed 400 ms completes with `timeoutMs` 5000, gives `error:timeout` with 100, and a destroyed socket or refused port gives `error:network`. The chain records `error:timeout` in `calls.jsonl`.
- Extra-body parsing, scoping, env, flag-over-env, refusals (invalid JSON, non-object, `model`, unknown provider), canonical tag; the request body the server receives carries `chat_template_kwargs`, the overridden `temperature`, the real `model` and `messages`, and `response_format`.
- `empty_content` with `reasoning_content`, whitespace-only, tokens kept with reasoning 7 on error rows, one retry then `JudgeFailed` for the judge and `All providers failed` for an answer call; reasoning summed in the summary.
- CLI (real code path, fixture data, fake server): `config.extra_body` in `run.json` and `record.json`, a distinct cache namespace with and without an extra body, resume refused for a missing and for a changed value, accepted for the same value.

## Limits (say what is inferred)
- **Cause of the 300 s deaths is inferred, not reproduced**: Node's global fetch (undici) has a 300 s default headers/body timeout. I did not wait 300 s. What is measured is that the new transport honours `--timeout-ms` at small values and has no other timer.
- Nothing was run against Colab, vLLM or llama.cpp. Whether they honour `chat_template_kwargs` was not checked; the request bytes were checked on a local server.
- The new transport ignores `HTTP(S)_PROXY` (fetch did too).
- Behaviour change, as approved: an empty reply used to pass as an empty answer or empty judge reply; it is now a failed call. A judge returning empty stops the run (resumable); an answer call that is empty on every provider ends the run through the normal fatal-error rule.
- Resume is strict: a resumed run must be given the same `--extra-body`/env again.
- Out of scope, untouched: Colab setup, compile behaviour and prompts, the benchmark run.

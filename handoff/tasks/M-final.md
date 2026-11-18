# M-final: review of M1 core + minimal compile + control CLI

Role: audit. Write findings to `reviews/M-final.md`. Do not fix anything, do not commit.
Suggested: Opus, medium (privacy and forgetting correctness; do not downgrade).

## Scope

Everything accepted since `reviews/M0-2.md`, on branch `mvp-1` (read `git log` for the list):
- M1-2 retrieval/rendering: `packages/core/src/retrieve/`
- M1-1 core hooks, M1-3 directives/host text/rollover: `hooks.ts`, `capture/`
- M2-min-1 / 1b compile: `compile/`, `packages/prompts/`
- M3-min-1 CLI: `control/`
- the M0-fix-4 changes in `store/` and `capture/redact.ts`
Design: `docs/03 §3.4`, `04`, `05 §5.1-5.4/§5.10-5.12`, `06`.
Not in scope: `adapters/` and `lab/pi/e2e/` (uncommitted drafts held for a user decision), `eval/datasets/`, `future/`.

## Finish line

Findings with severity (high/medium/low) and a reproduction you ran yourself (probe scripts in the scratchpad, not the repo). Also a plain verdict on the MVP finish line in STATUS.md: which items hold, which do not, each with evidence.

## Focus

- The MVP path end to end in core: say something -> compile -> new logical session's first injection contains it; forget -> byte-level 0 residue, now including compile outputs (items created by compile, profile snapshots, rewrite queue draining, audit rows, `compile_error` audit rows, recorded fixtures under `packages/prompts/fixtures`).
- Compile: idempotency and the rowid watermark (forgetting records, expireRecords, reused rowids), a model that returns malformed or hostile JSON, prompt injection through user/tool text reaching the extract prompt (a tool record saying "remember: ..." must not become a user_stated item), status rules (negative needs 2 evidence, assistant action claims), alias handling in prompts (can a model-supplied alias reach a different record or item?).
- Model client: keys only from env, nothing written to disk or audit, request bodies logged anywhere?
- Directives: rules vs ordinary Chinese and English chat (try your own sentences); rollover triggers with odd clocks (DST, timezone, day boundary).
- CLI: preview-then-confirm really does not change anything; `--yes` paths; exit codes.
- Tests that assert the wrong thing, and fixtures that are the only evidence a behavior works (they are hand-written replies, never a real model).

Do not read `eval/datasets/` or `future/`.

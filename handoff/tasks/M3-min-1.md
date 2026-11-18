# M3-min-1: minimal control plane (inspect, forget) as a CLI

Role: dev (a Sonnet subagent is fine). Report to `handoff/reports/M3-min-1.md`.
Suggested: Sonnet, high. Plan first; the orchestrator may approve the plan.
Depends on: nothing new; develop and test against seeded items (do not wait for M2-min-1). Runs as a subagent in its own worktree; do not edit existing store files (M0-fix-4 is changing some of them), only call them. If you need a store change, describe it in the report. Code in `packages/core/src/control/` plus a small CLI in `packages/cli/` (or a script under `packages/core/bin/`; pick one and say which).

## Goal

The user can look at what is remembered and remove it, from a terminal.

## Read first

`docs/06_privacy_security.md` §6.5 (control plane); `docs/05_lifecycle.md` §5.10; existing `store/forget.ts`, `store/export.ts`, `store/injections.ts`.

## Scope

1. `inspect`: list items (filter by partition, kind, status, text), show one item with its evidence records and audit history, list recent injections (reuse what M1-1 built if present), show the current profile snapshot, show the rewrite queue and `forget_locked` entries.
2. `forget`: by item id, by record id, by time range; prints what will be deleted and asks for confirmation (`--yes` to skip); prints the `ForgetResult` including `residueMayRemain`, and retries `truncateWal()` once if set.
3. `export`: wrap the existing `exportAll`.
4. Plain text output, English labels, user content untouched. Exit codes: 0 ok, 1 error, 2 nothing matched.

4. `inspect` flags an item whose evidence is all expired as "evidence expired" (04 §4.6) and warns before `forget` of a parent with such children.

## Out of scope

`edit`, feedback entry, web UI, import. Do not read `eval/datasets/` or `future/`.

## Finish line

- Tests drive the CLI against a temporary store: inspect shows seeded items and evidence; forget by item and by range removes them; a byte search of DB/WAL after forgetting finds no marker.
- Confirmation is required without `--yes`.
- `npm test` and `npm run typecheck` pass; paste real output.

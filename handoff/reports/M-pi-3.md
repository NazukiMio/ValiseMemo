# M-pi-3 Dev report

Base `394332a`. Implementation and verification ran in the isolated `codex/pi-compile-recording` worktree. No provider calls or staging.

## Changes

- `adapters/pi/recording.ts` checks the explicit synthetic flag and DB path before the extension registers hooks. It checks the canonical system temporary parent and the ownership, mode, and type of the smoke root and any existing output directories. The DB and its SQLite sidecars must be absent or single-link regular files owned by the current user.
- `adapters/pi/index.ts` sends session-start, turn, idle, and shutdown compilation through the selected client. It retains the underlying Pi client for shutdown abort. `lab/pi/run.sh` leaves the supplied DB and parent untouched in recording mode.
- `packages/core/src/compile/model.ts` reuses the existing recording format and request hash. Recording atomically replaces the current file for a hash at mode `0600`. `packages/core/src/compile/compile.ts` reports write failures as `recording_write` using the existing compile failure path.
- `lab/pi/e2e/e2e.mjs` exercises the feature against the existing local Pi stub. `packages/core/tsconfig.json` includes the new path validator. `eval/smoke/run.md` describes the opt-in and temporary-file retention.

## Verification

| Command | Measured result |
|---|---|
| `npm test` | 673 passed, 0 failed. |
| `npm run typecheck` | Passed. |
| `node lab/pi/e2e/e2e.mjs` | Passed with loopback socket permission. The ordinary sandbox attempt returned `EPERM` on `127.0.0.1`. |
| `bash -n lab/pi/run.sh`, `git diff --check` | Passed. The documented `mktemp` command also created a disposable directory successfully. |

- Measured default path: six chat calls, seven compile calls, seven `compile_call` rows, zero `compile_error` rows, and no recordings. Existing rollover, frozen profile, no-tool, and open-stdin assertions passed.
- Measured rejection: eleven invalid settings reported a loading error before any ValiseMemo compile request or new DB creation. Cases covered the missing or wrong flag, missing explicit DB, a normal or misnamed DB, a nested or public root, and symlinked root, DB, output, and task paths. Pi can still answer an ordinary chat when its extension fails to load.
- Measured recording: two Pi processes shared one smoke root. Five compile calls produced five `0600` files under `0700` directories, each read successfully by `ReplayClient` with the exact request. The five audit rows retained the stub's input and output token counts. A preexisting reply-file symlink was replaced and its target remained untouched. No extra files were written alongside the expected replies.
- Measured failure cases: parsed JSON rejected by the schema was recorded and audited as `schema`. Unparseable text left no reply file and was audited as `bad_json`. An obstructed write produced `recording_write` and `RecordingWriteError` with no partial reply. A stalled call produced `aborted_by_shutdown` and left no reply file.
- Inferred from the adapter wiring: session-start catch-up and idle compilation use the same recorder as the exercised rollover and shutdown paths. The print-mode stub run did not exercise the idle timer with recording enabled.

## Open items

The real-provider synthetic run remains with the Orchestrator. Local path checks confirm the recording location and permissions. The synthetic flag is the operator's assertion about the data. The smoke root and its contents remain outside ValiseMemo forgetting until the operator removes them. No design conflict found.

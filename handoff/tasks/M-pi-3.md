# M-pi-3 — Record synthetic Pi compile replies

Role: Dev. Suggested model: GPT-6.2 Sol / medium. Base: 394332a on codex/pi-compile-recording. Use the isolated worktree supplied by the Orchestrator. Return a plan and wait for approval before editing.

## Finish line

Pi records the parsed, pre-validation reply of each successful compile model call into a replay-compatible, owner-only JSON file for the explicitly opted-in synthetic smoke. Ordinary Pi use keeps its current behavior. No chat replies, requests, raw invalid JSON, or authorization data enter the recording.

- Reuse core RecordingClient and the existing `<task>/<request-hash>.json` format. All Pi compile paths share the chosen client. Retain the underlying PiModelClient for shutdown abort. Do not duplicate calls or lose their usage metadata.
- A configured VALISE_RECORD_DIR requires VALISE_RECORD_SYNTHETIC=1 and an explicit VALISE_DB. Allow recording only under a private, dedicated `valise-smoke-*` directory directly below the system temporary directory. Use `memory.db` and `compile-recordings` as siblings within that root. Validate the canonical root and reject symlink DB or output paths. The smoke runner creates a fresh root once and reuses it for the synthetic Pi sessions; normal default and user stores must not be eligible. The flag is an explicit user assertion about the dataset. Directory checks restrict the location and cannot identify the content.
- Reject invalid recording configuration before opening storage or calling the compile model. With no record directory, retain the normal compile client. Use the existing failure handling for recording I/O errors and expose enough information to verify that the recorder did not silently succeed.
- Verify on the existing Pi stub path that default use writes nothing, missing/wrong flag and ineligible DB paths refuse recording, valid recording is replay-compatible with private modes, and existing shutdown behavior and audit counts hold. Include targeted tests only for the new regressions. Update the smoke run instructions with an opt-in for this one synthetic protocol and clarify output retention in the temporary directory.

Run npm test, npm run typecheck, and node lab/pi/e2e/e2e.mjs. Write handoff/reports/M-pi-3.md with paths, commands, measured outcomes, and open issues. Watch for Pi extension load errors being nonfatal to the host when designing the rejection assertion. Leave real-provider testing and staging to the Orchestrator. Keep product design docs, other task sheets, and the original worktree untouched. Never access eval/datasets or future.

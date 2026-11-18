# M-pi-2: make the real-model compile diagnosable and patient

Role: dev. Report to `handoff/reports/M-pi-2.md`. Do not commit. Suggested: Opus, medium. Plan first (short), wait for approval.
Depends on: M-pi-1 accepted. Trigger: first real Grok run (`handoff/reports/T-smoke-1.md`, Part 2 interim): 5 `compile_error` rows with `HostModelError` status 0 (2 at shutdown, 3 at session start/turns 5-6), one `RetryCapReached`, session 2 took 4 min; cause unknown because the audit row keeps only the class name.

## Scope

1. **Reason codes.** Every `HostModelError` carries a short reason from a fixed vocabulary (for example `no_context`, `no_model`, `timeout`, `aborted_by_shutdown`, `stop_reason_error`, `stop_reason_aborted`, `thrown`, `cheap_model_missing`) plus a numeric provider status when Pi exposes one. The audit row stores reason and status. Never store free text from the provider, the request, or the reply (it can hold user content). Test that a provider error message containing an invented secret never reaches the DB.
2. **Call log.** One audit row per compile model call: task, tier, duration in ms, outcome (`ok` / reason code / `bad_json`). The Test session needs to count real calls exactly. Make `inspect` show them (a small `inspect compile-calls` or an addition to an existing view).
3. **Patience.** Defaults: `VALISE_COMPILE_TIMEOUT_MS` 180000 per call, `VALISE_SHUTDOWN_COMPILE_MS` 240000. The first real run suggests 60 s is too short for a reasoning model (unverified; say what you can measure). Keep both overridable.
4. **Retry cap.** Explain from the code why a `RetryCapReached` appeared when the failures were transport-class errors (they should pause, not burn a retry cap). Fix it if it is a bug; if it is by design, say so in the report with the numbers.
5. Tests for 1-4. `npm test` and `npm run typecheck` pass; e2e still passes. No real-model call from you.

## Done when

The report states, per change, how it was verified; and gives the exact launch for a re-run (same as M-pi-1 plus the new defaults).

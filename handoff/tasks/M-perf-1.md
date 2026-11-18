# M-perf-1: shorter compile times (reasoning level, earlier background compile)

Role: dev. Report to `handoff/reports/M-perf-1.md`. Do not commit. Suggested: Opus, medium. Plan first, wait for approval. Do after M-fix-15 is accepted.
Source: `handoff/reports/T-smoke-1.md`, runs 3-5 (measured, real Grok 4.7 through Pi). Per-call ms: extract 36-110 s, up to a 180 s timeout; merges 2-30 s (7-15 per session); profile 3-15 s. Session 3's shutdown compile timed out in runs 4 and 5 and its records stayed uncompiled until the next start; run 4: a 5-message session took 281-401 s wall at quit. Compile output is mostly reasoning (run 2: 14 472 output tokens for 12 calls; run 5 about 28 000). User approved this task 2026-11-18; the user also plans a run with a weak local model, which will be slower still.

## Scope

1. **Reasoning level for compile calls.** The Pi bridge (`adapters/pi/model.ts`) requests a low or no reasoning level for `extract` and `merge` (tier cheap), keeping the model's default for `profile` (tier main). Find the supported way in Pi 1.5.2 (`ctx.modelRegistry.complete` options vs `streamSimple` with `reasoning`, see `docs/extensions.md`; verify with the stub in e2e that the option reaches the provider call). Config: `VALISE_COMPILE_REASONING` = `off | minimal | low | medium | default` (default `low` for cheap tier, `default` for main; value names are Pi's if they differ, say so). A model that does not support reasoning control must still work (option ignored, no error).
2. **Earlier background compile.** Today the background compile starts after `compile_every_turns` = 20 uncompiled user messages, so short sessions only compile at quit. Propose and implement the smallest change that leaves little to do at quit: for example lower the default (4?) and/or compile after N seconds of idle in the TUI (a timer in the adapter; never during an in-flight model call of the host's turn, never two compiles at once, cancelled on shutdown). Give the numbers you used to choose.
3. **Shutdown budget.** If the shutdown compile hits its cap, nothing breaks (already true); report what the next `startSession` does today with the leftover (blocks or not, for how long) and list options. Do not change start-up blocking in this task unless it is a one-line fix; flag it.
4. **Merge calls.** Report, from the code and the run-5 call log shape (extract 3, merge 7, profile 2 for 4+4+5 turns), why 7 merges happen and which are avoidable (e.g. candidates with no similar item skip merge?). Options only, no batching built now.

## Tests

Bridge passes the reasoning option for cheap and not for main (fake registry); unsupported-model path; env parsing and invalid value; the timer: idle compile starts once, not while the host is mid-turn, not twice concurrently, cancelled at shutdown, with a fake clock; existing compile tests unchanged. e2e: the stub sees the option. `npm test`, `npm run typecheck`, e2e pass. No real-model call (the Test session re-runs the smoke and compares compile ms and quality; quality may drop with low reasoning, which is exactly what they will measure).

## Report

Changes, verification, chosen defaults with the reasoning, answers to 3 and 4, launch notes (new env vars) for the Test session.

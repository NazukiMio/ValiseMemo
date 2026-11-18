# T-smoke-1 report (Part 1 only: protocol written, no model called)

## Files written (measured)
- `eval/smoke/script.md`: invented persona, 8 turns in 2 sessions, 3 probes in a fresh session, forget step by CLI.
- `eval/smoke/expected.md`: per fact (F1 preference, F2 fact, F3 correction, F4 rotation rule, F5 forget target) what is correct / wrong, and the byte-check string `Zorblat`.
- `eval/smoke/run.md`: throwaway env (`VALISE_DB`, `VALISE_PI_SESSIONS` under `/tmp/valise-smoke-*`), TUI run per session, fallback `-p`/`-c`, inspect/forget/byte-check commands, budget and stop rules.

## Checked without a model call (measured)
- `lab/pi/node_modules/.bin/pi auth check --provider xai` prints `ready`.
- `pi --list-models grok` lists `xai/grok-4.7`.
- `node v26.10.0`; the control CLI commands in run.md match `packages/core/src/control/cli.ts` USAGE.
- 2026-11-18 is ISO week 47 (odd), 2026-11-25 week 48 (even): P2 expects Pavel.

## Not made to work / unknown (not run, by design)
- Pi was not started. Not verified: whether the adapter compiles at shutdown (M-pi-1 scope item 4), whether `/memory last` works, whether `-p -c` keeps one logical session.
- Compile call count is not known in advance; plan is 11 chat calls + up to 4 compile calls under the 15 cap. If a compile run makes several calls, the cap may bind before the forget step; the forget step itself needs no model.
- Forget is by `forget record <record_id>` (CLI), not by a chat request; Pi's own session file keeps a copy of the text outside ValiseMemo's DB (expected to show in the grep; to be reported as a finding).

## Design conflicts
None found.

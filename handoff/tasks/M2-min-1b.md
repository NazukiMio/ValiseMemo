# M2-min-1b: never lose a staged directive in compile

Role: dev. Report to `handoff/reports/M2-min-1b.md`. Commits by the orchestrator.
Suggested: Opus, medium; small task. Plan may be a two-line message.

## Problem (your own note in the M2-min-1 report)

Directives become items only through the extract model call. If the model drops one, the staging row is still marked `compiled` and the user's explicit instruction is gone. Explicit directives are the highest-value input in the system and must not depend on a model's recall.

## Finish line

- After extract, every staging directive of the compiled range is covered by a candidate whose evidence includes its record. If none covers it, compile creates a deterministic fallback candidate from the stored (redacted) directive text: kind `directive` (or `boundary` for prohibitions, using the same rule that classified it), partition `user`, source `user_stated`, then merge normally (it can still merge into an existing item).
- A staging row is marked `compiled` only after its directive is covered. A compile that fails leaves it uncompiled (already true; keep it tested).
- Tests with a replay client that returns an empty candidate list for a fixture containing two staged directives: both end up as items; compiling twice adds nothing.
- `npm test` and `npm run typecheck` output in the report.

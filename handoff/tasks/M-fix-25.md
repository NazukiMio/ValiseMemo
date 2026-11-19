# M-fix-25 — Close two boundaries in the history sweep

Role: Dev. Suggested model: GPT-6.2 Sol / high. Stage-2 branch codex/pi-mvp-audit at 95ed39c. Read GPT.md and send a concrete plan before editing; wait for approval.

## Finish line

Forgetting a record that happens to contain generated rotation wording (for example today or week) preserves an unrelated stored injection and its feedback. A genuine copy in a rule's user-authored text or displayed phase label still triggers historical cleanup when its only source is forgotten. If a dropped snapshot is the source of a literal copy in feedback linked to that snapshot, the literal cannot remain there merely because the injection's dynamic block was clean.

The recheck reproduced an unrelated Chinese rotation injection ending in "=> today: 晚班 (week 1 of 2)". Forgetting a separate record containing "today" deleted that injection and its clean feedback while leaving the unrelated rule intact. The history scan already excludes block tags and item headings. It also needs to exclude the generated display syntax in the ordinary rule path.

Reuse the existing literal policy and the persisted render format for legacy injections. Distinguish the program-generated rotation prefix and position display from the rule's user-authored text and label, using the recognized item-line syntax. Keep the rendered text shown by Pi unchanged. Avoid filtering these words indiscriminately from all content. Add focused paired regressions with real preTurn rendering for generated wording and a genuine retained label or gist, including clean feedback and a removed artifact where relevant. No new schema or renderer feature.

The recheck also measured a clean retained dynamic block with a dropped snapshot whose unsupported literal was repeated in linked feedback. Before clearing the surviving injection's snapshot reference, use the same matcher on feedback attached to those dropped snapshots and delete only matching feedback rows. Preserve the clean injection and its nonmatching feedback. Add a file-backed assertion for the affected feedback and zero copies of its actual literal. Keep the existing behavior for feedback unrelated to the dropped snapshots and for retention expiry.

Verify targeted history tests, npm test, npm run typecheck, and git diff --check. Write handoff/reports/M-fix-25.md with the scope, measured behavior and legacy-format ambiguity if applicable. Work only on the store matching path, a focused test and the report. No staging, new model calls, original checkout, eval/datasets or future.

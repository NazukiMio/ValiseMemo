# M-fix-10: forget-time sweep for short verbatim copies

Role: dev. Report to `handoff/reports/M-fix-10.md`. Commits by the orchestrator.
Suggested: Opus, medium; privacy-critical, do not downgrade. Plan first (short).
Source: `reviews/M-final-4.md` (the hole and its 23-copy probe). Design updated: `docs/04_data_model.md` §4.6, new bullets "遗忘时再扫一遍" and "遗忘的结果里要如实列出牵连条目". Code follows the docs.

## Why

Compile-time context links are a heuristic; any threshold either misses short verbatim copies (2-char Chinese names, short names carried into a Chinese gist, acronyms, full-width forms, space-split copies) or links too much. A forget-time sweep avoids the trade-off: it runs rarely, compares exact text on both sides, and over-queueing is cheap (tombstone + rewrite from remaining evidence).

## Items

1. In the user-path forget (`forgetRecords`, `forgetRange`, `forgetItem` for the records it deletes), before deleting, extract units from the records' text: NFKC-normalised, whitespace and punctuation stripped for matching, case-folded; units = runs of ≥ 2 CJK characters (use overlapping 2-grams), ASCII words of ≥ 2 letters, tokens containing digits. Drop units made only of the function-word list you already have, plus units whose document frequency in the store (records + items) exceeds `forget_sweep_df_max` (config, default 0.30).
2. Search all remaining items (gist, detail, condition) for those units after the same normalisation; every item containing at least one unit and not already deleted goes to the existing queue + tombstone flow (reason `forget`; `forget_locked` for locked items). Keep the compile-time context links as they are.
3. `ForgetResult` and the CLI print the number of items queued by the sweep (ids and the matched unit shown only as the unit's length and kind, not the text) and a one-line reminder that paraphrased content is not tracked and `inspect items --text` can be used to check.
4. Tests: all 23 copies from the audit probe (reproduce them; list any that still escape and why) and its end-to-end case (gist "用户在学吉他，想弹给小雨听" keeps 小雨 after the former-partner record is forgotten → item tombstoned, 0 byte hits before any compile); full-width and space-split copies; a forget of a very generic record (`我今天心情很好`) must not tombstone more than a bounded share of unrelated items in a 30-item fixture (report the number); paraphrase without any shared unit remains a pinned, documented miss; locked items go to `forget_locked`.
5. Report measured numbers: escapes out of the 23, spurious tombstones per forget on the fixtures.

## Not in this task

Changing compile-time linking; anything in `adapters/`, `docs/`, `eval/datasets/`, `future/`, `AGENTS.md`.

# M-fix-8: lineage must cover what the model saw, and queued items must not keep forgotten text

Role: dev. Report to `handoff/reports/M-fix-8.md`. Commits by the orchestrator.
Suggested: Opus, medium; privacy-critical, do not downgrade. Plan first (short).
Source: `reviews/M-final-3.md` (H1 and its "other notes"). Design updated 2026-11-18: `docs/04_data_model.md` §4.6 (two new bullets) and §4.14. Code follows the docs.

## Finish line

A forgotten record leaves no bytes on disk (DB, WAL, SHM, every table) **immediately**, even when its words ended up in items that remain, and before any compile runs. Real `npm test` / `npm run typecheck` output; byte-level search results in the report; each part fixed / not fixed / design question, measured or inferred.

## Items

1. **Context lineage.** When compile writes or updates an item (create, supplement, time update, exception, rewrite), add as `relation = 'context'` evidence every record of the run's request that was not cited but whose words were copied into `gist` / `detail` / `condition`: ≥ 4 consecutive characters shared verbatim, or the existing `sharesContent` threshold. `context` evidence does not count toward `evidence_count` and is ignored by status rules (`confirmed` rules, negative-two-evidence, F4 origin checks). Check whether `item_evidence.relation` has a CHECK constraint and widen it with a migration if so. Test: the audit's H1 reproduction (cites r2, copies r1's `密室在钟楼背后`), forget r1 → the item is queued (not deleted, it has r2), no byte of r1 anywhere.
2. **Tombstone on queue.** When forgetting puts a kept item in `rewrite_queue` (reason `forget` or `forget_locked`), immediately replace `gist` with `[pending rewrite]` and clear `detail` / `condition` in the same transaction; keep evidence and metadata; bump `version`; scrub the item's earlier `update` audit before/after text (the audit-2 limit). Tombstoned items are excluded from recall, standing items and profile picks. The compile rewrite step restores gist/detail from the remaining evidence (it must not read the old text; verify it does not). `forget_locked` items: tombstone too, and `inspect queue` shows them to the user.
3. **Caps vs pending forgets** (M-final-3 item 5): draining the rewrite queue must happen before a capped return, or a cap must never leave tombstones un-rewritten for long; pick the simpler and test it.
4. Tests: H1 after commit; H1 during a run (forget while the profile call is awaited, after the candidate committed); tombstone leaves 0 byte hits on a queued multi-evidence item before any compile; recall/profile never show `[pending rewrite]`; after the next compile the item has a rewritten gist from the remaining evidence only; paraphrase without verbatim overlap is NOT tracked: add a test that pins this documented limitation so it is visible.

## Not in this task

Paraphrase tracking beyond the stated rule; N5, N6, N8, N9, N12, F12, F13. Do not touch `adapters/`, `docs/`, `eval/datasets/`, `future/`.

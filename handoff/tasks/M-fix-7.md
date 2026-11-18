# M-fix-7: stall and budget fixes from M-final-2 (N1, N2, N3, N4, N7, N10, N11)

Role: dev. Report to `handoff/reports/M-fix-7.md`. Commits by the orchestrator.
Suggested: Opus, medium. Plan first (short). Source: `reviews/M-final-2.md` (read N1-N4, N7, N10, N11).

## Finish line

Test per item (fails before, passes after), real `npm test` / `npm run typecheck` output, each item fixed / not fixed / design question with measured or inferred.

## Items

1. **N3** `forget_generation` bumps only when rows were actually deleted. A compile aborts only if what was deleted intersects what the run read (the run already knows its record ids and item ids); an unrelated forget must not abort it (keep the abort for the intersecting case; keep all F3 tests). Aborts count toward a retry cap so a busy forget cadence cannot starve compile forever: after 3 aborts on the same range, run it once more with forgets that intersect aborting as before but no more than 5 total, then write a `compile_error` and stop until the range changes. Tests: no-op `expireRecords` and an unrelated forget do not abort; five unrelated forgets during one run → compile finishes.
2. **N7** the retry cap is keyed on the range start (`from`), not on `(from, max rowid)`. After the cap, compile the range without its oldest record batch (or record): mark the skipped records as skipped (`flags` or audit row, ids only), advance the watermark past them, and move on. Test: a record whose extract reply is always a plain string, then 8 later user messages → later messages are compiled and items appear; the skipped record is auditable.
3. **N1** standing items go through the retrieval budget (a sub-budget, config `standing_budget_tokens`, default 400), are filtered by scope like normal recall, and capped in count (config, default 8; most recently confirmed first). Tests from the audit: 40 items → bounded tokens; an item scoped `project:secret` does not show in an unrelated session.
4. **N2** only user turns count toward the first-K standing injections; host-text turns do not use them up.
5. **N4** `turn()` compiles any closed-but-uncompiled logical sessions of the store before proceeding (so an adapter using the sync `sessionStart` still gets yesterday compiled), and the sync `sessionStart` doc comment says to prefer `startSession`. Test: day 2 sync `sessionStart` then `turn(..., {compiler})` → items exist.
6. **N10** a retry counts a candidate as applied if a live item of the same kind already cites its origin record (not only same gist). Test with the audit's changed-gist case.
7. **N11** `parseTime` for a date without a local midnight (America/Santiago 2026-09-06) returns the first valid instant of that local day; `2026-11-18T10:00` with no offset is interpreted in the configured timezone and the usage text says so.

## Not in this task

N5, N6, N8, N9, N12, F12, F13 (recorded for later; N6/N8/N9 depend on how a real model behaves, see the smoke run). Do not touch `adapters/`, `docs/`, `eval/datasets/`, `future/`.

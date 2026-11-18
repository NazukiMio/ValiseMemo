# M0-fix-3: forgetting

Role: dev. Report to `handoff/reports/M0-fix-3.md`. Do not commit.
Suggested: Opus, medium; deletion bugs are irreversible, so no downgrade. Plan first and wait for approval before editing.
Depends on: M0-fix-2 accepted. M1-1 depends on this task (the injection-log columns). Audit source: `reviews/M0.md`.

## Read first

Docs were updated 2026-11-18 for this task: `docs/04_data_model.md` §4.5, §4.6, §4.13, §4.14 and `docs/05_lifecycle.md` §5.10, §5.12. Code follows the docs. If something in the docs is unworkable, say so in the report instead of improvising.

## Finish line

After any forget operation, no plaintext of the forgotten content remains anywhere on disk (DB file, WAL, tables), and no unrelated long-term memory is deleted. Both directions are tested.

## Items

- **H1** split retention expiry from user forgetting. Retention deletes only records and detaches evidence; items stay (including `importance 4` and `locked`). User forgetting cascades per §4.6. A non-user actor can never delete a `locked` item. Test with the audit's scenario.
- **H2** `injections` gets `staging_ids` and `handoff_from` (schema + migration for the existing M0 DB shape; no data exists yet, so a schema bump is fine). `forget` deletes injection rows that reference deleted staging rows or cleared handoffs. Tests: both audit scenarios (directive reinjected in a later turn; handoff injected into the next session).
- **H3** discarding a candidate removes its `create` audit row or reduces it to metadata; also stop `create` audits from storing full `gist`/`detail`. Test: record → candidate → discard → forget leaves no marker text in `audit_log`.
- **M2** items with independent evidence (including exception children) go to `rewrite_queue`, not deleted. Fix the existing test that asserts the opposite.
- **M3** `locked` items go to the queue with `reason = forget_locked`; the compiler cannot touch them.
- **M4** check `wal_checkpoint` `busy`; report `residueMayRemain` in `ForgetResult`. Skip the checkpoint when running inside an outer transaction, and run it after the outermost commit. Tests: a concurrent reader, and `tx(() => forgetRecords(...))`.
- **M6** `forgetRange` also deletes `feedback` rows in the range, and audit before/after text from the same period.
- Zero-residue tests must cover every entry point (`forgetRecords`, `forgetRange`, `forgetItem`), `records.meta`, and a concurrent reader. Add the "must not over-delete" tests from the audit's table.

## Done when

- Real `npm test` and `npm run typecheck` output in the report; for the residue claim, include a byte-level search of the DB and WAL files for a marker string after forgetting (measured, not inferred).
- Report lists each audit item as fixed / not fixed / design question.

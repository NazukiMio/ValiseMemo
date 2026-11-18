# M0-fix-3 report: forgetting

Role: dev. Model: Opus 5.5, medium. Not committed. I did not touch `docs/` or read `eval/datasets/` or `future/`.
The plan was approved by the user on 2026-11-18, including the four choices under "Decisions taken".

## What changed

| File | Change |
|---|---|
| `src/store/schema.ts` | **H2:** migration v2 adds `injections.staging_ids TEXT NOT NULL DEFAULT '[]'` and `injections.handoff_from TEXT`. v1 is unchanged, so an existing M0 store upgrades on open. |
| `src/store/db.ts` | **M4:** `tx()` now runs after-commit hooks once the outermost transaction commits; they are dropped on rollback. New `afterCommit()`. New `truncateWal()`: runs `wal_checkpoint(TRUNCATE)` with `busy_timeout = 0` and reads the `busy` column. If a reader blocks it, it sets the `wal_truncate_pending` flag and returns false. `openStore` retries when that flag is set. |
| `src/store/forget.ts` | Rewritten. **H1:** new `expireRecords(beforeTs)` handles retention. It deletes records and their raw-text copies (staging, intake, handoff cards, injection logs that are triggered by or rendered from them). It never touches items; their evidence rows go with the records. The user-forgetting paths (`forgetRecords`, `forgetRange`, `forgetItem`) cascade as in 04 §4.6. **M2:** an exception child with evidence of its own is kept, has `parent_id` cleared and its version bumped, and goes to `rewrite_queue`. **M3:** locked items are queued with `reason = forget_locked`. A non-user actor never deletes a locked item; `forgetItem` on a locked item by a non-user throws `LockedItem`. **H2:** injection rows are dropped when their `staging_ids` reference a dropped staging row or their `handoff_from` is a session whose handoff was cleared. This is in addition to the existing trigger-record and tainted-item rules. **M6:** `forgetRange` deletes `feedback` rows in the range and sets `audit_log.before/after` to NULL for rows in the range; the row metadata stays. **M4:** every entry point truncates the WAL after commit and reports `residueMayRemain`. `ForgetResult` gains `itemsQueuedForUser`, `feedbackDropped` and `residueMayRemain`. |
| `src/store/items.ts` | **H3:** the `create` audit stores metadata only, without `gist`, `detail` or `condition`. `discardCandidate` deletes the candidate's earlier audit rows and leaves a single `discard` row `{status, kind}`. |
| `src/store/injections.ts` | `logInjection` accepts `staging_ids` and `handoff_from`. `recordFeedback` accepts an optional `ts`, used by the range tests. |
| `src/index.ts` | Exports `MIGRATIONS`. |
| `test/forget-fix3.test.ts` | New: 16 tests (H1, M3, H2a/b, migration, H3, M6, three M4 tests, two decision tests, and the zero-residue test on each of the three entry points). |
| `test/forget.test.ts` | The test that asserted over-deletion now asserts that the child survives (M2). |
| `test/logs-export.test.ts` | The manifest `schema_version` is compared against `MIGRATIONS.length` (it is now 2). |

Schema: yes, a v2 bump, as the sheet allowed. No data existed in that shape yet.

## How it was verified

1. **The new tests fail before the fix (measured).**
   - I wrote all tests first and ran them on the old code. Temporary stubs stood in for the three new exports and were removed afterwards.
   - **15 of 108 failed:** H1 ×2, M3, H2a, H2b, the migration test, H3, M2, M4 ×3, M6, and zero residue ×3.
   - The tests for decisions 1 and 2 passed on the old code. They pin behavior that already existed and that the user approved.
   - On the old code, the concurrent-reader test also hung for 5 seconds on `busy_timeout`. That wait is gone now.
2. **Final run from the repo root (measured):** `npm test` passed **108/108, exit 0**, in 380 ms. `npm run typecheck` (`tsc --noEmit`) exited 0. Durations are stripped below:

```
✔ H1: expireRecords deletes records only; core and locked items stay (audit scenario)
✔ H1/M3: a non-user forget never deletes a locked item; it goes to the user as forget_locked
✔ M3: a locked item with remaining evidence is queued as forget_locked and the compiler cannot edit it
✔ decision 1: user forget deletes a locked item whose evidence is all forgotten
✔ decision 2: an exception child with no evidence of its own goes with its parent
✔ H2a: a directive re-injected in a later turn is dropped; unrelated injections stay
✔ H2b: a handoff injected into the next session is dropped
✔ H2: migration v2 adds staging_ids / handoff_from to an existing v1 store
✔ H3: create audit keeps metadata only; discard + forget leaves no gist text in audit_log
✔ M6: forgetRange deletes feedback and scrubs audit text in the range; outside the range stays
✔ M4: a concurrent reader blocks truncation; residueMayRemain is reported and truncateWal clears it later
✔ M4: forget inside an outer tx() defers truncation until the outer commit
✔ M4: a rolled-back outer tx keeps everything
✔ zero residue on disk after forgetRecords (content, meta, staging, item, candidate audit, snapshot, injections, handoff)
✔ zero residue on disk after forgetRange (content, meta, staging, item, candidate audit, snapshot, injections, handoff, feedback)
✔ zero residue on disk after forgetItem (content, meta, staging, item, candidate audit, snapshot, injections, handoff)
✔ M2: exception child with independent evidence survives its parent; supersedes links are cleared
✔ forgetRange removes records in [from, to)
✔ forget leaves zero plaintext residue in the db and WAL files
… (all other tests unchanged and passing: redaction incl. FP/TP rates, integrity, state machine, logs/export)
ℹ tests 108
ℹ pass 108
ℹ fail 0
```

3. **Byte-level residue search (measured, outside the test runner).**
   - A probe script (scratchpad, not committed) seeds one marker string in every place the content can live:
     - record content and `meta`
     - a staging directive
     - an item's gist and detail
     - a discarded candidate (as audit text)
     - a profile snapshot
     - an injection that uses the staging row, recalls the item and uses the snapshot
     - the session's handoff card, plus an injection in the next session with `handoff_from`
     - for `forgetRange` only, a feedback row
   - It also writes 40 filler records.
   - It then calls one entry point and searches the raw bytes of `m.db`, `m.db-wal` and `m.db-shm` **while the connection is still open**.
   - Before the forget, the same files had 9 hits (10 for `forgetRange`, which adds the feedback row). After:

```
== forgetRecords   {"records":1,"itemsDeleted":1,"snapshotsDropped":1,"injectionsDropped":2,"feedbackDropped":0,"residueMayRemain":false}
  open connection: m.db size=176128 hits=0
  open connection: m.db-wal size=0 hits=0
  open connection: m.db-shm size=32768 hits=0
== forgetRange     {"records":1,"itemsDeleted":1,"snapshotsDropped":1,"injectionsDropped":2,"feedbackDropped":1,"residueMayRemain":false}
  open connection: m.db size=176128 hits=0
  open connection: m.db-wal size=0 hits=0
  open connection: m.db-shm size=32768 hits=0
== forgetItem      {"records":1,"itemsDeleted":1,"snapshotsDropped":1,"injectionsDropped":2,"feedbackDropped":0,"residueMayRemain":false}
  open connection: m.db size=176128 hits=0
  open connection: m.db-wal size=0 hits=0
  open connection: m.db-shm size=32768 hits=0
```

   A shell `grep -a -o` over the DB file after the process exited also returned 0 hits for each entry point. SQLite had removed the WAL and SHM by then.

4. **Concurrent reader (measured in a test).** A second connection holds a read transaction while `forgetRecords` runs. The call returns `residueMayRemain: true` and sets the pending flag. After the reader commits, `truncateWal()` returns true and clears the flag, and a byte search of DB, WAL and SHM finds 0 hits.

## Audit items

| Item | State |
|---|---|
| H1 retention vs forgetting | fixed (`expireRecords`; audit scenario tested) |
| H2 staging / handoff copies in injections | fixed (schema v2 + both scenarios tested) |
| H3 candidate text in audit | fixed (create audit is metadata only; discard purges) |
| M2 children with independent evidence | fixed (kept, detached, queued; old test flipped) |
| M3 locked items in the rewrite queue | fixed (`forget_locked`; compiler still blocked) |
| M4 WAL busy / outer transaction | fixed (`residueMayRemain`, deferred truncate, pending-flag retry) |
| M6 range forget leaves feedback / audit text | fixed (feedback deleted, audit before/after scrubbed) |
| Zero residue on every entry point + meta + concurrent reader | done (tests + byte search above) |
| "Must not over-delete" tests from the audit table | added: retention keeps core and locked items; child with independent evidence survives; unrelated injections and records survive in the residue tests |

## Decisions taken (approved by the user) and doc notes

1. **A locked item whose evidence is all forgotten by the user is deleted.** The user's own forget is the user's decision. It goes to `forget_locked` only when it still has other evidence or when the actor is not the user. 05 §5.12 says "遗忘波及编排层条目时……以 forget_locked 提交给用户处理". That can also be read as "always queue, never delete". If that reading is intended, `deleteOrQueue` in `forget.ts` needs a one-line change.
2. **An exception child with no evidence rows at all is deleted with its parent.** 04 §4.6 only talks about children "有独立证据的". Children with no evidence (for example, evidence-less inferences, or children whose evidence already expired through retention) have nothing to stand on once the parent is gone. A doc line would make this explicit.
3. **Retention also drops raw-text copies of the expired records:** staging rows, intake rows, handoff cards, and injection logs triggered by or rendered from those records. This is needed for the foreign keys (`staging`, `intake` and `injections` reference `records`). It is also the point of a privacy knob. Items and snapshots stay. 05 §5.10 only says "只删原始记录本身", so a doc line could list these copies.
4. **`forgetRange` sets audit `before/after` to NULL for rows in the range instead of deleting the rows.** Operations stay visible, but edits made in that period can no longer be undone. 04 §4.11 could mention this.

## Known limits (not fixed, outside this sheet)

- **Old `update` audit rows of items in the `forget` queue still carry the previous gist text.** As 04 §4.14 says, the M2 compiler rewrite has to scrub them. The `forget_locked` path has the same gap until the user acts.
- **`feedback.text` is the user's own sentence, and only `forgetRange` removes it.** `forgetRecords` and `forgetItem` leave feedback alone; only the link to a dropped injection is cleared. If feedback that mentions forgotten content should also go, that is a design question, since feedback has no lineage to records.
- **The deferred truncate inside an outer transaction only runs when the outer transaction uses `tx()`.** If a caller starts a raw `BEGIN`, the pending flag makes `openStore` or the next forget retry.
- **`residueMayRemain` is only a flag.** Nothing retries in the background; the retry happens on the next `openStore`, the next forget, or an explicit `truncateWal()` call.

## What is left

- Nothing open in this task's scope.
- M0-audit-2 (the re-audit) can start once this is accepted.

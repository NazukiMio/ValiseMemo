# M0-fix-2 report: redaction follow-ups and storage integrity

Role: dev. Model: Opus 5.5, medium. Not committed. `docs/` and `eval/datasets/` were not touched or read.
The user approved the plan on 2026-11-18, including two choices that are described under "Design questions".

## What changed

| File | Change |
|---|---|
| `src/capture/redact.ts` | **Part 0.** (1) Strict separators: a value that starts with a CJK character counts as no value (negative lookahead). (2) The bare `pwd` key name is removed; `redactDeep`'s key-name rule still covers `DB_PWD` / `pwd=` style keys. (3) "Mixed case" now means a lowercase letter plus an uppercase letter *after the first character*. (4) A digits-only value of ≥ 6 chars after a natural separator counts as a credential. |
| `src/store/items.ts` | **H5:** `updateItem` checks a runtime allowlist of 10 patchable columns before touching SQL, and unknown keys (including `status`, `source_type` and SQL fragments) throw. **M1:** `createItem` checks the evidence records themselves: `user_stated` needs a `source = user` record unless the actor is the user; `assistant_inferred` cannot start `confirmed`; if all evidence is `trust = low`, the item cannot be `confirmed`. `setStatus` → `confirmed` enforces the low-trust rule for non-user actors. **L1:** `supersede` writes `valid_to_ts` with a version bump and an `update` audit row. **L2:** any move to `superseded` fills `valid_to_ts` if it is empty, in the same versioned write, and the audit row carries the old and new value. **L5:** `discardCandidate` on a candidate with children throws `… has N exception child item(s); discard or re-parent them first`. `markUsed` on an unknown item throws. |
| `src/store/records.ts` | **M1:** `trustFor` rejects `tool:` / `subagent:` / `external:` with an empty name; `appendRecord` rejects `source = user` with a role other than `user`. **L8:** `appendRecord` rejects a `session_id` that is not in `sessions`. All checks run before the transaction, so a rejected write never moves the tick. |
| `src/store/db.ts` | **L3:** a new DB file is created `0600`; on every open, the DB, `-wal` and `-shm` files are `chmod 0600`, which also tightens files created before this fix. |
| `src/store/export.ts` | **L4:** `exportAll` runs the audit row and every table read in one transaction; `flags` is exported. **L3:** the export directory is `0700` and files are `0600`, with an explicit `chmod` because `mode` only applies when a file is created. |
| `test/integrity.test.ts` | New: 12 tests for H5, M1, L2, L3, L4, L5, L8 and `markUsed`. |
| `test/redact.test.ts` | Part 0 keep/redact pairs and the 6 new §6.2 regression rows. |
| `test/state-machine.test.ts` | Test renamed (no longer says "exactly"); the supersede test checks L1 (version +2, `update` audit row with `valid_to_ts`). Items that are created `user_stated` without evidence now use `actor = 'user'`. |
| `test/forget.test.ts` | One evidence-less `user_stated` item now uses `actor = 'user'`. |

No schema change. L8 needed only a code check: a foreign key from `records.session_id` would not add anything here, and it would change the order of deletes in `forget`.

## How it was verified

1. **Tests fail before the fix (measured).** I wrote all the new tests first and ran them on the unchanged code: **21 of 92 failed.** Those were the 10 Part 0 / §6.2 tests and 11 store tests: H5 allowlist, the 4 M1 tests, L2, L3, L4, L5, L8, `markUsed`, plus the supersede L1 assertions. One new test passed on the old code: "compiler cannot lock or unlock through updateItem". That code already existed and only lacked a test, as the audit said.
2. **Final run from the repo root (measured):** `npm test` gives **92/92 passing, exit 0**. `npm run typecheck` (`tsc --noEmit`) exits 0. Durations are removed:

```
✔ H5: updateItem rejects status/source_type and unknown keys
✔ H5: compiler cannot lock or unlock through updateItem
✔ M1: appendRecord requires role=user for source=user, and non-empty tool/subagent/external names
✔ M1: user_stated needs evidence from a source=user record
✔ M1: assistant_inferred cannot start confirmed
✔ M1: an item whose evidence is all trust=low cannot be confirmed
✔ L2: setting superseded fills valid_to_ts when missing
✔ L5: discarding a candidate with exception children gives a clear error
✔ L8: appendRecord rejects an unknown session_id
✔ markUsed on an unknown item throws
✔ L3: database, WAL and export files are owner-only
✔ L4: export includes flags
✔ §6.2 keep: the password is Incorrect
✔ §6.2 keep: 密码：在便签上
✔ §6.2 keep: pwd: /home/mio
✔ §6.2 redact: 我的密码是 123456
✔ §6.2 redact: 验证码是 482913
✔ strict separator + CJK value counts as no value
✔ bare pwd is not a key name; pwd= in structured meta still is
✔ mixed case means an uppercase letter after the first character
✔ digits-only values of 6+ chars after a natural separator are credentials
✔ false-positive rates on long numbers
ℹ FP ms timestamp (13 digits): 0.00% of 10000
ℹ FP snowflake id (19 digits): 0.00% of 10000
ℹ FP uniform 19 digits: 4.46% of 10000
ℹ FP uniform 16 digits: 4.73% of 10000
ℹ FP uniform 18 digits (cn-id path): 0.00% of 10000
✔ true-positive rates on generated valid numbers
ℹ TP visa 16 digits: 100.00%
ℹ TP cn-id: 100.00%
✔ transition table matches 04 §4.5, including archived revive and the superseded shortcut (see M0-fix-2 report)
✔ supersede: old gets valid_to_ts, new points back
… (all other existing tests unchanged and passing)
ℹ tests 92
ℹ pass 92
ℹ fail 0
```

The Part 0 changes did not move the false-positive or true-positive rates.

3. **WAL/SHM permissions (measured).** The L3 test only checks `-wal` / `-shm` if they exist, so I checked separately with a probe script outside the repo, under umask `022`. After one write, all three files existed and were `600`. A pre-existing `0644` DB file was `600` after `openStore`.
4. **Export consistency (L4): inferred, not measured.** All reads run in one SQLite transaction, which in WAL mode gives a single snapshot. `node:sqlite` is synchronous, so the test cannot interleave a concurrent writer in one process. The `flags` part is measured by the test.

## Audit items

| Item | State |
|---|---|
| H5 updateItem allowlist | fixed |
| M1 source constraints | fixed (see design question 1) |
| L1 supersede version + audit | fixed |
| L2 superseded sets valid_to_ts; test name | fixed (see design question 2) |
| L3 file permissions | fixed |
| L4 export in one transaction + flags | fixed (consistency inferred, see above) |
| L5 clear error on discard with children | fixed |
| L8 unknown session_id | fixed (code check, no schema change) |
| Missing test: compiler cannot lock/unlock | added (the behavior already existed) |
| Missing test: markUsed on unknown item | fixed (now throws) + test |
| Part 0 (1)–(4) redaction rules | fixed, with keep/redact pairs and §6.2 rows |

## Design questions (for the orchestrator)

1. **`user_stated` with no evidence when the actor is the user.** The sheet says a `user_stated` item needs evidence from a `source = user` record. I enforce that for `compiler` and `assistant`. When `actor = 'user'` (control-plane creation through M3 `edit`), no evidence is needed, because the user creating the item is the statement. The user approved this. If you want every `user_stated` item to point at a record, the M3 control plane would need to write a `source = user` record first. 04 §4.4 / 06 §6.3 could state which rule applies.
2. **Entering `superseded` from `confirmed` / `tentative`.** The 04 §4.5 diagram draws `superseded` only from `contested` ("判定为时间更新"). The code also allows `confirmed → superseded` and `tentative → superseded`. A time update ("I work at company B now") usually does not pass through a conflict first, and `supersede()` is used exactly for that. The user approved keeping this. The test name now says "superseded shortcut" instead of claiming an exact match. Suggestion: add `confirmed / tentative ──(time update)──▶ superseded` to the diagram.
3. **Low-trust confirmation by the user.** If all evidence is `trust = low`, `confirmed` is blocked for compiler and assistant only; the user can still confirm, consistent with "the user may set any status" (06 §6.5). If a low-trust item should become confirmed only through an explicit user statement record, this needs a doc line.
4. **`role` / `source` consistency beyond `source = user`.** Only the rule from the sheet is enforced. Combinations like `role = 'assistant', source = 'tool:x'` are still accepted. Nothing in 04 forbids them; noting it in case the M1 adapter wants a stricter table.

## What is left

- Nothing open in this task's scope.
- M0-fix-3 (forgetting) is next, after acceptance.

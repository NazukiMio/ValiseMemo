# M3-min-1 report: minimal control plane CLI (inspect, forget, export)

State: implemented, tests and typecheck pass. Not committed.

## Plan (as executed)

CLI in `packages/core/src/control/` (logic in `cli.ts`, entry in `valise.ts`), no new package. `forget` previews by running the real forget inside a transaction and rolling it back, so the preview cannot drift from the real cascade. Tests drive the CLI in-process against seeded temporary stores, plus one spawned-process test with real stdin and a byte search of the DB, WAL and SHM files.

## Where it lives and how to run it

Chosen location: `packages/core/src/control/` (the sheet allowed this or `packages/cli/`; no new workspace, and no edits to `tsconfig.json` or `package.json` were needed).

From the repo root (needs Node 24+; `--experimental-sqlite` is the same flag `npm test` uses):

```
node --experimental-sqlite --no-warnings packages/core/src/control/valise.ts --db <path> <command>
```

The store path is `--db <path>` or the `VALISE_DB` env var. A missing store is an error; the CLI never creates one.

| Command | Does |
|---|---|
| `inspect items [--partition P] [--kind K] [--status S] [--text T] [--limit N]` | list items; one line each: id, partition/kind, status, importance, flags (`locked`, `suppressed`, `evidence expired`), gist |
| `inspect item <id>` | one item: fields, rewrite-queue state, evidence records (full text), children, audit history |
| `inspect injections [--session S] [--limit N]` | recent injections, most recent first (headers only) |
| `inspect injection <id>` | one injection: recalled items with scores, staging ids, handoff, full rendered text |
| `inspect profile` | latest profile snapshot, plus a note when `profile_dirty` is set |
| `inspect queue` | rewrite queue; `forget_locked` entries first, marked "NEEDS YOU" |
| `forget item <id>` / `forget record <id>...` / `forget range [--from T] [--to T]` | preview, confirm, forget (`--yes` / `-y` skips the question) |
| `export [<dir>]` | `writeExport` into `<dir>` (JSONL per table + manifest, owner-only); with no dir, `exportAll` as JSON on stdout |

Times: epoch seconds, `YYYY-MM-DD` (UTC midnight), or an ISO date-time. `--from` is inclusive, `--to` exclusive; `--to` defaults to now, `--from` to 0.

Exit codes: 0 ok, 1 error (also "declined / no answer at the prompt"), 2 nothing matched (empty listing, unknown id, empty range).

Programmatic API (exported from `packages/core/src/index.ts` via one added line): `listItems`, `showItem`, `listInjections`, `getInjection`, `currentProfile`, `listQueue`, `previewForget`, `executeForget`, `runCli`, `parseTime`.

## Behaviour notes

- Forget output before the question: raw records deleted, each item deleted (id, kind, gist), items kept and queued for rewrite, locked items queued for the user (`forget_locked`), snapshots / injection logs / feedback dropped.
- Finish-line item 4: `inspect` marks an item with no evidence rows as `[evidence expired]`. Before forgetting, `forget` prints `WARNING: N item(s) with expired evidence (no records left) go with their parent and cannot be rebuilt` for such children. The item the user named is never listed as its own warning. Also warns when a locked item will be deleted (the user may delete locked items; the compiler may not).
- After a real forget the CLI prints the `ForgetResult` fields including `residueMayRemain`. The truncate is attempted by the store (as a commit hook) and then once more by the CLI; if still blocked it prints a warning, and any later command's `openStore` retries it.
- Non-interactive use: with stdin closed or a non-`y` answer the CLI aborts with exit 1 and deletes nothing. Scripts must pass `--yes`.

## Store changes needed (not made; described only)

1. **Feedback linked to a dropped injection survives item/record forget.** 04 §4.13 says the user path deletes feedback linked to a dropped injection log ("关联到它的反馈一并删除"), but `store/forget.ts` (`dropRawCopies`) only sets `feedback.injection_id = NULL`; only `forgetRange` deletes feedback rows. The marker in the feedback text stayed on disk after `forget item` in my first run (measured; this is reviews/M0-2 line 156). Workaround in `control/forget.ts` `run()`: in the same transaction, delete the feedback rows whose `injection_id` the forget just nulled, and add them to `feedbackDropped`. When the store does it itself (M0-fix-4), the workaround finds nothing and can be deleted. Suggested store fix: in `dropRawCopies` on the user path, `DELETE FROM feedback WHERE injection_id IN (...)` instead of `UPDATE ... SET injection_id = NULL` (retention keeps the UPDATE).
2. Optional: a dry-run entry point in the store would be cleaner than the rollback trick, but the trick relies only on `tx()` semantics and is tested (preview equals the real result on a twin store).

## Files changed

New:
- `packages/core/src/control/inspect.ts` (read-only views)
- `packages/core/src/control/forget.ts` (`previewForget`, `executeForget`, feedback workaround)
- `packages/core/src/control/cli.ts` (arg parsing, output, exit codes, confirmation)
- `packages/core/src/control/valise.ts` (entry point, 6 lines)
- `packages/core/src/control/index.ts`
- `packages/core/test/control.test.ts` (18 tests)
- `handoff/reports/M3-min-1.md` (this file)

Edited: `packages/core/src/index.ts`, one line added: `export * from './control/index.ts';`

Not touched: `store/`, `capture/`, `hooks.ts`, `retrieve/`, `docs/`, `eval/datasets/`, `future/`.

## Verification

Commands run from the repo root in this worktree.

`npm test` (measured):
```
ℹ tests 163
ℹ suites 0
ℹ pass 163
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 1783.465791
```
(145 existing + 18 new.)

`npm run typecheck` (measured):
```
> @valisememo/core@0.0.0 typecheck
> tsc --noEmit
```
(no errors).

Per claim:

| Claim | Status | Evidence |
|---|---|---|
| inspect shows seeded items, filters (partition, kind, status, text incl. Chinese `打扰` and case-insensitive ASCII, limit) | measured | `control.test.ts`, first test |
| inspect item shows evidence record text, children, audit; evidence-expired flag appears (item whose record was removed by `expireRecords`) | measured | tests 2 and 3 |
| inspect injections / injection / profile / queue; `forget_locked` listed before plain rewrites; profile snapshot of a tainted item is dropped and `profile_dirty` is reported | measured | test 4 |
| Confirmation required without `--yes`: a declined or absent answer leaves all table counts and the on-disk text unchanged; the preview is printed before the question | measured | `forget needs confirmation`, plus spawned test with closed stdin and `n` |
| forget by item, by record ids, by range (epoch and date forms) removes items, records, snapshots, injection logs, staging, feedback; kept data stays | measured | forget tests |
| Byte search of DB + WAL + SHM after forget finds none of 6 markers (ASCII and Chinese: record text, item gist, injection rendered, snapshot, staging directive, feedback) while all were present before | measured | `forget item`, `forget range`, `forget record` tests and the spawned-process test (real exe, `y` on stdin) |
| Same on a manual run: marker `DEMOMARKER-7731` count over `cat demo.db*` was 5 before and 0 after; `ls` shows only `demo.db` left (WAL truncated away); `inspect items` then exits 2 | measured | `scratchpad/demo.sh` run, output above in my session |
| A reader holding the WAL blocks the truncate: `residueMayRemain: true` plus warning is printed, and the next command's `openStore` clears the marker from disk | measured | `a reader holding the WAL open` test |
| Preview equals the real result (all `ForgetResult` counts and item lists) and changes nothing in any table | measured | `preview equals the real result` test (twin stores, full table dump compared) |
| Expired-child warning, locked-delete warning | measured | two warning tests |
| Nothing matched gives exit 2 and changes nothing; usage errors, missing store, bad flags give exit 1 and a missing store is not created | measured | tests |
| `export <dir>`: JSONL files and manifest at mode 0600, counts match; `export` with no dir prints parseable JSON | measured | export test |
| The byte-search assertion is sensitive (it would catch residue) | measured | it failed on the feedback marker before the workaround was added |

## What is left or not covered

- `VALISE_DB` is the only default for the store path; the product has no agreed default location yet (the Pi lab will decide). Not guessed.
- The `forget` preview does not list the injection logs or feedback rows individually, only counts.
- `inspect injections` shows all injections including those of other hosts' sessions; no date filter.
- Windows paths, concurrent writers during a forget (SQLite `busy_timeout` 5 s applies), and a store opened by the host at the same moment are not tested beyond the reader-blocks-truncate case. Inferred behaviour only.
- The `--yes` flag skips the whole preview question but the preview text is still printed (intentional, so logs show what was deleted).
- Design conflicts: none. The one doc/code mismatch (feedback deletion) is listed above under store changes.

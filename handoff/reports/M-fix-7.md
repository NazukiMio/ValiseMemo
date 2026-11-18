# M-fix-7 report: stall and budget fixes from M-final-2 (N1, N2, N3, N4, N7, N10, N11)

Role: dev. Model: Opus 5.5, medium. Not committed. I did not touch `adapters/`, `docs/`, `eval/datasets/` or `future/`. The orchestrator approved the plan on 2026-11-18. It also accepted the N10 deviation (same kind + same origin + similar gist instead of kind + origin alone) and the N7 split by error class.

## Summary

| Item | State | How I know |
|---|---|---|
| N3 every forget aborts every running compile | fixed | measured: 3 tests fail before; with the intersection check off, exactly the 2 unrelated-forget tests fail |
| N7 one refused record blocks compile forever | fixed (content errors); transport errors only pause | measured: the test fails before; a transport control passes before and after |
| N1 standing items ignore budget and scope | fixed | measured: 2 tests fail before |
| N2 host turns use up the standing slots | fixed | measured: the test fails before |
| N4 sync `sessionStart` never compiles | fixed (`turn()` catches up) | measured: the test fails before |
| N10 a reworded retry gist duplicates | fixed with similarity, not kind + origin alone | measured: the test fails before and with only exact matching; the same-line two-facts control passes |
| N11 Santiago midnight; offset-less date-time | fixed | measured: 2 tests fail before |

## What changed

| File | Change |
|---|---|
| `src/store/forget.ts` | **N3:** `forget_generation` is bumped only when the forget or expiry removed or queued something (records, deleted / queued items, snapshots, injections). A no-op `expireRecords` leaves it alone. |
| `src/compile/compile.ts` | N3, N7 and N10, described below. |
| `src/hooks.ts` | N1, N2 and N4, described below. |
| `src/retrieve/config.ts` | `standing_max` (8) and `standing_budget_tokens` (400). |
| `src/control/cli.ts` | **N11**, described below. |
| `test/fix7.test.ts` (new) | 17 tests. |

**`src/compile/compile.ts` in detail**
- **N3:** each run keeps a `RunCtx`:
  - the record ids it read (range rows, pending staging records, rewrite evidence);
  - the items it read or showed the model (merge candidates, profile picks, rewrite targets), with their gist, condition and whether they were queued for rewrite.
- When the generation has changed, a guarded write aborts only if one of those records is gone, or one of those items is gone, changed, or newly queued for rewrite. Otherwise it accepts the new generation. These are DB checks, so a CLI forget from another process counts too.
- After each write, the run refreshes its view of its items, so its own writes never look like a forget.
- **Caps** (`flags.compile_failures`, keyed on the range start `from`, and the interaction tick, which is monotonic and survives deletes):
  - **Forget aborts:** at `MAX_FORGET_ABORTS = 5` on the same `from`, one `compile_error` `AbortCapReached`, then no model calls until the tick moves (the user says something new).
  - **N7 content errors** (`SchemaError`, `ModelReplyError`): at `MAX_CONTENT_FAILURES = 3` on the same `from`, `skipOldestTurn` runs. It skips the first user record of the range and everything up to the next user record: it moves the watermark past them and writes a `compile_skip_records` audit row (`{record_ids, reason}`, ids only). The records stay in the raw log; they are only not compiled. Staged directives in a skipped turn still get their deterministic fallback later (that path needs no model).
  - **Transport errors** (everything else, e.g. `ModelHttpError`): never skip. At 3, one `RetryCapReached` row, then a pause until the tick moves. An outage must not drop memory.
- **N10:** `alreadyApplied` matches a live item of the same kind that cites the origin record and has the same gist: exactly equal, or `sameGist`, meaning at least `SAME_GIST_RATIO = 0.6` of the smaller gist's content keys are shared (the F4 `contentKeys`).

**`src/hooks.ts` in detail**
- **N2:** the first-K count joins injections to their trigger record and counts only `source = 'user'`.
- **N1:** standing items get the same filters as recall: status and validity, and scope `global` only, since `preTurn` passes no topic scopes. They are ordered newest first (`updated_ts`) and capped by `standing_max` and by `standing_budget_tokens`, estimated per rendered line. Their tokens are added to `recalled.tokens`.
- **N4:**
  - With a compiler, `turn()` first compiles if a closed session still has records past the watermark. It waits for any in-flight compile, and the caps apply.
  - The result is reported as `compiled`.
  - The `sessionStart` doc comment now says it never compiles and to prefer `startSession`.

**`src/control/cli.ts` in detail (N11)**
- `YYYY-MM-DD` and `YYYY-MM-DD[T ]HH:MM[:SS]` without an offset are wall time in `--tz` / `VALISE_TZ` / the system zone. Anything with `Z` or `±HH:MM` is that instant.
- `localToInstant` tries the offsets in force 12 h before, at, and 12 h after, and returns the earliest instant whose wall time is at or after the wanted one:
  - a time inside a spring-forward gap gives the first valid instant after it;
  - a fall-back time that happens twice gives the first one.
- Impossible dates and times are rejected. The usage text is updated.

## How it was verified

1. **Tests first (measured).** On the unchanged code, 12 of 15 tests in the first version of `fix7` failed, each for its intended reason (read from the messages):
   - N3: the generation moved 0 → 1; `ForgottenDuringCompile` on an unrelated forget; 6 extract calls instead of 5;
   - N7: no later items;
   - N1: 40 shown, and the `project:secret` item rendered;
   - N2: no directive after 5 cron turns;
   - N4: no items;
   - N10: 2 blue items;
   - N11: 03:00Z instead of 04:00Z, and the Tokyo times.
   - The 3 that passed are controls: an intersecting forget still aborts, a transport error never skips, two facts from one line both survive.
2. **Two test changes after the first run (stated so Audit can judge them).**
   - My first "unrelated forget" tests used records that had become items through the echo client. Those items were in the run's merge prompt, so aborting was correct, not a bug. The tests now compile those records with a client that creates no items, and the five-forgets test has 6 user lines, so 5 merge calls happen and `k === 5` is asserted.
   - I added "a forget that deletes an item the run showed the merge model aborts" as a further control.
   - The N11 offset-less test first used Europe/Madrid. It passed before the fix only because the machine is in Madrid; it now uses Asia/Tokyo.
3. **Fix-off checks (measured; each line restored afterwards).**
   - Intersection check forced to always abort → exactly the 2 unrelated-forget tests fail; all abort controls still pass.
   - `alreadyApplied` back to exact gist → exactly the audit's 蓝色 case fails; the 阿澄/马德里 control still passes.
4. **Final run from the repo root (measured).** `npm test` passes **397/397, exit 0**. `npm run typecheck` exits 0. The draft Pi E2E prints `E2E PASS`. All F3, F5, F10 and M2 tests still pass unchanged.

### Tests in `test/fix7.test.ts`

- **N3:**
  - a no-op `expireRecords` keeps the generation;
  - an unrelated forget during extract → the run finishes and creates its item;
  - 5 unrelated forgets during one run (one per merge call) → it finishes with 6 items;
  - forgetting an item the run showed the merge model → abort;
  - forgetting a record of the run's range → abort;
  - 7 runs, each with an intersecting forget → 5 extract calls and one `AbortCapReached`; a new user record resumes.
- **N7:**
  - the first turn's record makes the scripted model answer with a plain-string refusal, followed by 8 user messages with a compile after each → items for the later messages, no item for the refused record, one `compile_skip_records` row holding its id but not its text, at most 9 extract calls;
  - control: 6 runs with HTTP 503 → no skip, watermark 0.
- **N1:**
  - 40 importance-3 directives with `retrieval_budget_tokens: 200` → between 1 and 8 shown, and the rendered block within 200 + 400 + overhead;
  - a `project:secret` directive is not shown in an unrelated session.
- **N2:** 5 `[cron]` host turns first, then the user's `早上好` still gets the directive.
- **N4:** day 1 in `sessionStart` session A; day 2 sync `sessionStart` B, then `turn(…, {compiler})` → the 里斯本 item exists and `compiled` is set.
- **N10:**
  - the audit's case: abort after `用户：我喜欢蓝色`, then a retry whose model writes `该用户：我喜欢蓝色` → one blue item;
  - control: one line giving `用户叫阿澄` and `用户在马德里做UI设计` (both `fact`), aborted after the first → both exist after the retry.
- **N11:**
  - America/Santiago: `2026-09-06` → `04:00Z` (no local midnight), `2026-09-07` → `03:00Z`;
  - Asia/Tokyo: `2026-11-18T10:00` → `01:00Z`, `2026-11-18 10:00:30` → `01:00:30Z`;
  - `…T10:00Z` and `…T10:00+02:00` stay absolute.

## Notes for the orchestrator and Audit

- **The N3 intersection is coarse in one direction:** a forget that deletes any item the run showed the merge model aborts the run, even when the merge decision did not use that item. That is safe (the model saw the text) and it is capped at 5.
- **Pending staging records count as read.** Forgetting a staged directive's record during a run aborts it, because the fallback would write its text.
- **N7 skips by turn, not by single record.** A bad record that is not the oldest costs one turn per 3 content failures until it is reached. With temperature 0 the bad record keeps failing, so in the worst case each skipped turn costs 3 model calls. The audit rows show what was skipped.
- **A transport pause lifts on the next user message** (the tick moves), giving one attempt per new message during an outage. That is the old behaviour, now keyed on the tick instead of the max rowid, because the max rowid can fall after a forget.
- **`turn()` may now compile on an ordinary turn** (N4), before the injection, whenever a closed session has uncompiled records. With a real model this adds latency to that one turn. `startSession` remains the right call for adapters.
- **N1 standing scope is global-only** because `preTurn` has no topic-scope input yet. When scopes are passed to recall, standing should take the same list.

## What is left

- N5, N6, N8, N9, N12, F12 and F13 stay recorded for later, per the task sheet.
- The Pi adapter still waits for the user's hook decision.

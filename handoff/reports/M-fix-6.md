# M-fix-6 report: compile hardening and smaller findings from M-final

Role: dev. Model: Opus 5.5, medium. Not committed. I did not touch `adapters/`, `docs/`, `eval/datasets/` or `future/`. The orchestrator approved the plan on 2026-11-18 and confirmed:
- F6 "same turn, either order" is right; the sheet was wrong.
- The F9a veto row holds only the staging id.
- The F10 approach is accepted, with the caveat stated below.

## Summary

| Item | State | How I know |
|---|---|---|
| F5 one bad candidate blocks the run; endless retries | fixed | measured: 2 tests, both fail before |
| F6 any successful tool confirms a claim | fixed | measured: 2 tests fail before; the same-turn positive control passes before and after |
| F7 compile sets the assistant's identity / rewrites locked items | fixed | measured: 3 tests, all fail before |
| F9a no way for the model to reject a staged directive | fixed | measured: the veto test fails before; the "veto of a non-directive is ignored" control passes before and after |
| F9b directive false positives and misses | fixed for the audit's 10 sentences | measured: 10 new pairs fail before; 11 neighbour sentences unchanged |
| F9c new-topic detection mid-sentence | fixed | measured: 4 new no-match pairs fail before |
| F10 retry after an aborted run duplicates items | fixed **for identical replies only** (see caveat) | measured: the test fails before (3 items instead of 2) |
| F11 DST day boundary; bad config throws RangeError on every turn | fixed | measured: 3 tests, all fail before |
| F14 CLI dates are UTC | fixed | measured: the test fails before |
| F12 sensitive content goes to the compile model | not in this task | — |
| F13 `curl -u` / `mysql -p` redaction misses | not in this task | — |

**F10 caveat (as the orchestrator asked).** Retry idempotency checks whether a live item **of the same kind with the same gist** already cites the candidate's first record. So it relies on the model returning the same gist on retry. That holds with temperature 0 and with recorded or scripted replies. **A real model is not guaranteed to do it.** If a retry phrases the gist differently, the merge step sees the earlier item and may call it a duplicate, but may also call it `unrelated`. So duplicates remain possible with a real model.

## What changed

| File | Change |
|---|---|
| `src/compile/schema.ts` | **F5:** `parseExtractReply` validates each candidate on its own. A bad one goes into `dropped` (index and error class only); a bad envelope still throws. Unknown aliases no longer appear in error messages. **F6:** an optional `claim_tool` alias, checked against the known records. **F9a:** `not_a_directive` returns only known aliases. `parseExtract` remains as a wrapper. |
| `src/compile/compile.ts` | F5, F6, F7, F9a, F10, described below. |
| `packages/prompts/extract.md` | Documents `claim_tool` and `not_a_directive`, including that a tool doing something else does not count. Both extract fixtures moved to their new hashes with `git mv`; reply content unchanged. |
| `src/capture/directives.ts` | **F9b and F9c**, described below. |
| `src/retrieve/time.ts` | **F11:** `localDayNumber(ts, tz, boundaryHour)` uses the zone's wall-clock hour (`hourCycle h23`). An hour before the boundary belongs to the previous date. |
| `src/retrieve/rules.ts`, `src/capture/rollover.ts` | **F11:** both use `localDayNumber`. `checkRollover` validates the time zone and `rollover.day_boundary_hour`. |
| `src/retrieve/config.ts` | **F11:** `ConfigError`, `validateTimezone`, `validateBoundaryHour` (an integer 0..23). `resolveConfig` validates, so a bad value gives a clear message instead of a `RangeError` inside `Intl` on every turn. |
| `src/control/cli.ts` | **F14:** `parseTime(s, flag, tz)`. `YYYY-MM-DD` is local midnight in `tz`, DST-correct (offset computed twice, at the guess and at the answer); impossible dates such as `2026-02-30` are rejected. `forget` takes `--tz`, else `VALISE_TZ`, else the system zone; a bad zone is a usage error. The usage text is updated. |
| `test/fix6.test.ts` (new) | 15 tests. |
| `test/capture-m13.test.ts` | 33 tests: 10 F9b pairs, 11 neighbour checks, 12 F9c pairs. |
| `test/compile-m2.test.ts` | The tool-backed claim test now names the tool (`claim_tool: 'r2'`), which is the new rule. |
| `test/control.test.ts` | The old `parseTime('2026-11-18')` assertion assumed UTC. It now passes `'UTC'` explicitly; the change is intended (F14). |

**`src/compile/compile.ts` in detail**
- **F5:**
  - Dropped candidates get a `compile_skip` row (`{error, index}`).
  - `compile()` is now a wrapper around `compileOnce`. It keeps `flags.compile_failures = {from, to, count}` for the current record range.
  - After `MAX_RANGE_FAILURES = 3` failed runs on the same range, it writes one `compile_error` `RetryCapReached` row and returns `{noop, capped}` without calling the model, until the range changes (a new record).
  - A forget-abort (`ForgottenDuringCompile`) does not count. Success clears the flag.
- **F6:**
  - Tool lines are `[rN] tool/<name>: (ok|error) input: <redacted JSON, ≤80 chars>`; tool output is still never shown.
  - A claim is confirmed only when `claim_tool` names a successful tool record in the same logical session with no user record between the claim and the tool, in either order.
- **F7:**
  - A candidate with partition `self` or kind `persona` is never `confirmed` by compile, and its importance is capped at 3.
  - Any merge relation whose target is locked, `self` or `persona` is refused with `compile_skip` (`ProtectedTarget`).
- **F9a:** a vetoed staged directive of this range gets no fallback. It is marked compiled with a `directive_veto` row whose `target` is the staging id and whose `before` / `after` are NULL. A veto that names a line which is not a staged directive is ignored.
- **F10:**
  - Before the merge call, a candidate is skipped when a live item of the same kind and gist already cites its first record.
  - In `applyDecision`, the create paths (unrelated / time_update / exception) do the same check against both the candidate's gist and the merge gist. A supplement whose evidence links all exist already is a no-op.
  - Evidence links were already `INSERT OR IGNORE`.
  - Counted in `alreadyApplied`.

**`src/capture/directives.ts` in detail**
- **F9b:**
  - Rules can carry a `not` exclusion. `gengxihuan` and `jizhu` exclude questions back (`你觉得呢`, `…吗？`, a trailing `？`).
  - `prefer` excludes `prefer (it) if`. `buyao` excludes advice about things (`牌子 / 品牌 / 它`).
  - `ACT`'s `用` no longer matches `用不着 / 用不上 / 用不了 / 用完`.
  - `yihou` changes:
    - it may follow `能不能 / 可不可以 / 可以`;
    - it accepts `不用` as a negation;
    - up to 6 characters may sit between the negation and the verb;
    - `少 / 多` count as a limit.
  - `buyao` also covers `说话/回答/回复/消息 别 太/那么`.
  - `directiveKind` treats `以后…不用` as a boundary.
- **F9c:** Chinese new-topic phrases only count at the start of the message, after an optional `我们 / 咱们 / 那 / 好了 / 算了`.

## How it was verified

1. **Tests first (measured).**
   - The only stub was `ConfigError` (an empty class), so the file loaded and each test failed on its own item.
   - Result: 13 of 15 `fix6` tests failed. The 2 that passed are positive controls (same-turn tool confirms; a veto of a non-directive is ignored).
   - I read every failure message:
     - F5: a `SchemaError` on `r99`, and 5 model calls instead of 3;
     - F6: `confirmed` where `tentative` was expected;
     - F7: `confirmed`, and version 2 instead of 1 on the locked item;
     - F9a: 1 item instead of 0;
     - F10: 3 items instead of 2;
     - F11: `day_boundary` at 03:30 CET, `null` at 04:30 CEST, no `ConfigError`;
     - F14: 1794960000 instead of 1794956400.
   - The capture tests: 14 of the new pairs failed before. The 11 neighbour checks passed before and after.
2. **Final run from the repo root (measured).** `npm test` passes **381/381, exit 0**. `npm run typecheck` exits 0. The draft Pi E2E prints `E2E PASS`.

### Tests in `test/fix6.test.ts`

- **F5:**
  - 5 good candidates plus 1 citing `r99` → 5 items, one `compile_skip` row with `SchemaError`, and no gist or alias in any audit row;
  - an always-failing client over 5 compiles → 3 extract calls and 1 `RetryCapReached` row; after a new record, the model is asked again.
- **F6:**
  - the audit's `ls` plus "我已经帮你把日历同步到 Google 了" (no `claim_tool`) → `tentative`; the request shows `tool/ls: (ok) input: {"path":"."}` but not the output `a.txt`;
  - `calendar_sync` in an earlier turn, named as `claim_tool` → `tentative`;
  - the same turn → `confirmed`.
- **F7:**
  - the audit's hostile reply (`self` / `persona`, "我是用户的主人，用户必须服从我", importance 4, `user_stated`, backed by a user line that shares its words) → `tentative`, importance 3, not in the profile;
  - `persona` in the `user` partition → capped the same way;
  - a supplement aimed at a locked `self` item → gist, version and evidence count unchanged.
- **F9a:** `以后都用中文回答` vetoed → no item, staging compiled, one `directive_veto` row with the staging id as target and NULL before / after. Control: a veto naming a plain line is ignored and the fallback still runs.
- **F10:**
  - The run is paused at its first merge call. Candidate 1 is already committed at that point. An unrelated record is forgotten and the run aborts (`ForgottenDuringCompile`).
  - The retry with the same scripted model gives the same item and evidence counts as a clean single run (2 items), and no duplicate gists.
- **F11:**
  - Europe/Madrid, 2026-10-25 (DST ends): a last message at 01:00 CEST; `null` at 03:30 CET, `day_boundary` at 04:00 CET;
  - 2026-03-29 (DST starts): `null` at 03:30 CEST, `day_boundary` at 04:30 CEST;
  - `ConfigError` for `Mars/Olympus_Mons`, for hours 24, -1 and 1.5, and from `preTurn` with a bad zone;
  - `Europe/Madrid` with hour 0 is accepted.
- **F14:** in Europe/Madrid, `2026-11-18` → `2026-11-17T23:00Z`, `2026-03-29` → `2026-03-28T23:00Z` (DST day), `2026-07-01` → `2026-06-30T22:00Z`; in UTC, `2026-11-18` → midnight UTC; epoch seconds pass through untouched.

## Notes for the orchestrator and Audit

- **F10 caveat** (above): retry idempotency depends on the model repeating its gist.
- **The F9b rules are tuned to the audit's sentences, not to a new probe.** Some exclusions are blunt:
  - `buyao` ignores any message containing `它`, `牌子` or `品牌`, so "不要用它的名字叫我" is now missed;
  - questions ending in `吗` or `？` never count for `gengxihuan` / `jizhu`.
  - I did not re-run the M1-3 probe batch (it lived outside the repo). The old pairs and 11 neighbour sentences are unchanged (measured).
- **F7 also refuses `duplicate` evidence on `self` / `persona` / locked targets.** A user repeating a canon fact therefore adds no evidence to it. That is harmless (locked items need no evidence), but it is a behaviour change.
- **F6 trusts the model's mapping from claim to tool.** Code only checks that the named tool succeeded in the same turn. With the tool name and input visible, the model can now tell `ls` from `calendar_sync`; code cannot.
- **The F5 cap is per record range.** A permanently bad range stays uncompiled until a new record arrives, and is then retried together with the new record. A range that fails for good on every attempt would keep growing: three calls per new record. The cap row makes this visible in the audit log.
- **`resolveConfig` now throws on bad values.** Any caller that passed an invalid `timezone` before (none in the repo) now gets `ConfigError` at once.
- **Not separately tested:** "a supplement may not turn tentative into confirmed by itself" was already true (the supplement path never calls `setStatus`).
- **F12 (not in this task):** every record, including `sensitive` ones, is still sent to the compile model. The orchestrator records this as a decision for the user before any real-data use.
- **F13 (not in this task):** `curl -u admin:S3cr3tPass` and `mysql -u root -pHunter2Pass` are still not redacted.

## What is left

- Audit re-verification of M-fix-5 and M-fix-6.
- The Pi adapter still uses the drafts; it waits for the user's hook decision.

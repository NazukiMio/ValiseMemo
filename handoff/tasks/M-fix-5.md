# M-fix-5: MVP blockers from M-final (F1, F2, F3, F4, F8)

Role: dev. Report to `handoff/reports/M-fix-5.md`. Commits by the orchestrator.
Suggested: Opus, medium. Plan first (short); the orchestrator approves on the user's behalf if it meets the finish line.
Source: `reviews/M-final.md` (read F1-F4, F8 and section 4, "Tests that would not catch these").

## Finish line

Each item has a test that fails before the fix and passes after, built so it cannot pass for the wrong reason (see F2: the old test's first message shared keywords with what it asserted). Real `npm test` and `npm run typecheck` output in the report; every item marked fixed / not fixed / design question, measured or inferred.

## Items

1. **F1 new host session.** `sessionStart` must close any still-open logical session (`end_reason = host_new`) and compile it before reading the snapshot, so the new session's frozen profile already holds yesterday's items. `sessionStart` is sync today; make the compile-capable path async (`startSession(db, input, {compiler})` or equivalent; keep the sync one for callers without a compiler). Test: day 1 "I'm allergic to peanuts" in session A; day 2 call `sessionStart` with a new host session id, no shared logical id; the first injection of the new session contains it (profile or recall). Also: after three `sessionStart` calls, at most one session has `end_ts IS NULL`.
2. **F2 standing instructions after rollover or new session.** Until handoff cards exist, `directive` / `boundary` items (confirmed, importance ≥ 3) must be rendered in the first K injections (K from config, default 5) after a rollover or session start even with zero keyword overlap, unless the frozen profile already contains them. Test with a first message that shares no words with the directive (`早上好，今天喝点什么？` after "以后回答先给结论"), and fix `compile-m2.test.ts` so its first message has no keyword overlap.
3. **F3 forget during an in-flight compile.** In the write-back transaction re-check that every cited record and every item picked for the profile still exists; drop the candidate or snapshot if not. Recompute the watermark as `min(to, max(rowid))` at write time. Tests with a model client that pauses mid-call: (a) extract case: forgotten text appears in no table and no byte of DB/WAL; (b) profile case; (c) the reused-rowid case (new message after forgetting the newest record is compiled).
4. **F4 evidence order.** Do not reorder evidence to satisfy the store rule. Keep the model's cited order; the store rule then rejects `user_stated` whose origin is not a user record, and compile downgrades such a candidate to `tentative` / `assistant_inferred` instead of failing. Also never show `external:` and `subagent:` record content to the extract model (as already done for tool output): show the role only. Tests: the audit's three-record case (assistant "记住：…" and external "记住：…" next to an unrelated user line) produces no confirmed `user_stated` item.
5. **F8 recording.** `RecordingClient` and the replay dump refuse to run unless `VALISE_RECORD_SYNTHETIC=1` is set; written files are mode `0600`; document in `packages/prompts/README.md` that forgetting does not reach recorded files. Test: with recording on and the flag unset, compile throws a clear error and writes nothing.

## Not in this task

F5, F6, F7, F9-F14 (see M-fix-6). Do not touch `adapters/`, `docs/`, `eval/datasets/`, `future/`.

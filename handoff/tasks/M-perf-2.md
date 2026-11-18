# M-perf-2: stop useless merge calls (lookup noise from "用户")

Role: dev. Report to `handoff/reports/M-perf-2.md`. Do not commit. Suggested: Sonnet, high. Plan first (short), wait for approval.
Source: `handoff/reports/M-perf-1.md` part 4 (measured on invented pairs): every open candidate whose lookup finds any item gets a merge call; every gist starts with 用户, so FTS matches unrelated items; unrelated pairs score 0.29-0.40, related pairs >= 0.50; in the scripted start test 4 of 4 merges were unrelated. Real runs: 7-15 merge calls per 4-5 turn session.

## Scope

Option (ii) only, the lowest-risk one: treat the subject marker as a stop term in the merge lookup (`用户`, and the English equivalents your fixtures use such as "user"/"the user"; check how gists are phrased in the extract prompt and examples) so it cannot be the only shared term. Everything else about merge stays: true duplicates and updates must still reach the merge call. Do not add a relevance floor, do not skip on kind mismatch, do not batch (options i, iii, iv stay options).

## Tests

- Unrelated pair that only shares 用户 → no merge call; related pair (duplicate, supplement, correction/time update, exception) still → merge call, using the existing fixtures' pairs plus the invented pairs from M-perf-1.
- The existing compile tests pass unchanged; if a recorded-reply fixture's request hash changes because fewer merge calls happen, report how many and regenerate by the existing mechanism.
- Report the count of merge calls on the scripted run-5-shaped sequence before/after.
- `npm test`, `npm run typecheck`, e2e pass. No real-model call.

## Report

Changes, numbers, the list of stop terms used and why. Do not edit `docs/`.

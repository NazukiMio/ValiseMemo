# M-fix-13: forget-time sweep must not queue items that other records still support

Role: dev. Report to `handoff/reports/M-fix-13.md`. Do not commit. Suggested: Opus, medium. Plan first (short), wait for approval.
Source: `handoff/reports/T-smoke-1.md`, "Run 4 results", new finding 2 (measured, real Grok). User approved 2026-11-18. User's requirement: privacy and forgetting must not make the tool forget unrelated things ("today this, tomorrow that" is unacceptable).

## Problem

M-fix-10's sweep tombstones (`[pending rewrite]`, out of the profile until a rewrite) every item that shares a 2-char/word unit with a forgotten record. In the real run, forgetting the Zorblat gift records queued the Mira item (shared name "Mira"), so Mira vanished from the profile; forgetting the health records queued the coffee item (an assistant reply had mentioned 4-7-8) and the health item itself. Only cost, never a leak, but it makes forgetting one thing erase others.

## Principle (settled)

Residue means: content whose **only support was the forgotten records**. A unit from a forgotten record counts as a hit against an uncited item only if that unit appears in **no surviving record** (any role) after the forget. If "Mira" is still in surviving records (turn 2), an item containing "Mira" is not residue; "Zorblat" appears only in the forgotten records, so an item containing it is.

## Scope

1. In `store/sweep.ts` (and its caller in `store/forget.ts`): compute the unit set of the forgotten records as today, then drop every unit that occurs (same normalisation: NFKC, same tokeniser) in any record that is not being forgotten; only the remaining units drive the sweep. Compute it before the purge (the surviving set is "all records minus the forgotten ones"); keep the ordering guarantees of M-fix-10 (no byte of the forgotten text left, sweep decisions made before the purge).
2. Keep the existing DF filter and the function-word filter; this is an additional filter, not a replacement.
3. `ForgetResult` and the CLI keep reporting counts/lengths only; add the count of units dropped because a surviving record supports them (a number, no text).
4. Document the accepted trade-off in a code comment and the report: an uncited item that copies text which also exists in a surviving record is not queued (the surviving record is itself still stored and can be forgotten separately).

## Tests

- Real-run replay (invented text): records for Mira/Hobart (turn 2), the Zorblat gift (turn 7) and an assistant reply repeating Zorblat; forget the gift records: the Mira item stays confirmed and in the profile; an item containing Zorblat is queued.
- Health replay: forget the turn-5 records; the coffee item whose assistant reply mentioned the breathing exercise is NOT queued when a surviving record still holds those words; it is queued when it does not (control).
- The auditor's 23 copies and the 小雨/吉他 end-to-end case from M-fix-10 still pass unchanged (no surviving duplicate in those fixtures), and the 30-item fixture's spurious-tombstone rate goes down (report before/after numbers).
- Byte residue after forget stays 0. `npm test`, `npm run typecheck`, e2e pass. No real-model call.

## Report

Changes, verification (commands and counts), before/after tombstone numbers on the fixtures, the trade-off paragraph. Do not edit `docs/`; flag conflicts (04 §4.6 describes the sweep; say what line should change).

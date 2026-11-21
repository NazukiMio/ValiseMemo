# H-reliability-2 — Dated schedule

## Result

Measured. With the message timestamp on November 21 and Hermes timezone set to Europe/Madrid, “陶艺课固定在周四晚上七点” recorded Thursday at 19:00. “下周陶艺课改到周五” uniquely resolved November 26 as the original date and moved that occurrence to November 27 at 19:00. The December 3 occurrence stayed at Thursday 19:00. The date views and history agreed, and replaying the same user record left the file byte-for-byte identical.

Measured. “明天下午三点去复诊” independently recorded November 22 at 15:00 in the local file. It appeared only on that date. The same event written again left the file unchanged. A conflicting time on the same date, a tentative appointment and a schedule question produced no write.

## Changes

- `adapters/hermes/schedule.ts` exposes `runSchedule(path, access, request)` for dated and range reads, recorded history, independent one-time events, recurring entries and single-occurrence moves, time changes or cancellations. The adapter supplies authorization, the current redacted user record, timestamp, and its resolved Hermes timezone. Writes require exact user evidence for the supplied properties. An ambiguous week, question, quote, unsupported wording or absent target yields a compact status for clarification.
- `schedule-dates.ts` normalizes the civil date in the Hermes timezone, uses Monday-start weeks, and accepts ISO dates, common Chinese date and clock phrases, and English last/this/next weekday. A destination like “周五” inherits the original occurrence's week. A date-only move retains the effective time of its original occurrence.
- `schedule-file.ts` stores human-readable `Recurring`, `Date overrides` and `History` tables in `schedule.md` and appends a `Dated events` table on the first independent event. Older files retain the same format and remain readable. The worker chooses the directory of its configured Valise database. Recurring revisions retain preceding date periods. Service writes preserve surrounding prose and record the source ID, timestamp and before/after values. Tool retries reuse a receipt. Recurring replacements and second changes to a single date require a fresh file revision. Overlapping periods and conflicting dates report a line number and stop local reads and writes until repaired.
- `schedule-calendar.ts` defines the optional host lookup result and edit effect. A complete calendar lookup gets precedence on ordinary reads. A newly confirmed local time takes precedence over stale calendar data and returns a reminder. Exact calendar authorization and a complete result with one matching event are required for an edit effect. The effect carries the observed event ID, normalized local date/time and a request key. An already-matching event yields no edit.

## Verification

```sh
node --test adapters/hermes/schedule.test.ts
node_modules/.bin/tsc --noEmit --strict --noUncheckedIndexedAccess --target esnext \
  --module nodenext --allowImportingTsExtensions --skipLibCheck --types node \
  adapters/hermes/schedule.ts adapters/hermes/schedule.test.ts adapters/hermes/worker.ts
git diff --check
```

- Measured eleven passing tests. They covered the exact move and next-week return, the independent appointment and its deduplication, a Sunday/Monday timezone boundary, leap dates and Chinese times, evidence and role checks, ambiguous week ranges, recurring revisions and stale receipts, manual changes and invalid line numbers, an active lock plus automatic recovery of an exited child owner, and optional calendar precedence, permission and uniqueness.
- Measured source inspection of installed Hermes `4162ecf11f6`. Its built-in tool list and plugin manifests included no calendar tool. The existing remote connector tool search can expose a calendar if already attached. No calendar account was queried or modified during this task. The reconciler was verified with synthetic tool results. H-reliability-3 owns installed verification of the no-calendar worker path.

## Limits

The local table stores day and wall-clock start time. A recurring row covers one weekday or every day. Date overrides require a recurring original occurrence. An independent event requires a concrete date and start time and stays local. A conflicting time is reported for clarification. Informal times such as “八点” require an unambiguous period or a 24-hour time. The history records tool writes. Manual file edits remain visible on the next read.

The writer measures the source immediately before atomically replacing the file and serializes cooperating writers. An editor that saves without the schedule lock can still race the final filesystem check. No third-party calendar transport or provider-specific mapping was added. Automatic matching and mutation through a real attached connector remain unverified.

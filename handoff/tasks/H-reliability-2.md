# H-reliability-2 — Dated schedule

Approved entry is the current uncommitted Hermes experience checkpoint over `50625dc`. GPT-6.2 Sol, high. Own standalone schedule modules under `adapters/hermes/`, plus `handoff/reports/H-reliability-2.md`.

Implement a readable, editable `schedule.md` with recurring arrangements and date-addressed overrides. Ground tool writes in current user evidence and timestamp, normalize local dates, prevent duplicate writes and clobbering, and report invalid rows. Dates such as next Friday must affect the single occurrence and later revert to normal. Expose dates and history, with compact results for the assistant. Reuse an existing host calendar when available and user explicitly requests edits, with local behavior working independently. Coordinate the interface and glue with the adapter task. Verify Chinese scenarios, hand edit, conflict, and idempotence.

Record exact commands and observed limitations. Do not commit, access private case files, or change host profiles.

# M-fix-12: a new session never gets a stale profile after forget

Role: dev. Report to `handoff/reports/M-fix-12.md`. Do not commit. Suggested: Opus, medium. Plan first (short), wait for approval.
Source: `handoff/reports/T-smoke-1.md`, "Part 2, run 3", new finding 1 (measured). Small and independent of M-priv-1; do it first.

## Problem

`forget` dropped the two newest profile snapshots (both held the forgotten gift), so the profile fell back to the oldest snapshot: Wednesday climbing, no Thursday, marked `[dirty: rebuild pending]`. A new session started before the next compile would be given that stale profile again, and the user's correction would silently be undone for the model.

## Finish line

After a forget that drops snapshots, a new session's frozen profile reflects the **current** items (Thursday, not Wednesday; the forgotten item absent), **without any model call**, and the next compile rebuilds the proper model-written profile. Choose the simplest design that meets this; the likely one: when the latest usable snapshot is older than the newest change to any item that was in it (or is marked dirty) and no compile can run now, `startSession` renders a deterministic profile from the current eligible items (same filter as the profile rewrite: confirmed, `open` visibility once M-priv-1 lands, top level; same budget; plain lines, no model). It is a transient render, not stored as a snapshot, or if stored, clearly marked as deterministic. Say which and why.

## Tests

- The run-3 sequence as a replay: compile session 1, compile the correction, forget the gift records; `startSession` returns a profile with Thursday and without Wednesday and without the gift; no model call was made (fail the test if the client is called).
- After the next compile, the model-written snapshot is used again.
- Byte residue after forget stays 0 (existing tests).
- `npm test`, `npm run typecheck`, e2e pass. No real-model call.

## Report

What changed, how verified (commands), and the design choice with its trade-off. Do not edit `docs/`; flag conflicts.

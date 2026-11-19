# M-fix-21 — Active Pi profile refresh

## Changes

- packages/core/src/hooks.ts carries the store's forget generation with each profile selected by the hooks. After any awaited compile, turn preparation checks the generation, carried snapshot existence, and visibility of carried profile items inside the same SQLite transaction as record capture and injection logging. A refresh uses the existing profile selector, then uses that profile's snapshot reference and item IDs for the log and recall exclusions.
- adapters/pi/index.ts carries the generation across handled turns and applies any refreshed system profile in the same logical session. It clears the previous per-turn block before starting new preparation so a failed turn cannot reuse that block.
- packages/core/test/fix21.test.ts and lab/pi/e2e/e2e.mjs cover the core handoff and the system sections and memory block actually sent by Pi to a localhost stub.

## Verification

- Measured with node --test --experimental-sqlite --no-warnings packages/core/test/fix21.test.ts. Seven tests passed. They cover both kinds of active profile, forgetting during an awaited compile, a missing snapshot with the same generation, private and sealed tier changes, and a normal compile that supersedes an item and writes a new snapshot. Refreshed turns had committed user records and matching injection rows. The in-place forget cases kept the logical session and an existing handle while preserving unrelated memory and excluding refreshed profile items from recall.
- Measured with npm run typecheck and git diff --check. Both passed.
- Measured with node lab/pi/e2e/e2e.mjs against a loopback stub. E2E PASS. Pi's next system profile dropped the test marker after both kinds of forget or a private tier change from a second connection and retained the unrelated fact. Each next user message was logged with its injection in the same logical session. A forced injection-write failure showed that Pi omitted the previous block. The existing rollover and recording checks passed.
- Measured with npm test on the shared worktree. The 687-test run passed. A later run picked up the concurrent M-fix-23 regression and reported 687 passes and one failure in that task's new forget-sweep test. Re-run the integrated suite once the parallel fix lands.

## Scope and design

The measured Pi behavior covers ValiseMemo's system profile and per-turn block on the next handled turn. The transaction orders a concurrent store change against the turn's profile selection and write. By inspection, a change committed after that transaction is seen the next time the adapter prepares a turn. Ordinary rollover retains its existing exclusion behavior, and routine compilation leaves an active profile frozen. No design conflicts were identified.

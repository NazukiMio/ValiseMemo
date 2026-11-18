# M0-audit-2: re-audit of M0-fix-1..3

Role: audit. Write findings to `reviews/M0-2.md`. Do not fix anything, do not commit.
Suggested: Opus, medium (privacy and deletion correctness; do not downgrade).

## Scope

Check that `reviews/M0.md` items are really fixed, and look for what the fixes introduced. Reports to read: `handoff/reports/M0-fix-1.md`, `M0-fix-2.md`, `M0-fix-3.md`. Design: `docs/04`, `05 §5.10/§5.12`, `06 §6.2/§6.3` (updated 2026-11-18; redaction rules, credentials section, forgetting rules).

## Finish line

Every item in `reviews/M0.md` is marked fixed / partly fixed / not fixed, each with evidence you produced yourself (a probe script run, not a reading of the report). Then new findings, same severity scale (high/medium/low), each with a reproduction.

## Focus

- Residue: markers in `records`, `meta`, staging, intake, handoff, injections, snapshots, audit_log, feedback, FTS tables, DB/WAL/SHM bytes, for every forget entry point and for `expireRecords`.
- Over-deletion: retention must keep items (including `locked`); children with their own evidence must survive; unrelated rows must survive.
- Redaction: false positives and misses in 06 §6.2's table; the new number and meta rules; try inputs the dev did not (mixed Chinese/English, quotes, code blocks, URLs, long logs).
- Store enforcement: bypasses of the `updateItem` allowlist, source constraints, state machine; schema v2 migration on an existing v1 store.
- Tests that assert the wrong thing (like the old over-deletion test).
- Known limits listed in the dev reports: say whether each is acceptable or should become a task.

Do not read `eval/datasets/` or `future/`. Put probe scripts in the scratchpad, not the repo.

# M-fix-23 — Sweep retired literal copies during forgetting

Role: Dev. Suggested model: GPT-6.2 Sol / high. Stage-2 branch codex/pi-mvp-audit. Read GPT.md and propose a concrete plan before editing; wait for approval.

## Finish line

A verbatim unsupported short unit from a forgotten record is removed from stored profiles, injection logs and audit text even after the currently edited item no longer contains that unit. Related inspect and frozen profile paths no longer expose it. Unrelated or independently supported records and their current memories remain.

Audit's deterministic finding uses an uncited two-Han name that a standing instruction once contained. A profile snapshot and injection are saved. The user edits the item to remove that name and forgets its sole raw source. The current rows have no hits, but audit before-image, snapshot and rendered injection still hold the name. The current sweep only sees current item fields.

- Extend the existing supported/unsupported literal sweep policy to those durable history surfaces. Reuse its unit filtering, avoid echoing matched text into audit or CLI output, and preserve the existing transaction and byte-cleanup guarantees. Only target matching artifacts and links that must be cleared. Preserve a corrected current item if its own text is clean and its lineage does not independently require action.
- Add a focused file-backed regression for all three historical surfaces and zero UTF-8 copies after forget. Assert retention of the corrected current item and of a separately supported control. Review linked feedback and profile cache invalidation with existing forget semantics.
- Verify focused forget tests, npm test and npm run typecheck. Write handoff/reports/M-fix-23.md with measured byte results and tradeoffs.

Limit the fix to the store forget/sweep paths and focused tests. No changes to the sweep thresholds, retention policy, schema, provider or original worktree. Never access eval/datasets or future; no staging.

# M-fix-21 — Refresh the active Pi profile after forgetting or tightening visibility

Role: Dev. Suggested model: GPT-6.2 Sol / high. Stage-2 branch codex/pi-mvp-audit. Read GPT.md and propose a concrete plan before editing; wait for approval.

## Finish line

If the user forgets an item or supporting record while a Pi logical session is open, the next handled turn is captured and gets a valid profile and injection log within that same session. The refreshed system profile omits the forgotten text and preserves unrelated eligible facts. Moving an already profiled item from open to private or sealed likewise removes it from the next unrelated reply prompt. Routine compilation retains the session's frozen profile.

Audit's deterministic finding: start a session with a model-written snapshot, forget one of its sources through a second connection, then call turn with the adapter's frozen snapshot_id. Its deleted foreign key makes insertion fail and the whole new turn rolls back. A deterministic frozen profile can also be stale without a snapshot ID. The same real adapter hook emitted an active profile item after an open-to-private tier change from another connection.

- Reuse existing store forget generation and profile validation/rendering as appropriate. Keep cross-connection state coherent when deciding what profile to use and persisting the turn. Propagate a refresh to Pi's normal before_agent_start path and use a valid snapshot reference and matching exclusion IDs. Preserve logical session, handle continuity, rollover behavior, and ordinary freezing.
- Add focused regressions for a deleted snapshot, a frozen deterministic profile, and a visibility tightening. Check that the post-forget turn persists, its injected section omits the forgotten marker, and unrelated memory remains. Use the Pi stub or equivalent normal adapter path to prove that the host consumes the refresh. Limit coverage to ValiseMemo-owned copies and the next handled turn.
- Verify focused tests, npm test, npm run typecheck, and node lab/pi/e2e/e2e.mjs with a localhost stub. Write handoff/reports/M-fix-21.md.

Only touch the hooks/profile handoff, Pi adapter and focused tests as required. No product design changes, staging, provider calls, original worktree, eval/datasets or future.

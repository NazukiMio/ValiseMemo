# M-fix-20 — Apply the private alias gate before lexical matching

Role: Dev. Suggested model: GPT-6.1 Terra / medium. Stage-2 branch codex/pi-mvp-audit, product base 369db65. Read GPT.md and propose a plan before editing; wait for approval.

## Finish line

An alias on a private item cannot make that item visible when the alias also names an eligible open item. This applies across full text candidate lookup, lexical topic matching and the explicit alias branch. Genuine private-topic matches and recall of the open item still work.

Audit's deterministic case: private item's only link to 青叶书店 is its alias, and an ordinary open item already names this shop. Asking for shop opening hours injected the private item when the alias was present, but not without it. Current code filters only the explicit alias branch while the previous index analysis still contains the blocked alias.

- Reuse existing open-term eligibility, including eligible open profile items excluded from recall. Build private lexical/index analyses from the same allowed alias set as the existing explicit branch. Preserve genuine matches from the private item's own substantive text and the sibling and scope rules.
- Add a focused invented-Chinese regression for the measured path and assert the open item remains recallable. Retain tests for valid private aliases, current privacy rules and unrelated topics.
- Run the focused tests, npm test and npm run typecheck. Write handoff/reports/M-fix-20.md with measured results and any limitations.

Only modify retrieval code and its focused test, plus the report. Avoid overlapping compiler changes under M-fix-19. No staging, provider calls, original worktree, eval/datasets or future.

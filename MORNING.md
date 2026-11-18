# Morning notes

Updated by the orchestrator during the overnight run. Newest first.

## Needs your decision

1. **Pi hook for the per-turn `<memory>` block** (docs/03 §3.5 vs Pi 1.5.2).
   - §3.5 says `before_agent_start` injects it. In Pi 1.5.2 a message returned there is saved in the session and re-sent on every later turn, so old blocks would pile up, which contradicts 05 §5.2.
   - Development's proposal: use `before_agent_start` only for pre_turn work (record, tick, build); put `<memory-profile>` into the system prompt via `systemPromptOptions.sections` (frozen per session); append `<memory now=…>` as the last message in the non-persistent `context` hook so it appears exactly once, after the conversation.
   - My view: sound, keeps §5.2 semantics, only the hook named in §3.5 changes (03 §3.5 would need a one-line edit).
   - State: Development may draft the adapter; M1-1 is not accepted and M1-3 is blocked until you decide.

## Status log

- M0-audit-2 done: all 19 old M0 items closed; new 1 high (env/JSON-quoted secrets not redacted) / 5 medium / 6 low. Docs updated, task M0-fix-4 queued for Development, commit `audit-2 accepted…` on `mvp-1`.

- M1-2 accepted and committed (`b73b1ea`, 138 tests, measured by me). Tokenizer: character split beat trigram on a synthetic set (hit@1 24/24 vs 11/24; small set, optimistic). Integration with Development's hooks is pending.
- M3-min-1 (inspect/forget/export CLI) accepted and committed (`bcea598`); run: `node --experimental-sqlite --no-warnings packages/core/src/control/valise.ts --db <path> <command>`. Its 18 tests and my re-run of its worktree (163/163) pass. In the main tree the suite currently shows 10 failures, all new M0-fix-4 tests that Development wrote first (N2, N3, N5, N6, feedback, residue); not a regression.
- M0-fix-4 accepted (`fe9a935`, 219 tests), M1-3 core accepted (`11b222d`, 294 tests). Development is now building M2-min-1 (plan approved with a rowid-watermark fix and no-unhandled-rejection rule). Everything model-dependent will be tested only against hand-written recorded replies.
- Baseline committed on branch `mvp-1` (`d7f5cb1`), not pushed.
- Running: Audit (M0-audit-2), Development (M1-1, partial approval), Sonnet subagent (M1-2, own worktree).
- Not verifiable tonight: chat with a real model (needs your provider key; Pi is not installed or configured on this machine).

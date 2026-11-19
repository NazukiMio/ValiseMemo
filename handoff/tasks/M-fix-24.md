# M-fix-24 — Reject malformed privacy override entries

Role: Dev. Suggested model: GPT-6.1 Terra / medium. Stage-2 branch codex/pi-mvp-audit. Read GPT.md and propose a plan before editing; wait for approval.

## Finish line

Invalid privacy override syntax fails through the shared config loader. An entry with a second equals sign, such as VALISE_PRIVACY=health=open=private, cannot silently apply the earlier value. Valid overrides and existing precedence still work.

Audit reproduced the malformed setting through the public `valise privacy show` entry point. It exited successfully and opened health. M-priv-2 requires invalid settings to fail clearly.

Change only privacy environment parsing and a focused regression. Use the existing ConfigError path. Run the focused tests, npm test, and npm run typecheck. Write handoff/reports/M-fix-24.md with measured results. No provider calls, staging, original worktree, eval/datasets or future.

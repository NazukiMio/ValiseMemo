# M-final-5 recheck — Audited Pi MVP fixes

Role: Audit. Suggested model: GPT-6.2 Astra / high. Use the immutable stage-2 implementation SHA supplied by the Orchestrator in codex/pi-mvp-audit. Compare with baseline 369db65 and the six findings in reviews/M-final-5.md. Only write reviews/M-final-5-recheck.md.

## Finish line

Independently classify each finding as closed, still reproducible, or unverified, with the actual scope and verification evidence. Recheck the named regressions at the normal core, CLI and Pi entry points. Identify a remaining in-scope blocker if one exists. List the prior known boundaries and separate observed behavior from inference.

| Finding | Fix | Evidence to recheck |
| --- | --- | --- |
| H1 | M-fix-22 | Strict/cloud staging, rewrite input, merge alternatives and profile prompts exclude explicitly marked content and retained provenance. Ordinary and local controls still make progress. |
| H2 | M-fix-23 | File-backed forget removes unsupported short literal copies in snapshots, injections and audit images, including linked feedback. Check clean current-item and supported-text controls and physical bytes. |
| H3 | M-fix-21 | A second-connection forget or privacy tier change refreshes the next real Pi system section in the same logical session. Turn capture persists, normal freezing holds, and failed preparation does not reuse the last dynamic block. |
| H4 | M-fix-20 | A blocked private alias cannot authorize ordinary recall, even when an open profile item supplied the collision. Check genuine private matches and the open control. |
| H5 | M-fix-19 | Same-record distinct supplement preserves the boundary and actual stored retry is idempotent. See the offline reproduction using the recorded T-smoke-2 pair. |
| M1 | M-fix-24 | Public privacy command rejects an extra delimiter without changing valid override precedence. |

Run focused synthetic checks, npm test, npm run typecheck, and Pi E2E with its local stub if appropriate. No new paid calls. Use the already-recorded smoke only for the affected evidence, and do not commit the recordings. No product changes, staging, original checkout, eval/datasets or future access. Write the English recheck report and tell the Orchestrator about any blocker promptly.

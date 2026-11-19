# T-smoke-2 — Recorded Grok diagnostic smoke

Role: Test. Suggested model: GPT-6.2 Sol / medium. Run from the isolated stage-1 worktree after M-pi-3 passes acceptance. Use synthetic data only.

## Finish line

Complete one balanced Run-9 comparison with xai/grok-4.7 via the existing Pi login, recording compile replies. Report measured Chat/Compile calls, outcomes/timing, whether the sleep detail reached the model's session-1 extract reply, where it went after that, and which checks can be reproduced offline. A non-reproduction is a valid outcome when the evidence is explicit. Stop after this one pass.

- Preflight with the lab Pi auth check and no refresh. Follow eval/smoke/run.md and script.md. Create one fresh private valise-smoke-* root with memory.db, compile-recordings, and Pi session files under it. Use an isolated config with balanced/cloud defaults, Asia/Shanghai, and the Run-9 prompts (5/4/6), including the last gift probe: Mira 的生日礼物我想买什么来着？
- Count chat turns plus compile calls under the existing cap of 40. Check the cumulative count between sessions and stop before exceeding it or on the first auth/quota error. Do not retry the full run. Run the same correction, private gift, and forget checks where the evidence allows. Scope the byte check to ValiseMemo DB/WAL/SHM; keep any intentionally recorded replies and Pi session files in the isolated temporary directory.
- Inspect the first session's file by task/hash, alongside the post-session items and the compile audit. Compare both gist and detail and use audit source IDs to identify the relevant user/assistant turn. Distinguish a compiler filter from an extraction omission and an unisolated downstream loss. Keep raw recording JSON out of commits and preserve the temporary files for Orchestrator verification.

Write handoff/reports/T-smoke-2.md in English with commands, setup, measured versus inferred results, and exact synthetic artifact identifiers. Do not edit the product, test script, or user files. Never access eval/datasets or future.

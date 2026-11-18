# M0-fix-4: findings from M0-audit-2

Role: dev. Report to `handoff/reports/M0-fix-4.md`. Branch commits are done by the orchestrator.
Suggested: Opus, medium. Plan first; the orchestrator may approve the plan on the user's behalf if it meets the finish line.
Source: `reviews/M0-2.md` (read it). Docs updated 2026-11-18 for N1/N4/N7/N8/N9: `docs/06 §6.2`, `docs/04 §4.13`, `docs/05 §5.10`. Code follows the docs.

## Finish line

Every item below has a test that fails before and passes after; real `npm test` and `npm run typecheck` output in the report; each audit item marked fixed / not fixed / design question with how you know (measured vs inferred).

## Items (priority order)

1. **N1 + N4 + N9 redaction** (high; every M1 tool record goes through this). Implement exactly the new bullets in 06 §6.2: prefixed env keys, quoted keys and values, `pass` / `auth` / `authorization` / `cookie`, `是：`, fullwidth `＝`, opening quote after natural separators, Basic auth, empty-user URL credentials, and the `redactDeep` rules (numbers as strings, nested key inheritance, `--password <next>` pairs), plus the `token: 1500` exemption. Build a corpus test: `.env` lines, `docker inspect`-style JSON, URL query strings, CLI args, Chinese chat, and keep-cases (`max_tokens: 4096`, `TOKEN_COUNT=12`, `密码是什么我忘了`). Re-measure the false-positive rates on numbers; they must not get worse.
2. **N2 + N6 store enforcement.** `user_confirmed` needs an accepted intake row or a `source = user` record for non-user actors; `user_stated` needs the *origin* evidence to be a user record; the low-trust rule ignores `host` records (or requires at least one `high`). `sensitivity` can go `sensitive → normal` only for `actor = user`.
3. **N3** forgetting must not mark an open session's handoff expired, or `closeSession` resets it.
4. **N5** `logInjection` rejects `<handoff>` without `handoff_from` and `<directives>` with empty `staging_ids`; add a forget test through the real `logInjection` path.
5. **Feedback** (audit's `feedback.text` limit): user-path forgetting deletes feedback linked to injections it drops (04 §4.13 updated). Retention keeps feedback, `injection_id` NULL.
6. **N11** test quality: Chinese markers in the zero-residue tests, cover `expireRecords`, stop running an extra `wal_checkpoint` before the byte search on the `forgetRecords` / `forgetItem` paths, give the v1→v2 migration test pre-existing injection rows, use a direct query for `rewrite_queue.reason`.

Not in this task: N7/N8 (doc lines, done), N10 (M1 adapter owns the role/source table), N12 (moved to M2-min-1).

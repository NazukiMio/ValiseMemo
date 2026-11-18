# M-fix-11: findings of the real-model smoke (stale profile, invented detail, confidentiality flag)

Role: dev. Report to `handoff/reports/M-fix-11.md`. Do not commit. Suggested: Opus, medium. Plan first, wait for approval.
Source: `handoff/reports/T-smoke-1.md`, section "Part 2, run 2" (real Grok, 23 calls). User approved this order 2026-11-18. No real-model call from you; the Test session re-runs afterwards. Do not read `eval/datasets/` or `future/`.

## 1. Stale frozen profile (most important)

Measured: after session 2 compiled (extract + 3 merges, **no profile call**), session 3's frozen profile was still the snapshot written at the end of session 1 (Wednesday climbing, no Mira). The correction reached the model only through recall.
- Find why no profile rewrite ran (parameters? a threshold on changed items? a skipped step after merge?). Check 05 §5.4 and `docs/appendix/parameters.md`.
- Rule to implement unless the docs say otherwise: any compile that creates, supersedes, deletes or changes the status of an item that belongs in the profile ends with a profile rewrite, so the next session's frozen profile reflects it. A compile that changes nothing relevant makes no profile call (session 3 of the run: 3 calls, nothing created, that is fine).
- Test with the run-2 sequence as a replay: session 1 compile, then a correction compile; the second snapshot must contain Thursday and not Wednesday. Also: `startSession` reads the latest snapshot.
- If the docs and the finding disagree on when the profile is rewritten, report the conflict, do not edit docs.

## 2. Invented detail ("sister" became 姐姐)

Twice in two runs the compiler wrote 姐姐 (elder sister) for "sister". Add a faithfulness rule to the extract prompt (nothing in an item's gist that no cited user record says; kinship, age, gender, numbers and dates stay as stated) and a narrow deterministic check with paired keep/reject tests for the case seen: an elder/younger kinship term (姐姐 妹妹 哥哥 弟弟 and English elder/younger/big/little sibling words) in a gist when no cited **user** record contains it. Same discipline as redaction: the check ships only with paired tests on real Chinese sentences (including "我姐" / "我妹" in the user text, which must pass). Prompt change means recorded-reply fixtures change; regenerate hand-written ones through the existing mechanism and say how.

## 3. Confidentiality ("先别告诉任何人" stored as sensitivity normal)

The gift item came out `sensitivity: normal` although the user said not to tell anyone. First read 04 §4.4/§4.5 and 06 on what each sensitivity level does (a level that sends items to `candidate`/consent would hide them from recall, which is not what "don't tell others" means). Then propose in your plan what should happen. If no existing level fits, report a design conflict instead of inventing a field. Do not change consent behaviour in this task.

## 4. Lab note (small)

`lab/pi/run.sh -p` hangs when stdin is inherited and not a TTY (Test session measured it; guess: Pi waits on stdin). Make run.sh safe for that, or document the `</dev/null` requirement in the script header; say which and why.

## Done when

`npm test`, `npm run typecheck`, e2e pass; each item verified as above; report says what is measured and what is only inferred, and gives the re-run launch for the Test session. `docs/06` §6.5 now records that forget does not reach host copies (Pi session files); make `forget` CLI output say so in one line, with a test.

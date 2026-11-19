# M-final-5 independent recheck

**Verdict at `95ed39cdcf45bec6350462dffd6aa0b0743f2942` on `codex/pi-mvp-audit` — FAIL.** All six reproductions from `369db655cd948c90924ff2b604d2e619dbe12799` pass their original checks. Two further checks on M-fix-23 found an unsupported literal still on disk in feedback and deletion of unrelated feedback. These block acceptance of the forgetting behavior. Both were reported to the Orchestrator during review.

## Finding dispositions

| Original finding | Status at the audited SHA | Measured evidence |
| --- | --- | --- |
| H1, strict/cloud compilation | Closed for the named inputs | Recorded synthetic requests contained no marker in extraction or staging, eligible rewrites, merge alternatives or profile prompts. Ordinary facts and directives compiled. Marked staging stayed pending and the blocked rewrite remained tombstoned while the next queue entry was processed. Local compilation resumed the deferred work. Marked origin, support and context were filtered before selecting five alternatives. A marked profile pick kept the rebuild pending and the deterministic local render available. |
| H2, retired copies in snapshots, injections and item-edit audit images | Original three surfaces closed. Two related failures below. | File-backed compilation, recall, item editing and forgetting produced zero matching rows in all three surfaces. DB/WAL/SHM literal counts were 0/0/0 before another compile and after close, counting absent sidecars as zero. One affected injection and its feedback were deleted. The corrected item, separately supported text and clean edit image survived. The next session and CLI inspection were clean. |
| H3, active Pi revocation | Closed | In real Pi with a localhost stub, forgetting through a second connection refreshed the next system section for both stored and deterministic profiles. An open-to-private change did likewise. Both user turns and matching injections persisted in one logical session, unrelated memory remained, and a forced injection failure omitted the previous dynamic block. Core tests also passed for sealed visibility, invalidation during an awaited compile, a missing snapshot at unchanged generation, handle continuity and ordinary freezing. |
| H4, shared private alias | Closed | An ordinary shop-hours query retrieved the open item and excluded the private plan. Excluding the shop from recall as a profile item still blocked the private alias. A question about the plan's substantive text retrieved it. Existing positive alias and sibling tests passed in the full suite. |
| H5, same-origin supplement | Closed | An independent in-memory driver used the original synthetic coffee turn, the first two candidates from extract reply `7ac34dfe983136e49f70`, and merge reply `0a3d37734afe541ec488`. Extract, merge and profile ran offline. One item was created, one supplement applied, zero candidates counted as already applied, and the recorded combined gist had one origin link. The interrupted-compilation test retried from an unchanged watermark against the already-updated database. It reached the supplement again and preserved the stored row, version, capped aliases, and evidence. |
| M1, privacy override delimiter | Closed | The public `privacy show` command exited 1 for `VALISE_PRIVACY=health=open=private` with a generic delimiter error. Valid `health=open, money=ask` exited 0 and reported both environment values. Loader and CLI fixtures verified precedence with a real settings file. |

## Remaining blockers

### R1 — Feedback can retain a forgotten literal from the system profile

**High. Measured with a new file-backed store.** Append a record containing only the uncommon name `澹汀`, and an independent watering reminder. Create a directive citing only the reminder with gist `每周五和澹汀浇花` and save its profile snapshot. Start a normal session and call `turn` with an unrelated question. Its frozen system profile contains the name. Its per-turn block is clean because the directive already appears in the profile. Attach feedback `画像中澹汀的名字错了。` to this injection with `recordFeedback`. Correct the directive to `每周五浇花`, then forget the sole name record.

One snapshot was deleted. The clean injection survived with its snapshot reference cleared. Its feedback still contained the name. The closed DB contained one literal UTF-8 occurrence. WAL and SHM contained zero, counting absent files as zero. The WAL result was `residueMayRemain=false`, which indicates checkpoint success. No surviving raw record supplied the name.

**Cause and scope.** The forget operation deletes feedback attached to dropped injections at `packages/core/src/store/forget.ts:332`. It clears snapshot references on surviving injections at line 211. Feedback on those injections can quote the same snapshot. Section 4.13 specifies the cascade on deleted injections. This witness exposes a gap at the store deletion boundary in §6.5, even with an explicit pre-forget link between the feedback and removed profile. Inspect matching feedback before clearing that link, using the same unsupported-unit criterion. Preserve the clean injection and clean feedback controls.

### R2 — A generated rule label deletes unrelated history and feedback

**Medium. Measured with a paired core probe.** In each fresh database append one user record containing a single English word and another recording a Chinese shift rotation. Store a rotation rule citing only the latter. A real `preTurn` asking about the schedule produces a rule line with the generated `=> today:` label. Attach the unrelated feedback `排班显示正确。`, then forget the single-word record. No rule, phase label, user query or feedback body contains the forgotten English word.

| Forgotten record | Rules queued | Injections deleted | Feedback deleted |
| --- | ---: | ---: | ---: |
| `today` | 0 | 1 | 1 |
| `tomorrow` | 0 | 0 | 0 |

Both rules survived. Repeating the first case with the Chinese sentence `临时口令叫 today。` gave the same loss. The renderer inserts the label at `packages/core/src/retrieve/render.ts:119`. The history matcher strips tags and line prefixes at `packages/core/src/store/forget.ts:284` but counts this generated label as user content at line 326. The deletion then cascades to genuine user feedback. This violates M-fix-23's requirement to preserve unrelated history. Distinguish generated rule and section syntax from actual text while preserving genuine copied labels and values in user content.

## Verification and limits

- **Measured.** `npm test` passed 690/690 in 92 suites. `npm run typecheck` and `git diff --check 369db65..95ed39c` passed.
- **Measured.** `node --test --experimental-sqlite --no-warnings packages/core/test/{strict-compile,fix20,fix21,fix23,fix7,priv2}.test.ts` passed 47/47. Independent inline Node drivers used the public core API for the recorded coffee reply and both additional forget probes. The two privacy command invocations used an explicitly missing temporary settings file.
- **Measured.** `node lab/pi/e2e/e2e.mjs` first encountered sandbox loopback `EPERM`, then passed with scoped loopback permission and an isolated Pi agent directory. The ordinary path logged six turns, one memory block per chat, seven audited compile requests, zero compile errors and zero tools. Rollover, open stdin, shutdown, recording rejection/round trip, active revocations and failed preparation passed.
- **Inferred from implementation.** Strict routing depends on the explicit model location and retained marked evidence. Ordinary unmarked content can be classified only after extraction. Visibility of an existing open item in a deterministic host profile is a separate setting. Revocation validation and capture share a transaction. A later committed control change takes effect on the following handled turn.
- **Unverified or outside the verdict.** The recheck used existing synthetic replies and local stubs. It establishes no live-model success rate or cause for Run 9's sleep omission. Opt-in recordings, host transcripts and provider copies are outside store deletion. The sweep's supported/high-frequency exclusions and its inability to identify arbitrary paraphrases remain. A timed real-Pi idle firing, large-store sweep performance, and the deferred sealed-invocation interface were outside these checks.

## Final re-verification — 2026-11-19

**PASS for R1 and R2 at `0859c330e1697e14d889c275284a59130348bbee`.** Both reported blockers are closed for their reproductions and controls. The earlier verdict applies to `95ed39cdcf45bec6350462dffd6aa0b0743f2942`. The implementation diff since that SHA changes only the store forget path. The six earlier dispositions stand.

| Case | Independent measured result |
| --- | --- |
| R1, feedback quoting a dropped profile | Repeated the file-backed `sessionStart` / `turn` reproduction above, with matching and clean feedback attached to the same clean dynamic block. Forget dropped one snapshot, one matching feedback row and zero injections. The clean feedback survived. The retained injection kept its exact rendered text and its snapshot reference became null. DB/WAL/SHM literal counts were **0/0/0** both before and after close. |
| R2, generated rotation display | Repeated the real `preTurn` probe with the single words `today` and `tomorrow`, then with the original Chinese sentence containing `today`. All three runs kept the rule, injection and feedback. All counts for rewrites and dropped injections/feedback were zero. |
| R2, genuine displayed copy | Set the phase label itself to `week`, recorded a real injection and feedback, then changed the current label to a Chinese one. Forgetting the sole raw source of `week` deleted the historical injection and feedback. The corrected current rule stayed unqueued. |

**Measured legacy limitation.** A rule with no computable detail can have a user-written gist ending in the exact string ` => today: 晚班 (week 1 of 2)`. Its historical line has the same form as a legitimate computed display. After correcting this gist and forgetting `week`, the old injection and its feedback survived. A genuine phase label or ordinary gist containing the word does not have this ambiguity. By inspection, the matcher recognizes one complete rotation suffix on a rule line. Competing delimiters, a display inside the condition, or an exception whose stored metadata cannot establish its rule kind retain full-text matching. M-fix-25 uses the existing flattened format. An unconditional deletion claim for user text that exactly imitates its grammar would exceed the evidence.

**Measured verification.** Two independent inline Node drivers exercised the public APIs. `node --test --experimental-sqlite --no-warnings packages/core/test/fix23.test.ts` passed 10/10, including day, week and multi-day rotations, a real exception, and historical text in a gist, label or condition. `git diff --check 95ed39c..0859c33` passed. The Orchestrator owns integrated suite and Pi E2E verification for this SHA. The scope and limits of the previous audit otherwise apply.

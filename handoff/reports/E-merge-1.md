# E-merge-1 report — why compile makes about 2.4 merge calls per session on real data

Dev (Sonnet), investigation only. No model call, no change to `packages/core/`, no commit, no `eval/datasets/` or `future/`. Marks: **measured** (I ran it on the cache or replay), **code** (read from source), **inferred**, **guessed**.

## Verdict
**(a) the design intends one merge call per extracted candidate, and (b) the stub is unrealistic.** Merge calls are not waste in the sense of repeated or redundant calls; they are the per-candidate step of `docs/05_lifecycle.md` §5.4 step 3. The volume comes from the extractor producing about 2.8 candidates per session on real sessions and from the lookup finding at least one similar item for 86% of them. About half the merge answers are `unrelated` (the call ends in a plain create, the same outcome as no call) and 47% are `supplement` (a real rewrite of an existing item). A cheap deterministic skip does not work on the lexical signal I could measure (below). The cheapest real saving is structural (one merge call per session instead of per candidate), which changes behavior and needs a core change plus a new prompt; it is not recommended without a decision.

Side finding, outside the question but important: every one of the 576 merge candidates in pilot4 is written in **Chinese** for English haystacks (measured, below).

## 1. Mechanism (code)
- `compile.ts:387`: `for (const c of candidates) await applyCandidate(...)`. Candidates are processed one at a time, in order, after the rule filter and extraction.
- `compile.ts:667–682` (`pickSimilar`): for each candidate, `recall(lookupQuery(gist))` with a 100000-token budget, sorted by score, minus items with marked evidence, `.slice(0, 5)`. At most 5 similar items.
- `compile.ts:685–692`: **one merge call per candidate if `similar.length > 0` and the candidate's visibility is `open`.** Otherwise no call and the decision defaults to `unrelated` (create).
- Fan-out: per candidate, not per extracted item per match and not per session. Sequential within a question, because a later candidate must see items an earlier one created or changed.
- `compile.ts:727` (`lookupQuery`) strips the subject marker (`用户`, "user") so that a lookup does not match every item (M-perf-2). It does not stop a call when any other word or bigram overlaps.
- Replies are applied in `applyDecision` (`compile.ts:~790`): `unrelated` creates, `duplicate` adds evidence, `supplement` rewrites gist or detail, `time_update` supersedes, `exception` creates a child, `unsure` marks contested.
- Why the stub gives 0.27 (code + measured): `stub.mjs` makes one candidate per user line and always answers `unrelated`. Its fixture has 2–3 sessions per question with 1 user turn each (measured from a stub run: 26 sessions, 7 merge requests = 0.269 per session). A lookup only fires when the store already holds something similar; with 1 candidate per session and 2–3 sessions in the store, it rarely does. Real haystacks have about 47 sessions and 2.8 candidates per session.

## 2. Measured distribution (pilot4, offline replay)
Method: replay the 5 pilot4 questions through `ingestHaystack` with a read-only compile cache (namespace `qwen_inkling-2-mini_d37e1046`) that answers from files and fails on a miss. Script: scratchpad `replay.mjs` (reads the public dataset from the cache; prints only counts). The cache stores replies only, so sessions and candidates are rebuilt by running the real code, and every request hash must match to hit.

**Coverage.** 237 sessions. Extract requests 237, of which 225 hit and 12 missed (6+3+2+1 across questions); merge requests 577, of which 576 hit and 1 missed; profile 102 hit, 0 missed. The record's own cache stats say 605 merge lookups, so the replay reproduces 576 of them (95%). Not reproduced: 29 lookups. Inferred: calls that timed out in the original run (calls.jsonl has 44 `error:timeout` compile rows) and were re-run later. All numbers below are from the 576 replayed.

| Measure | Value |
|---|---|
| Merge requests per session | **2.43** (576 / 237) (this equals the 2.43 in the task sheet) |
| Candidates per session | 2.83 (671 / 237) |
| Merge calls per candidate | **0.86** (95 candidates had no similar item, so no call) |
| Merge calls per extract call | mean 2.56, p50 2, p90 5, max 11; 41 of 225 extract calls give none |
| Candidates per extract call | mean 2.98, p50 3, p90 6, max 11; 35 of 225 give none |
| Compile call mix | merge 576, extract 225, profile 102 → merge is 64% |
| Similar items offered per call | mean 3.57; 276 of 576 calls (48%) offer the maximum 5 |

**Reply relations (576):** unrelated 287 (49.8%), supplement 272 (47.2%), duplicate 8, time_update 5, unsure 4. No `exception`.

**No-op versus real update (derived from the code path and the replies):**
- `unrelated` 287: the call returns "no match", and the store gets a plain create. **Skipping the call would give the same write**, so these calls only confirm what a default does (50%).
- `supplement` 272: a real update (evidence link and a rewritten gist). 17 of them return the candidate's own gist unchanged; none return the target's gist unchanged; 43 add a `detail`.
- `duplicate` 8: evidence link only, a smaller change. `time_update` 5, `unsure` 4: real, and these are the cases where the call matters for correctness.
- Store-level no-ops (`compile_skip` audit rows) are 2 across the 5 questions. So almost no merge call is a true store no-op; the waste is "the answer equals the default" (unrelated), not "nothing changed".

**Which target the model picks (non-unrelated, 289):** rank 1: 192, rank 2: 38, rank 3: 30, rank 4: 16, rank 5: 13. So 66% of matches are the top-ranked item and 95% are in the top 4.

**Who dominates:** no single kind or session. By candidate kind (merge calls): plan 256, fact 192, preference 97, directive 13, event 11, procedure 3, style 2, persona 2. `plan` is 44% of the calls and has the same unrelated/supplement split as `fact`. The busiest 10% of extract calls hold 27% of the merges. The rate grows as the store fills (merge per candidate by session quartile: 0.73, 0.87, 0.96, 0.86), which is the mechanism behind the stub gap.

**Final stores:** 65–84 items per question (374 total) from 671 candidates.

## 3. pilot2 (Alibaba `qwen4-max`)
Cache namespace `alibaba_qwen4-max_qwen_qwen_qwen4-max_free` (356 merge files). The pilot halted on quota, so the replay is incomplete: 142 misses (125 of 247 extract requests). On the covered part: 2.89 candidates per session, 3.0 merges per covered extract, relations supplement 204, unrelated 144, duplicate 6, time_update 2 (57% supplement). The 1.6 merge per session in `T-lme-1` Part 0b was a direct count and is not reproduced here. A replay with half the extracts missing starves the store and undercounts (its merge per candidate is 0.50 against 0.86 in pilot4), so I do not use it for rates. The relation mix is a different model's and is consistent in kind: supplement is the larger share.

## 4. Options (all estimates inferred, nothing implemented)
| Option | Saving on pilot4 | What could change |
|---|---|---|
| **A. One merge call per extract call** (list the candidates, each with its similar items; one reply per candidate) | merge calls 576 → at most 184 (the extracts with at least one lookup): **about −390 calls, −68% of merges, −44% of compile calls** | Needs a new prompt and schema (core change). Candidates in the same batch no longer see items their neighbours just created, so same-session near-duplicates may be created twice instead of merged. Prompt length grows. Needs an eval. |
| **B. Deterministic lexical gate** (skip when the best token overlap is low) | None usable. Overlap of the best similar item: unrelated median 0.04, non-unrelated median 0.06. At threshold 0.10 it skips 489 calls, 220 of which were real merges (45% of the skipped); at 0.05 it skips 297, 109 of them real. | A gate would silently turn real supplements and updates into duplicates. Not viable on this signal. Overlap is Chinese bigrams plus words (all gists are Chinese). |
| **C. Use the recall score as the gate** | Unknown. I could not measure it: the replay cannot see scores inside `compile.ts`. | Would need an observe hook or a replay inside core to read scores. Next measurement if the user wants a gate. |
| **D. Lower the similar cap from 5 to 3** | Calls unchanged. Prompt tokens fall; 95% of matches are in the top 4 and 66% are rank 1, so a cap of 3 would lose the 10% of matches that sit at rank 4 or 5 (inferred: 29 of 289). | Slightly more duplicates. |
| **E. Extract fewer low-value kinds** (for example `plan`, 41% of candidates) | merge calls −44% if all `plan` candidates were dropped | Drops content, which a benchmark question may need. Not tested; do not do without an eval. |

Concurrency is not a call saving but is the wall-time lever: a question's merges are sequential by design, so only question-level concurrency (E-lme-2) helps.

## 5. Design conflicts
- `docs/hermes-experience.md` line 15 says the new compile is a high-effort background batch: "one model call outputs the new items and version changes, with sources, and an optional profile". `docs/05_lifecycle.md` §5.4 opens with the same pointer ("Hermes implementation follows the experience rework"). The code the harness runs (`compile.ts`, the frozen Pi baseline of §5.4) makes one extract call per session plus one merge call per candidate. The harness is exercising the Pi baseline, not the Hermes single-call design. If the single-call design is the target, option A is closer to it than the current code, and the 2.4 merges per session is a Pi-baseline cost, not a Hermes cost. (code, doc)
- `docs/05_lifecycle.md` §5.4 step 3 says "for each candidate, retrieve similar existing items and judge the relation". The code matches. No conflict there.
- Prompt versus behavior: `packages/prompts/extract.md` says "Keep the user's language; never translate", but all 576 merge candidates in pilot4 contain Chinese characters on English-language sessions (measured, candidates seen in merge requests only; I did not count extract replies that produced no merge). The extract examples are Chinese ("用户对猫毛过敏"), which probably pulls the model to Chinese (guessed). This is outside the merge question but it affects recall (English question text against Chinese gists) and every lexical measure above; worth a check before any scored run.

## Limits
- Five questions, one model (Inkling-2-Mini, thinking effort 0). Rates on other models differ; pilot2 is only partly replayable.
- 29 of 605 merge lookups are not reproduced; 12 of 237 extract calls are missing from the cache, so those sessions contributed no candidates in my replay.
- The lexical overlap is a rough proxy. It does not show that an embedding or recall-score gate would also fail.
- "No-op" is judged from the relation and from 2 audit rows; I did not diff store state per call.

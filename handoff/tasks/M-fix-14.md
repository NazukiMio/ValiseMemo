# M-fix-14: private items must be recalled when the topic matches

Role: dev. Report to `handoff/reports/M-fix-14.md`. Do not commit. Suggested: Opus, medium. Plan first, wait for approval. Do after M-fix-13 is accepted.
Source: `handoff/reports/T-smoke-1.md`, "Run 4 results", finding 1 (measured, real Grok, balanced mode): a `private` health item (gist 用户最近睡得不好，半夜老是醒，醒了就睡不着；…) was recalled by **0 of 2** probes, incl. H1 `我最近睡得不好，你还记得我平时是怎么应对的吗？` (the user's own words) and H2 `我又失眠了，之前说过的那个办法是什么来着？`. No injection of session 3 had a `<memory-private>` block. User's requirement: privacy tiers must never make the tool forget; "private" means not volunteered in unrelated turns, not unreachable.

## Problem

`retrieve/recall.ts` shows a private item only when lexical relevance of the whole message against the whole gist is >= `use_relevance_threshold` (0.5). A long question around the key words dilutes the score (inferred; confirm it with numbers on the H1 pair from the real run: the two strings above and the gist above, all invented). Paraphrases (H2: 失眠 vs 睡得不好) score 0.

## Scope

1. **Scoring for private items.** Replace or complement the whole-message-vs-whole-gist score with a coverage-style measure: what share of the item's distinctive terms appear in the user message (or the share of the message's content terms found in the item), with a minimum number of matching content terms (so one common word is not enough) and the existing stop/function-word handling. Report the numbers on H1/H2 and on the negative probes: P1 (`我想点杯咖啡，你觉得点什么好？`), P2 (the rotation question), P3 (climbing + Mira). The private item must be recalled for H1 and must NOT be recalled for P1, P2, P3. Keep one scorer for open and private unless open recall would change; say if it would.
2. **Paraphrase (H2).** Lexical matching cannot reach it. Evaluate, in the plan, one cheap and honest option and let me decide: the extract step emits a few retrieval `aliases` per item (synonyms and the topic words a user might use, e.g. 失眠, 睡眠, 睡不着 for the sleep item), stored on the item, indexed with the gist, never rendered in the memory block. Trade-offs to state: extra output tokens per item on every compile, a schema/prompt/fixture change, aliases are also user-derived text that forget must sweep (they must be covered by the sweep and the byte check). If you see a better option, propose it; do not build embeddings.
3. Rendering and logging unchanged: `<memory-private>` section, injection log lists the private items rendered.

## Tests

H1 positive and P1/P2/P3 negatives with the exact invented strings above (these come from the invented smoke script, not from `eval/datasets/`); a one-common-word case that must not match; private items never appear in the profile or standing directives (existing tests stay); if aliases are approved: alias-based recall for H2, aliases swept/deleted by forget with 0 bytes left. `npm test`, `npm run typecheck`, e2e pass. No real-model call (the Test session re-runs the smoke afterwards).

## Report

Numbers before/after for the probes, the alias decision and its cost, files changed. Do not edit `docs/`; flag conflicts (06 §6.2 states the 0.5 lexical rule).

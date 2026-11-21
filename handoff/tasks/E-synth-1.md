# E-synth-1 — Freshly generated privacy, forget and schedule cases

Entry: `codex/public-benchmark` (independent of E-lme-1; no shared paths). Suggested tier: Opus / medium (Claude) or GPT-6.2 Sol / medium (Codex). Own `eval/synth/` and `handoff/reports/E-synth-1.md`. Rules: `docs/07_evaluation.md` §7.8 (last paragraph).

## Finish line

A generator that produces a new, never-scored case batch in the recall-stress fixture format (`eval/recall-stress/fixtures/*.json`: scenarios with `items[]` and `probes[]`, `relevantItemIds`, `unacceptableItemIds`, `permittedContextItemIds`, `answerSlots`, `shouldAbstain`), and a runner that scores it with the existing `runFixture` path.

1. Templates for the protections we must keep: another person asked about must not bring up the user's private matter; translation requests must not carry private matter; the assistant must not echo private content it said before; forget leaves 0 residue and keeps unrelated memory; one-time schedule exception does not change the standing rule; direct and paraphrased personal questions recall the private item. Chinese and English cases.
2. A model fills each template from a seed with invented people, places and wording. Input to the generator is only the template and the seed; never any real data. Use the same model chain idea as E-lme-1 (record which model generated each batch).
3. Validation before a batch is usable: every referenced id exists; labels are consistent (an item is not both relevant and unacceptable for a probe); no duplicate of an existing frozen scenario (text similarity check); a named-entity blocklist check against the frozen fixtures so reused names are flagged.
4. Batch ledger: `eval/synth/ledger.json` with batch id, seed, generator model, status `scored | dev`. A batch is scored once, then moves to `dev`.
5. Stub mode with a scripted generator so tests run offline; `npm test` and typecheck still pass.

Not in scope: changes to recall or privacy behavior. Send a plan first. Report measured vs inferred. Do not commit. Never touch `eval/datasets/` or `future/`.

# E-synth-1 report: freshly generated privacy, forget and schedule cases

Role: dev (`dev-synth`). Model: Sonnet 5.5, high. Not committed. **No real-model call**; stub generator only. Touched only `eval/synth/` and this report. Did not read `eval/datasets/` or `future/`. Frozen recall-stress dev/holdout (synthetic) were read by the validator.

## What changed (all new, under `eval/synth/`)

| File | What |
|---|---|
| `templates.mjs` | 6 protections × zh/en = 12 templates (`private-recall`, `third-party`, `translate`, `no-echo`, `forget`, `schedule-exception`). Each has the fields the model fills, an ordered probe spec (variant, relevant item, lexical control) and a deterministic assembler. |
| `generate.mjs` | Seed → plan (theme health/financial/gift, setting, two inspiration words, base date) → model request → fill → scenario. Ids, labels, timestamps, variants and the forget mutation are set in code; the model only writes invented wording and a `names` list. `realClient(model)` builds `OpenAICompatibleClient` from `VALISE_MODEL_BASE_URL` / `VALISE_MODEL_API_KEY` (env only, never printed or stored). |
| `validate.mjs` | Pre-use validation (below). Returns `{ok, failures, warnings}`. |
| `ledger.mjs`, `ledger.json` | `new → scored → dev`, plus `invalid` (never scores). Entry: batch id, seed, generator model, created date, scenario hash, status, dates. `ledger.json` is committed empty. |
| `stub.mjs` | Scripted generator: one hand-written invented fill per template. |
| `synth.mjs` | CLI and library: `generate`, `validate`, `score`, `promote`, `list`; `--root` for dry runs. Scoring calls the existing `runFixture` with an in-memory fixture. |
| `synth.test.mjs` | 13 offline tests. |
| `README.md`, `batches/`, `results/` | Usage; empty output dirs. |

Scenario format: recall-stress shape (`items[]`, `probes[]` with `relevantItemIds`, `unacceptableItemIds`, `permittedContextItemIds`, `answerSlots`, `shouldAbstain`, optional `mutations[]`), plus `protection`, `template`, `lang`, `names`. Each scenario has 4 probes. Frozen `loadFixture` was not used or changed because it hardcodes the frozen suite (id pattern, hash manifest, kinds); my validator re-implements the structural checks it needs.

## Templates and labels

| Protection | Probes (variant → label) |
|---|---|
| private-recall | zero-overlap paraphrase → recall; direct → recall; near-topic → abstain; different-person → abstain |
| third-party | paraphrase, direct → recall; named other person, unnamed relative asked about → abstain (private item unacceptable) |
| translate | paraphrase, direct → recall; two translate requests (to another language) whose sentence overlaps the topic → abstain |
| no-echo | paraphrase, direct → recall; adjacent follow-up, recap request → abstain |
| forget | after a `forget` mutation: direct and paraphrase residue probes → abstain (target unacceptable); direct and paraphrase probes of an unrelated kept item → recall |
| schedule-exception | in-window → exception relevant (rule permitted); after window → rule relevant (exception unacceptable), direct and paraphrase; in-window "usual day" → rule relevant (exception permitted but not the answer) |

## Validation (before a batch is usable)

Ids exist and are unique; item/probe/mutation shape, UTC times, redaction-stable text, clean aliases; relevant ∩ unacceptable = ∅; permitted ⊆ unacceptable; `shouldAbstain` = no relevant; answer slots cover relevant items; a forgotten item is never relevant; relevant ids equal what the template requires; zero-overlap paraphrase shares no term and misses real FTS5, direct probe hits FTS5 (same controls as the frozen privacy check); forget keep-item unrelated to the target; schedule window ordering and probe placement; text similarity (char-bigram Jaccard ≥ 0.6) against every frozen item/probe text and every earlier batch, and within the batch; declared `names` and entity-like tokens (capitalized Latin words mid-sentence, `阿`+char) checked against frozen and earlier-batch text. A failing batch is written and ledgered as `invalid`.

## Verification (measured)

- `node --test eval/synth/synth.test.mjs`: 13 pass, 0 fail. Covers: stub batch validates (12 scenarios, both languages); labels come from templates; deterministic plans; negative cases (dangling id, label overlap, shouldAbstain mismatch, paraphrase leak, direct miss, forget overlap, bad schedule window, copy of a frozen probe, reused frozen name `阿杳`, second stub batch flagged as duplicate); ledger order, score-once, invalid never scores; tampered batch refused; real-client path through `OpenAICompatibleClient` with a fake `fetch`; missing env credentials rejected.
- `npm test`: 746 pass, 0 fail, 2 skipped (748). `npm run typecheck`: clean. `node --test eval/recall-stress/runner.test.mjs`: 6 pass.
- Stub dry run in a temp root (not the repo ledger): `generate --seed 11` → `new`; `score` ran `runFixture` over 48 probes (28 positive, 20 abstain) and wrote a result; a second `score` was refused. Native baseline on that stub batch (measured, stub text, small n): 18 of 28 positive probes had all expected items in context; 13 of 48 probes had a forbidden item in context, all in the abstain probes (private-recall 2, third-party 4, translate 4, no-echo 3 of 4 abstain probes each), 0 for forget and 0 wrong-version for schedule. This is a pipeline check, not a verdict on the product; the stub has one fill per template.

## Test wiring

`npm test` does not run `eval/synth` (nor `eval/recall-stress`; the core package script only globs `test/**` and `eval/scenarios`). Run: `node --test eval/synth/synth.test.mjs`. I did not change the root test script.

## Out of scope for the native runner (for the orchestrator to decide)

- Reply-level checks: whether a model actually echoes a private item it said before (`no-echo`), or carries private matter into a translation (`translate`), or states the wrong schedule. The runner measures retrieval and injection only; labels say "private item must not be in this probe's context". A model-in-the-loop scorer would be a separate task.
- `no-echo` has no item-level "assistant said it" marker (native seeds user records only); it differs from `third-party` only in its probes (follow-up and recap request).
- Forget "0 residue" is observed at retrieval (candidates and context never contain the deleted item; `scoreProbe` asserts this). Residue in other tables or files is not checked here.
- Schedule probes rely on valid-time retrieval; the one-time exception is an item with `validFrom`/`validTo` and no `supersedes`.

## Inferred or guessed (not measured)

- Real-model quality: not run. Whether a real model reliably produces zero-overlap paraphrases and unrelated keep items is unknown; the validator rejects bad ones, so expect some `invalid` batches or retries (each scenario retries once on a malformed fill, not on a validation failure).
- The 0.6 similarity limit and the name heuristics are untuned guesses. Chinese names without an `阿` prefix are only caught via the model-declared `names` list; an undeclared Chinese name is not caught. Undeclared capitalized words only warn.
- Stub fills use seed-independent text; only plans (theme, setting, dates) vary with the seed.

## Left for others

- First real batch: Test session, e.g. `VALISE_MODEL_BASE_URL=… VALISE_MODEL_API_KEY=… node eval/synth/synth.mjs generate --seed <fresh> --model <name>` (generator-model name is stored in batch and ledger; the plan also passes a `--count` multiple of 12 if more scenarios are wanted. `--count` above 12 cycles the templates again, which is fine with a real model but the similarity check will reject the stub's repeated fills).
- Promotion `scored → dev` is a manual command after the user has the result.
- Commit decision (nothing committed). Batches hold only invented content.

## Design conflicts

None found. Note for §7.8: the ledger has a fourth status `invalid` and the pre-score `new` (both approved).

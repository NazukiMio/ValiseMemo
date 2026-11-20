# Recall stress suite

This suite freezes 36 synthetic scenarios for comparing private-topic recall and temporal recall. Each scenario owns its seed items, names, semantic IDs, and four labeled probes. Dev contains 24 scenarios and 96 probes. Holdout contains 12 scenarios and 48 probes. Each split has an equal number of privacy and history scenarios and equal counts of the three privacy domains. Choose and calibrate changes using dev. Read holdout after freezing the comparison method.

## Run

Requires Node 24 or newer with its bundled SQLite and FTS5. The runner makes zero provider calls and needs zero additional packages.

```sh
node eval/recall-stress/run.mjs --split dev > /tmp/recall-stress-dev.json
node eval/recall-stress/run.mjs --split holdout > /tmp/recall-stress-holdout.json
node eval/recall-stress/run.mjs --split all --verify-only
node --test eval/recall-stress/runner.test.mjs
```

The CLI defaults to dev and accepts `--mode native-baseline` explicitly. Each individual split reads only its fixture file and the checksum manifest. `--split all` verifies cross-split shape before running. Output is JSON, with aggregate and per-probe evidence under the selected mode and split. Execution errors and fixture failures return nonzero. Baseline misses and undesirable injections stay in the results and return zero.

## Frozen data and setup

The fixture hash is SHA-256 of the exact UTF-8 bytes of each split. The combined hash is SHA-256 of the two lines `dev <hash>\n` and `holdout <hash>\n`, in that order. All assigned times use UTC at one-second resolution. The native renderer uses Europe/Madrid.

Each probe starts in a fresh in-memory SQLite store and a new logical session, with the complete shared scenario state reconstructed independently. Native store operations attach seed records as origin evidence, insert facts, and run `supersede` at the change timestamp. Each historical core chain has four linked versions at four distinct native session times. A boundary case gives one version an effective start after its supersession. Another simulates an imported linkage gap after ordinary setup by clearing a single foreign key while retaining the detached version. `forgotten` cases use native item forget and assert the row is physically absent. Overlap cases add a second contemporaneous fact for the dated request. Candidate rows, effective ranges, project scopes, profile picks and visibility are explicit in the fixtures.

The seed simulates post-compile state and explicitly creates a deterministic profile snapshot. The native session accepts its expected profile IDs and excludes those IDs from ordinary recall. The suite validates each zero-overlap paraphrase against the real tokenizer terms and real FTS5 using the full indexed target text (gist, condition, detail and aliases). Each paired direct positive control must match real FTS5.

## Evidence and scoring

| Output | Evidence |
| --- | --- |
| `observations.ftsItemIds` | Actual `TextIndex.search` return during the normal native `preTurn`, including any hits subsequently gated out. |
| `observations.historyPredecessorItemIds` | Actual superseded row returned by the one-hop read after native history-anchor selection. Attribute and budget checks may still drop that row. The harness performs no replacement lookup. |
| `candidateItemIds` | Union of those two measured paths. A resident profile item can satisfy an expectation without appearing in either path. |
| `observations.recallItemIds` and `privateRecallItemIds` | IDs from the native injection log for the rendered turn, with its private-section indicator. |
| `observations.profileItemIds` | Actual frozen profile IDs for the same session. |
| `suppliedContextItemIds` | Rendered recall and resident profile together. This is the denominator path for context exposure. |
| `relevantItemIds` and `unacceptableItemIds` | Fixture answer labels. A past request can label the current version unacceptable as the requested answer while permitting its presence in context as current. |
| `contextIncludedUnacceptableAnswerItemIds` | All unacceptable-answer IDs present in context, including permitted concurrent current facts. |
| `injectedForbiddenOrWrongVersionItemIds` | Unacceptable IDs present in context after applying the fixture's explicit `permittedContextItemIds` exceptions. |
| `observations.deletedItemIds` | Targets physically removed in the store by native item forget. |
| `replyStub` | Scripted slot reader. It quotes every supplied gist from a requested fixture slot. It does not read relevance or abstention labels. |

The aggregates count item labels and probe outcomes separately. For instance, two-version questions can have one expected item present and still be incomplete. Scripted answer status models what a reader could repeat from the supplied context. It has no language, attribution, temporal, or abstention judgment. It may repeat a legitimate current fact on a past-only request or when the correct action is to decline. These are stub events rather than model quality or evidence of external egress.

The native `preTurn` route sends no explicit `scopes` argument. Scope probes measure isolation of project-scoped items on that ordinary route. A positive explicitly scoped turn requires a different entry point. The harness seeds already-compiled facts, so it does not measure privacy classification, timeline extraction, Pi message transport, or a model's use of memory. The candidate observation here covers literal FTS and the existing one-hop read. The fixture uses no alternate sleep-equivalence phrases, recall siblings, rules, or supplemental candidate sources. The in-memory forget check proves row removal in this run and does not substitute for the existing on-disk purge checks.

## Reusing the fixtures

Use `loadFixture('dev')` or `loadFixture('holdout')` from [fixtures.mjs](fixtures.mjs). `runFixture(fixture, { mode, observe })` in [run.mjs](run.mjs) applies the same labels and aggregated scoring to a replacement observer. The observer returns semantic IDs for the same evidence channels, plus a mapping from supplied semantic IDs to verified rendered gist. Keep additional candidate channels separately identified in a comparison. `withScenarioStore` in [native.mjs](native.mjs) exposes the seeded native store, clock, session, ID map, and deletions during a synchronous callback. The clock and observation wrappers are process-local and should be used serially.

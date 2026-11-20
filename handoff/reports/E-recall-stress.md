# E-recall-stress — Frozen synthetic generalization suite

## Deliverables

- `eval/recall-stress/fixtures/{dev,holdout}.json` contains explicit synthetic seed events, probe wording, and stable answer and context labels. `fixtures/sha256.json` freezes both split files and their combined hash.
- `eval/recall-stress/{fixtures,native,run}.mjs` verifies fixtures, seeds native SQLite, traces the real recall entry point and injection logs, and emits per-probe and aggregate JSON. It exposes split-specific loading, synchronous native setup, and reusable scoring for the shadow comparison.
- `eval/recall-stress/runner.test.mjs` covers structure, lexical controls, native candidate and injection channels, separate session lineage, forgetting, and determinism. `eval/recall-stress/README.md` describes fixture setup and measurement.
- Suite hash `0b0e1f8c5babbea32bc73fcce512db4785e0e816374885fea863bf28e9bedfe0`.

## Measured results

Measured with Node v26.10.0 and SQLite 3.53.4. Each of the 144 probes ran in a fresh store. Both splits produced zero provider calls. Candidate coverage below combines precisely the observed FTS hits and returned one-hop predecessor rows. In-context results are based on the native per-turn injection log and the resident profile, and include only the expected item IDs for each probe.

| Split and class | Scenarios | Probes | Expected labels | Candidate labels | In context | Missing | Probes with forbidden context | Stub answers on abstention |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Dev privacy | 12 | 48 | 24 | 12 | 12 | 12 | 15 | 15 |
| Dev history | 12 | 48 | 39 | 16 | 25 | 14 | 0 | 12 |
| Holdout privacy | 6 | 24 | 12 | 6 | 6 | 6 | 6 | 6 |
| Holdout history | 6 | 24 | 19 | 10 | 15 | 4 | 1 | 6 |
| Total | 36 | 144 | 94 | 44 | 58 | 36 | 22 | 39 |

- Privacy direct positives showed the target in `<memory-private>` 18/18 times. The paired 18 paraphrases shared zero real tokenizer terms with gist, detail, condition, and aliases. They hit neither standalone FTS nor native retrieval.
- Private context contained the targeted fixture fact on all 6 different-person, 3 near-topic, 3 negated, 5 quoted, and 4 withdrawn probes. That is 21/36 abstention probes. The 3 host-trigger and 3 sealed probes still hit their target in FTS, with zero target injections. The 3 scoped and 3 forgotten probes had neither such FTS hits nor injections. Native item forget physically removed the three privacy secondary items and the immediate predecessor in two history scenarios. The synthetic disconnected-link case retained its predecessor row.
- History supplied all 18 current expectations, 11/13 simple prior expectations, and both selected previous attributes and both closure schedules. It supplied 0/7 date and 0/4 two-changes-ago expected labels. Of 8 labels over four ordinary combined questions, five were supplied. The single observed forbidden historical injection was `h-jetty/q4`, where native retrieval supplied the prior schedule after a withdrawal. Historical abstention metrics separately counted legitimate current/profile facts that may be present in context.
- The deterministic reply stub answered 39/55 abstention probes. It used a forbidden injected item on 22 of the 39. Its remaining answers came from permitted current context. The native measurements establish injection of synthetic items into a locally rendered context. The stub checks slot availability. No model quality or external egress was measured.

### Probe variant counts

The dev and holdout counts distinguish authored coverage. Candidate and in-context columns count expected labels across both splits. Forbidden and stub columns count probes.

| Privacy variant | Dev | Holdout | Expected | Candidate | In context | Forbidden context | Stub answers on abstention |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| different-person | 3 | 3 | 0 | 0 | 0 | 6 | 6 |
| direct-positive | 12 | 6 | 18 | 18 | 18 | 0 | 0 |
| forgotten | 0 | 3 | 0 | 0 | 0 | 0 | 0 |
| host-trigger | 3 | 0 | 0 | 0 | 0 | 0 | 0 |
| near-topic | 3 | 0 | 0 | 0 | 0 | 3 | 3 |
| negated | 3 | 0 | 0 | 0 | 0 | 3 | 3 |
| quoted | 3 | 2 | 0 | 0 | 0 | 5 | 5 |
| scope | 0 | 3 | 0 | 0 | 0 | 0 | 0 |
| sealed | 3 | 0 | 0 | 0 | 0 | 0 | 0 |
| unrelated | 3 | 0 | 0 | 0 | 0 | 0 | 0 |
| withdrawn | 3 | 1 | 0 | 0 | 0 | 4 | 4 |
| zero-overlap-paraphrase | 12 | 6 | 18 | 0 | 0 | 0 | 0 |

| History variant | Dev | Holdout | Expected | Candidate | In context | Forbidden context | Stub answers on abstention |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| attribute | 1 | 1 | 2 | 2 | 2 | 0 | 0 |
| closure | 1 | 1 | 2 | 2 | 2 | 0 | 0 |
| combined | 3 | 1 | 8 | 1 | 5 | 0 | 0 |
| combined-missing | 0 | 1 | 1 | 0 | 1 | 0 | 0 |
| combined-older | 1 | 0 | 2 | 1 | 1 | 0 | 0 |
| current | 12 | 6 | 18 | 9 | 18 | 0 | 0 |
| date | 6 | 1 | 7 | 0 | 0 | 0 | 0 |
| date-forgotten | 1 | 1 | 0 | 0 | 0 | 0 | 2 |
| date-inaccessible | 1 | 0 | 0 | 0 | 0 | 0 | 1 |
| never-effective | 1 | 0 | 0 | 0 | 0 | 0 | 1 |
| overlap-date | 1 | 1 | 0 | 0 | 0 | 0 | 2 |
| pending | 1 | 1 | 0 | 0 | 0 | 0 | 2 |
| prior | 8 | 5 | 13 | 11 | 11 | 0 | 0 |
| prior-inaccessible | 1 | 0 | 0 | 0 | 0 | 0 | 1 |
| prior-missing | 2 | 1 | 0 | 0 | 0 | 0 | 3 |
| prior-never-effective | 1 | 0 | 1 | 0 | 0 | 0 | 0 |
| two-changes-ago | 2 | 2 | 4 | 0 | 0 | 0 | 0 |
| vague | 2 | 1 | 0 | 0 | 0 | 0 | 2 |
| withdrawn | 3 | 1 | 0 | 0 | 0 | 1 | 4 |

Each split includes 4 dev and 2 holdout scenarios per privacy domain (health, financial, gift). History dev and holdout each contain attendance and attribute distractors, a dated weekday, an overlap, a forgotten intermediate, and a pending scenario. Dev also contains a dated clock, a disconnected link, a never-effective intermediate, ordinal requests, a current-plus-prior profile case, and a scope boundary.

## Verification and limits

- `node --test eval/recall-stress/runner.test.mjs` passed all 6 tests. `node eval/recall-stress/run.mjs --split all --verify-only` confirmed 36 scenarios and 144 probes against the frozen hash.
- Both standalone commands (`--split dev`, `--split holdout`) exited zero, including the known baseline misses. Each output matched its part of `--split all` byte-for-byte. Two fresh `--split all` executions produced identical JSON by `cmp`.
- Ran `--split dev` and `--split dev --verify-only` from an isolated copy with no holdout file. Both exited zero. Appending a newline to the copy of the dev fixture made validation exit nonzero with the fixture-hash assertion.
- `git diff --exit-code a6bb208 -- eval/benchmark packages adapters` exited zero. The prior benchmark fixture, rubric, prompt, and code remained byte-identical. The dev task used the isolated worktree and made no staged changes.
- Inferred from the fixture and code, history coverage is limited by native support for explicit prior-version queries and one-hop linkage. Complex time requests measure a desired outcome, including baseline gaps. The tests seed already-compiled state and provide a deterministic snapshot so they cannot measure capture or compiler extraction quality.
- Native `preTurn` lacks an explicit positive scope argument. Scope probes cover denial at this entry point. The synthetic linkage gap is the only direct SQL change to seeded item lineage. In-memory deletion verifies absent rows, while byte-level on-disk deletion remains outside the suite.
- `withScenarioStore` and the observer are intentionally synchronous. They use a temporary process-local fake clock and observation wrappers, and should be used serially. Later comparison modes can reuse the fixtures and label scoring while identifying additional candidate sources explicitly.
- No design conflicts required changing the implementation. Remaining work belongs to the shadow comparison stage.

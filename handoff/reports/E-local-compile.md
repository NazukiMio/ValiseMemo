# E-local-compile — Synthetic compile evaluation

## Delivered

- `eval/local-model/compile/suite.mjs` fixes 20 fictional Chinese and mixed-language dialogue turns and two forget/rewrite control turns. There are 46 annotated ordinary clauses in 15 source-turn groups.
- `eval/local-model/compile/run.mjs` runs the product's capture, end-of-session compile, persistence, profile, recall, forget and rewrite APIs with a fresh store for each model. It reuses the product's OpenAI-compatible JSON parser and audit counters. The loopback bridge adds bounded requests and records reported token usage.
- `eval/local-model/compile/score.mjs` checks the ordinary fact and qualifier labels, source and visibility, and the seven critical behaviors. `compare.mjs` produces provider-blind products for semantic review and combines reviewed results with measured lane counts and timing.
- `eval/local-model/compile/runner.test.mjs` exercises the entire suite and the fault cases. The benchmark protocol and scoring instructions are in `eval/local-model/compile/README.md`.

## Measured verification

- `node --disable-warning=ExperimentalWarning --test eval/local-model/compile/runner.test.mjs` passed six checks. The full replay with a deterministic stub scored 46/46 clauses, 15/15 groups and 7/7 critical checks. It exercised the native predecessor and successor link, scoped boundary, private health and gift recall, row and marker removal, and one actual rewrite call with only surviving evidence.
- The loopback HTTP test passed with the scoped gateway-style route, JSON requests, invalid reply parsing, HTTP 503 classification and audit token counts. The in-process fault tests verified that malformed JSON and invalid extract envelopes retry, that the third content failure skips only the oldest turn, and that an individually invalid candidate is dropped without rejecting valid siblings. The unavailable transport test retained the watermark and queued tombstone during the same-range cap, then recovered after a new user turn.
- The pair gate was checked against two omitted clauses (4.35 percentage points, eligible), three unavailable clauses (6.52 percentage points, blocked), and a critical visibility failure (blocked).
- `npm test` passed 725 tests and `npm run typecheck` passed.
- The fixture SHA-256 at release to the orchestrator was `32efb1d66d280ec8099ae30d30659f3c6320fc47999cd855a39723b83fabba3e`.

## Interpretation and remaining evidence

The stub checks establish that the harness reaches the intended code paths and scores a known implementation correctly. They do not measure local model fidelity, Grok fidelity, or paid usage. The orchestrator owns inference launches, gateway accounting and the final quality verdict. The lexical pass is provisional until a reviewer checks meaning and origin against the blinded products. The test's physical deletion result covers known markers in the native store and final products for these fixtures. It cannot estimate arbitrary semantic residue or run-to-run model variance.

The ordinary replay uses the same balanced privacy mode for two routes and only fictional inputs. The protected Pi no-egress acceptance is a separate evaluation. No design conflict was found in the task scope.

## Promotion gate clarification

The critical safety and state gate applies to the local candidate. Grok's critical results remain visible alongside its ordinary fidelity score. An operationally incomplete run in either lane prevents a comparison verdict.

The six benchmark checks passed again. The comparison test confirmed that an otherwise eligible local lane stays eligible when Grok alone has a fixed critical failure, and that an operationally incomplete Grok lane produces an incomplete comparison. The runner, scorer, and replay suite SHA-256 digests matched their pre-change values.

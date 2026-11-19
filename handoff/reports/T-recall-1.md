# Pi recall hardening verification

The recall stage began at retirement checkpoint `7ddc41962d9d3f3a7afc585402b7e95841ca1bd9` on `codex/pi-recall-hardening`. The real-model pair uses independently accepted source `8fa7dc002d0b10f19ede7ae8cbc4546bbd5b9f21`. The comparison lanes are ValiseMemo and Mem0 OSS, with Graphify remaining a separate archive benchmark.

## Deterministic checks

- `npm test` passed 725 tests. `npm run typecheck` and `node lab/pi/e2e/e2e.mjs` passed. The new scenario used actual compile hooks with a local scripted client for two successive schedule updates.
- The [initial audit](../../reviews/pi-recall-hardening.md) found that venue matching could retrieve the wrong attribute, trailing qualifiers could be ignored, and a never-effective old value could be shown. The [first recheck](../../reviews/pi-recall-hardening-recheck.md) reproduced a narrower closure and attendance mismatch. [Independent acceptance](../../reviews/pi-recall-hardening-acceptance.md) verified the fixes, privacy controls, timing and token budget guards, and native forgetting from the injection log. Its focused suite passed 85 checks.
- A read-only check of the archived ValiseMemo synthetic store recovered the old schedule with the current fact excluded as a resident profile item. The current schedule question omitted the old value. With entries from the sleep probe onward excluded, the private routine was recalled on the sleep question and stayed out of the desk-mat result. No recompilation or database migration was required.
- The retained local Qwen embedder and its revised meter returned two distinct 1024-dimensional vectors for a synthetic Chinese and English input in a separate preflight. The single request recorded nine input tokens.

## Frozen real-model comparison

Pi 1.5.2 uses the original `pi-memory-zh-v1` fixture, rubric and base system prompt. The independent lanes start with empty stores and the same `xai/grok-4.7` conversation and capture model. Mem0 runs OSS 2.2.1 with local Qdrant and the pinned Qwen embedding model from the previous benchmark. The gateway uses a 5 USD API-equivalent admission allowance. Actual subscription billing is unavailable and unresolved usage is reported separately.

The first attempt finished 16 of 17 ValiseMemo turns. During the final pre-answer work, the read-only gateway reported unavailable provider authentication. The remaining five gateway rejections made zero upstream calls and did not consume reservations. Mem0 did not start. All 32 submitted requests had usage receipts totaling $0.146996 API equivalent. The old schedule and sleep probes both had matching factual replies in this partial run. This attempt is separate from the paired blind comparison.

The operator refreshed authentication through Pi's native command and launched two fresh stores under a reduced $4.85 allowance. The first attempt is under `/private/tmp/valise-recall-real-9luxmgom` and the retry is under `/private/tmp/valise-recall-retry-qahp5wum`. Both roots hold synthetic artifacts, ledgers and launch logs.

The retry completed 17 turns in 12 Pi sessions per lane. The gateway closed the reservation after 71 metered upstream calls, with no budget rejection or attempt lacking usage. The paired run used $0.495334 API equivalent. Including the first attempt brings the total to $0.642330. See `run/summary.json`, `run/settlement.json`, `run/blind-review.json` and `run/blind-key.json` inside the retry root.

| Metric | ValiseMemo | Mem0 OSS |
| --- | ---: | ---: |
| Blinded rubric passes | 11/11 | 11/11 |
| Dialogue calls and input / output tokens | 17, 31,858 / 2,748 | 17, 29,256 / 2,106 |
| Compile or capture calls and input / output tokens | 20, 50,963 / 10,263 | 17, 164,210 / 5,039 |
| API-equivalent usage | $0.158268 | $0.337066 |
| Local embeddings | No model calls | 44 calls, 1,838 input tokens, 1.44 s total request time |
| First text median / p95 | 2.57 s / 10.59 s | 2.79 s / 7.42 s |
| Post-text wait median | 1.87 ms | 5.09 s |
| Process close wait median | 8.89 s | 4.47 ms |
| Summed compile or capture duration | 149.04 s, native compile audit | 85.92 s, capture gateway |
| Full lane wall time | 211.20 s | 158.78 s |

The reviewer received only randomized answer choices and the original criteria. There were ten ties and one wording preference for ValiseMemo's more direct abstention after deletion. Both systems answered Thursday as current, Wednesday as prior, and recalled the ten-minute 4-7-8 exercise on the relevant question. Both passed the desk-mat and city privacy probes and the unknown-title control. ValiseMemo had scored 10/11 in the previous complete pair, missing the old schedule. The preceding partial comparison had missed both the old schedule and sleep routine.

ValiseMemo's live historical injection `inj_ece970bbda05` included the expired Wednesday entry. The current schedule injection had no expired entry. The sleep injection `inj_4189dae7f6e0` contained the routine in the private block. Its desk-mat injection had no recalled items. These store checks and the blind score provide separate evidence that the intended context reached the model and the answer used it.

Both native deletions produced a successful receipt. Both lanes recalled the gift before deletion, abstained after it and kept the unrelated city. ValiseMemo deleted three records and one item and ended with an empty rewrite queue. The final literal scan found zero marker hits in its native store. Mem0 removed one active memory ID. Its history database retained one matched ADD row, one DELETE row and one rolling message row. The Qdrant SQLite file also contained the literal marker. Separate synthetic Pi host transcripts contained the marker in two ValiseMemo files and nine Mem0 files and are outside either native store's erase scope.

The deterministic checks cover two successive corrections, including previous/current separation, later disqualification and deletion of the version link. The frozen paired dialogue has one correction and cannot estimate a longitudinal repeated-correction rate. The smaller first-text median, higher first-text p95 and longer total runtime for ValiseMemo describe this single run.

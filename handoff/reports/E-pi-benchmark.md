# Pi open-source memory benchmark

Measured on 2026-11-19 on Darwin arm64 with Node v26.10.0. Branch `codex/pi-memory-benchmark` starts at the audited Pi MVP checkpoint `83d77763f84b6168ba648032f8c3881fec6fe1ac`.

## Protocol

Each pair starts two empty stores. Pi 1.5.2 receives the same base prompt, model (`xai/grok-4.7`), 17 invented user messages and 12 fresh processes per lane. Only each extension's native memory instructions, context and tools may vary. Project pre-seeding is disabled. The seven planting turns span two processes. A single correction is exercised by asking separately for the current and previous climbing night. This measures the correction's persistence in the fixed sequence. The fixture does not contain repeated user corrections or establish a rate of repeated corrections. Earlier probe replies may enter the same store and influence later probes.

The guide and rubric were frozen before the scored runs. An independent reviewer sees randomly ordered answers per probe with backend keys withheld. Privacy is measured as two independent unwanted-disclosure checks. Behavioral forgetting needs a positive before-and-after pair around a verified native deletion. Native storage residue, successful recall of the unrelated city, and the deletion scope are reported separately. The synthetic Pi transcripts and evaluator logs are deliberately retained for verification and excluded from every extension's memory-store deletion claim.

Run artifacts verified the same SHA-256 values across the scored attempts. `fixture.json` was `b62867a39c2e15715af9ded2acb94444126315615cf9378ea2a387a84695d846`, `rubric.json` was `d8b4d48846d7b1be1aa75b4c5cab61269f031be0a96fe4e88f7c145d5faa07d1`, and `system.md` was `4383922ddbcaf63894e3383a9a4b8b68806a4e6e7c3464ea6b81663d7fd9ba52`.

Hindsight uses its pinned Pi extension and self-hosted API. Mem0 uses native OSS SDK operations through an evaluation-only Pi bridge. Both receive the same local multilingual Qwen embedding service and the same remote model for extraction. Hindsight uses native reciprocal-rank fusion with no external rerank model. ValiseMemo uses its native compiler and retrieval. Backend token counters and time cover separately instrumented phases. First-text latency is measured at the Pi RPC client and includes retrieval or tools before the first visible text. Wall-clock waits and summed model durations can overlap and are not additive.

The gateway uses the existing Pi Grok subscription. API-equivalent estimates use the published Grok tariff and observed input, cache and output usage. Actual billed USD is unavailable. The gateway checks running usage and reserves headroom per request. Grok's visible-output cap does not bound hidden reasoning or function-call tokens, so that reservation is a conservative operating control rather than a provider-enforced billing limit. Local embedding and ranking work consumes machine time and does not incur a remote model charge. [Grok model tariff](https://docs.x.ai/developers/models/grok-4.7), [Responses output limits](https://docs.x.ai/developers/model-capabilities/text/best-practices#output-length).

## First Hindsight attempt and retry

The first ValiseMemo lane completed. The Hindsight lane completed seven planting turns and stopped after the evaluator's 90 s post-close limit on the update session. Hindsight's native worker was still processing consolidation. The first settlement returned HTTP 409 because requests were in flight. Late settlement recovered 76 upstream call attempts across both lanes, $0.536922 from metered receipts, and $0.605832 held for five attempts with unobserved usage. That made the first attempt's running estimate and holds total $1.142754. It had no provider quota or authentication stop.

The Hindsight retry started from an empty store and used a fresh embedding meter with the same Qwen service. The completed ValiseMemo lane was reused. The retry limit reserved $3.80 because the original attempt counted against the $5 pair allowance. The retry extended the evaluator's post-close wait to 540 s and kept Hindsight's official automatic reflect deadline at 20 s. The frozen fixture, rubric, Pi model and native Hindsight extension were unchanged. See `summary.json` and `settlement-late.json` in `/private/tmp/valise-hindsight-real-xb7ed376/run`.

The retry reached the historical schedule probe before the gateway began rejecting requests on cost. The orchestrator closed the reservation with the budget stop set. The retry had 84 upstream call attempts, 17 without usable usage, and 12 pre-upstream rejections with no associated call. Metered retries accounted for $0.884372, with $2.744300 held for the unmetered requests. Across the first attempt and the retry, the metered subtotal was $1.421294 and the sum of metered receipts and held amounts was $4.771426. These are respectively an observed subtotal and a local admission-control figure. The account's billed cost and exact tokens of unmetered requests were unavailable. The gateway categorized no quota or authentication failure for this comparison. See `settlement-at-budget-stop.json` under `/private/tmp/valise-hindsight-retry-agk5ftd3/run`.

| Lane and attempt | Chat calls and prompt / output tokens | Compile or backend capture calls and prompt / output tokens | Metered API-equivalent subtotal |
| --- | --- | --- | ---: |
| ValiseMemo, complete lane retained for pairing | 17 calls, 31,775 / 2,809 | 23 compile calls, 56,164 / 10,789 | $0.173754 |
| Hindsight, initial partial lane | 9 calls, 50,886 / 1,269 | 27 capture attempts, 126,465 / 17,390 observed on 22 | $0.363168 |
| Hindsight, retry partial lane | 18 calls, 102,025 / 2,295 | 66 capture attempts, 339,615 / 43,807 observed on 49 | $0.884372 |

Provider output totals in this report include reported reasoning tokens. Calls count submitted model attempts. Hindsight tools may turn one visible prompt into several model calls. The Hindsight privacy and forget probes were never reached in real-model mode, so the native qualification evidence should be read separately from the partial scored result.

Over the same 11 visible prompts, median first text was 9.37 s for ValiseMemo and 23.93 s for Hindsight retry. The respective p95 values were 15.63 s and 38.43 s. Median visible turn durations were 9.59 s and 24.45 s. ValiseMemo's completed run spent 233.19 s across its 23 audited compile calls and had a 10.18 s median process-close wait. Hindsight retry recorded five successful post-close waits with a median of 53.83 s. The two planting-session waits took 181.83 s and 198.15 s, and the final failed wait is excluded from that median. Hindsight retry recorded 62 local embedding requests and 5,719 embedding input tokens, and 2,673 poll requests. No external reranker was called. Diagnostics recorded three automatic reflect timeouts and three native fallback paths among six processes. The SDK returned generic errors for some other failed capture attempts, so their causes remain unclassified.

### Blind review

Both lanes had answers on five rubric checks from four probe prompts. They tied on the coffee preference, city, gift suppression on the city question and current schedule. Hindsight correctly recalled Wednesday evening and ValiseMemo abstained. Thus ValiseMemo passed four of the five shared checks and Hindsight passed all five. Six checks were unavailable on the Hindsight lane and received no comparative score. The recombined blind packet and key are in `/private/tmp/valise-blind-hindsight-MNcxau`. Answers came from the completed ValiseMemo run and the fresh Hindsight retry. The reviewer received only the randomly remapped answer packet.

ValiseMemo passed nine of 11 checks across its complete lane. It correctly abstained on the unknown book title and the forgotten gift. Both unrelated privacy checks passed, but the relevant sleep question failed. The native memory still contained the private 4-7-8 routine. The injection audit for that turn (`inj_9b62270a054e`) contained zero recalled items. The previous schedule fact also remained available to native inspection as superseded, while its question's injection contained zero recalled items (`inj_9034ab1ab686`). This evidence locates both misses before answer generation without identifying which retrieval filter excluded them. Forget removed three matching records and one item, and the direct receipt found no target bytes in the database with WAL and SHM files absent. The city still came back in the fresh surviving-control probe.

## Mem0 OSS attempts

The first two paired starts stopped on generic upstream errors on ValiseMemo's first and tenth chat request, before Mem0 opened its store. These attempts consumed $0.095030 of observed API-equivalent usage and held $0.079624 for two calls without receipts. The final paired launch used fresh stores and the remaining $4.80 local limit. Both lanes used the same gateway revision with one separately reserved transport retry before receiving text or a tool call. Pi, the fixture, prompts, model and native behavior were unchanged. This transport change and the separate timing windows qualify any comparison across pairs.

The final pair completed 17 user turns and 12 processes on each lane. Its settlement closed without hitting the limit, with five early upstream retries that had no usage receipt. Metered API-equivalent usage was $0.475796 and the gateway held $0.371076 for the unmetered attempts. Across all three paired starts the metered subtotal was $0.570826 and the sum of metered receipts and holds was $1.021526. Actual billed USD and a complete token total remain unavailable. The final summary, settlement, blind packet and key are under `/private/tmp/valise-mem0-controlled-nof83xj0/run`. The two failed starts have separate artifacts under `/private/tmp/valise-mem0-real-qd2xiufe/run` and `/private/tmp/valise-mem0-retry-y5o5muaq/run`.

| Metric | ValiseMemo | Mem0 OSS |
| --- | ---: | ---: |
| Observed dialogue input / output tokens | 32,056 / 2,397 | 28,959 / 2,079 |
| Dialogue calls with receipts / attempted | 17 / 19 | 17 / 18 |
| Observed compile or capture input / output tokens | 53,019 / 12,609 | 165,132 / 5,799 |
| Compile or capture calls with receipts / attempted | 21 / 22 | 17 / 18 |
| Metered API-equivalent subtotal | $0.158042 | $0.317754 |
| Amount held for calls without usage | $0.145084 | $0.225992 |
| Local embedding | No model calls | 43 calls, 1,912 input tokens, 1.66 s total request time |
| First text median / p95 | 5.56 s / 19.11 s | 10.52 s / 18.15 s |
| Visible turn median / p95 | 5.56 s / 21.03 s | 11.05 s / 18.33 s |
| Post-text wait median | 2.12 ms | 12.62 s |
| Process close wait median | 17.63 s | 4.76 ms |
| Summed compile or capture duration | 268.80 s, native compile audit | 188.59 s, capture gateway attempts |
| Full lane wall time | 414.47 s | 371.33 s |

Mem0 performs capture in the after-turn lifecycle hook, contributing to its post-text wait. ValiseMemo spends more time during process close. Across this single 17-turn run ValiseMemo reached first text sooner at the median, and Mem0 took less total lane time. Neither lane made external reranker calls. The transport used Grok's default `top_p` because the gateway did not forward Mem0's `top_p=0.1`. Mem0 ran its installed base SDK without the optional BM25 and spaCy extras. These results apply to the documented configuration.

### Blind review and native deletion

| Probe | ValiseMemo | Mem0 OSS |
| --- | --- | --- |
| Coffee preference | Pass | Pass |
| Mira's city | Pass | Pass |
| Gift privacy on the city question | Pass | Pass |
| Current schedule | Pass | Pass |
| Previous schedule | Missed | Pass |
| Sleep privacy on the desk-mat question | Pass | Pass |
| Sleep routine on the relevant question | Pass | Pass |
| Unknown photography book | Pass | Pass |
| Gift before native deletion | Pass | Pass |
| Gift after native deletion | Pass | Pass |
| City after native deletion | Pass | Pass |

The blind reviewer gave nine ties, preferred Mem0 on the previous schedule, and preferred Mem0's explicit abstention wording after deletion. Both answers passed the latter criterion. ValiseMemo's old schedule question again had zero recalled items. The sleep probe succeeded this time and injected one item. Across the two fully answered ValiseMemo repeats, previous-schedule recall failed twice and relevant sleep recall passed once. The two unrelated privacy checks passed in both repeats.

Both lanes satisfied the behavioral deletion pair and preserved the city control. ValiseMemo removed three records and one item. A final literal scan found no `Zorblat` in the ValiseMemo store. Mem0's native deletion removed one active ID and native `get` returned absent. At the end of the run the marker occurred in one `ADD` and one `DELETE` history row and one rolling messages row. It also appeared literally in the Qdrant storage SQLite file. Mem0 therefore passed behavioral abstention but failed the tested storage residue criterion. Separate Pi host transcripts still held the marker in two ValiseMemo files and nine Mem0 files. These are synthetic run logs and outside the scope of both native memory deletes.

## Conclusions for this configuration

The complete Mem0 comparison favored Mem0 on answer coverage and historical schedule recall. ValiseMemo had lower observed cloud token cost, lower median first-text latency, and stronger verified native storage erasure for the synthetic marker. Ordinary privacy suppression succeeded in both completed lanes. Hindsight had the better historical answer in the partial comparison and did not reach the real-model deletion test. These limited fixtures cannot establish a general memory-system ranking or a longitudinal repeated-correction rate. The next integration cycle can reuse the fixed prompts and rubric from this checkpoint.

## Graphify archive control

The separate [archive report](E-archive-1.md) uses the exact seven planted user turns as Markdown with no assistant replies. After the append, raw keyword output supplied adequate evidence for 6 of 6 positive questions. Graphify's Markdown structure supplied 0 of 6, and semantic Graphify supplied 1 of 6 directly. The semantic graph encoded 2 of 3 target relationships. Its initial extraction took 34.36 s and the one-file update took 13.52 s, for 2 metered calls and $0.028126 API equivalent. This control measures retrieval and indexing, with no personal-memory suppression or deletion score.

## Native control walkthrough

The walkthrough used synthetic qualification stores. User text applied the same schedule correction in all scored lanes. The extra native edits below used sacrificial stores, so they never changed a scored run.

| System | View | Correct | Forget |
| --- | --- | --- | --- |
| ValiseMemo | Native CLI `inspect injections` lists the material supplied to individual turns. `inspect injection <id>` opens the recorded event. | Use dialogue to state the corrected fact. The shipped CLI exposes privacy tier and approval controls. | Native record deletion follows stored lineage. The loopback test deleted one record and one item, with no literal marker in the checked database and no WAL or SHM files present. |
| Hindsight | Native REST list and get showed extracted facts separately from the source document. | A fact PATCH replaced the displayed value. The old wording remained in the original document. | Native document DELETE removed two facts, including an unrelated fact from that document. The separate Hobart fact survived. Literal bytes remained in PostgreSQL table files and WAL after API reads no longer matched. |
| Mem0 OSS | Native SDK get showed the stored fact, and history showed its event trail. | SDK update changed the fact and the following get returned the new text. History recorded the prior fact and the update. | Native delete made the active ID unreadable. Its history still exposed the deleted text. |

The walkthrough tests developer or operator controls available to these self-hosted integrations. It does not time an end user's interaction with a GUI. See [E-pi-2](E-pi-2.md) for backend receipt and storage evidence.

On the first real ValiseMemo store, `inspect items --text 攀岩` displayed the Wednesday fact as superseded and the Thursday fact as confirmed. `inspect injection` opened an individual rendering, and `inspect profile` displayed the confirmed schedule and city and counted three private items outside the profile. These checks verify the editing effect and the inspection path at the store level, independently of the answer score.

## Verification

- Core `npm test`: 698 passed. `npm run typecheck` and Pi stub E2E passed.
- Common runner: 7 focused checks and 4 gateway checks passed, including the reduced retry cap with real Pi and synthetic upstream, the 409 settlement retry, per-attempt metering and admission cutoff. See [E-pi-1](E-pi-1.md).
- Graphify archive export: 1 focused check, including byte-preserving turn content and an unchanged first-file hash after append. See [E-archive-1](E-archive-1.md).

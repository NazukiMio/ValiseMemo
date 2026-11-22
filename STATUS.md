# Status

Maintained by the orchestrator session. Last updated: 2026-11-21.

**Handoff:** start with the [Hermes reliability handoff](handoff/hermes-reliability-handoff.md). [The earlier handoff](handoff/orchestrator-handoff.md) explains the history through Grok Run 9. `MORNING.md` predates that handoff.

## Public benchmark rotation (started 2026-11-21)

Branch `codex/public-benchmark` from `f9a3145` (the Hermes stages, committed 2026-11-21). Rules in `docs/07_evaluation.md` §7.8: fresh stratified samples (30 questions, 6 per group, since 2026-11-21; was 60) from LongMemEval first, initial switch threshold 90% (two consecutive runs), low-scoring types recorded and analyzed later rather than rerun, privacy/forget/schedule cases freshly generated each round. Milestone report to the user after E-lme-1, T-lme-1 and E-synth-1; retrieval changes only after the user's word. Local-model round comes after that.

| Task | Role | State |
| --- | --- | --- |
| [E-lme-1](handoff/tasks/E-lme-1.md) | Dev (`dev-lme`) | accepted (E-lme-1 + 1b: pins, judge prompts, 21 harness tests) |
| [E-synth-1](handoff/tasks/E-synth-1.md) | Dev (`dev-synth`) | accepted (13 tests; stub only, first real batch pending) |
| [T-lme-1](handoff/tasks/T-lme-1.md) | Test | Part 0 pilot stopped at 45 min with 1/5 questions (~30 min per question, no call log); [report](handoff/reports/T-lme-1.md). Pilot rerun on the E-lme-2 runner dispatched; then Part 1 with 30 questions after the user's word |
| [E-lme-2](handoff/tasks/E-lme-2.md) | Dev (`dev-lme`) | accepted e698ebc (29 harness tests, 746 pass + 2 skipped; real routes not pinged, left to Test) |
| [E-lme-3](handoff/tasks/E-lme-3.md) | Dev (`dev-lme`) | accepted (33 harness tests; 300 s cause inferred, not reproduced). Was: calls over 300 s, `--extra-body` for thinking on/off. Infra session `colab-infra` (`local_911bb336-3334-4ab7-9a84-6f54f7d3a185`) sets up Inkling-2-Mini on Colab G4; next run: frozen compile suite gate, then 5-question pilot |

Staff (Claude, routing in `CLAUDE-ROUTING.md`): `dev-lme` `local_f93930e0-41e5-4c3d-9c90-0a12e42c9b8f` and `dev-synth` `local_1f810a8e-cb5e-43a3-981b-c614d22000c9` (Sonnet / high; the older Dev `local_7e9e6b84-acbc-42a9-ac62-eccce9b0e82d` is idle), Test `local_798b21ff-01b0-4632-9ad4-06cd3d28c660`, Audit `local_0c370979-8936-4546-8394-a836b5fccf1c`. Contexts reset before this stage. Work happens in `/private/tmp/valise-repo-layout`.

**Parked (user 2026-11-22: record, do not act yet).** [E-merge-1](handoff/reports/E-merge-1.md): the LongMemEval harness runs the Pi-baseline compile (`compile.ts`, one extract per session plus one merge per candidate, 2.43 merges per session measured), not the Hermes experience batch compile (`compile/experience.ts`, one call per batch) that `docs/hermes-experience.md` names as current. Switching the harness to the Hermes path is the likely next step before Part 1. Also measured: extract wrote Chinese gists for English sessions (all 576 merge candidates in pilot4) despite "keep the user's language". Pilots used the old path; scored runs wait.

## Hermes memory reliability (local acceptance 2026-11-21)

Entry and accepted implementation are in the isolated `codex/hermes-memory-experience` worktree over `50625dc`, including the earlier uncommitted experience work. No new commit was created. The installed Hermes trial used temporary profiles. Telegram activation remains with the user.

| Task | Measured acceptance |
| --- | --- |
| [H-reliability-1](handoff/reports/H-reliability-1.md) | Explicit same-turn writes, short corrections, scoped forget, and private subject and archive checks. Frozen holdout regression reduced forbidden private injections from 4/12 to 0/12. Private paraphrases were unchanged at 3/6, direct private answers moved from 6/6 to 5/6, and dated history was unchanged at 14/18. |
| [H-reliability-2](handoff/reports/H-reliability-2.md) | Eleven schedule checks passed, including single-date changes, ordinary dated events, manual edits, and synthetic calendar priority and authorization. |
| [H-reliability-3](handoff/reports/H-reliability-3.md) | Installed Hermes `4162ecf11f6` passed shadow and active with real local embeddings and with lexical fallback. Verified current-turn save receipts, request masking, cold start, schedule and synthetic calendar tool results, backlog after long tool loops, 429 retry without a new message, and restart recovery. |

`npm test` passed 748/748 with real local Qwen embedding and sqlite-vec. Core and adapter TypeScript checks, Pi end-to-end regression, and `git diff --check` passed. The test-owned embedding server was stopped.

The [same-model Hermes comparison](eval/results/hermes-memory-reliability/record.json) completed nine synthetic turns per final lane on `qwen/qwen4-max:free`. Both runs recalled the written preference, used the correction, and kept the one-time override within its task. ValiseMemo excluded the user's private fact from both unrelated requests, and recalled it on the direct personal question. The native lane included that fact in both unrelated requests and mentioned the user's record in one answer. The [test report](docs/testing/report.md) details the limits. A live calendar connector and the two-week Telegram trial remain unverified.

## Hermes memory experience (local acceptance 2026-11-20)

Branch `codex/hermes-memory-experience`, entry `50625dc`. Implementation is in the isolated worktree. The [approved design and trial setup](docs/hermes-experience.md) cover the activation gates and the two-week human trial. The user owns Telegram/gateway setup and production configuration. No installed profile or native memory files were changed.

| Task | Measured acceptance |
| --- | --- |
| [H-experience-1](handoff/reports/H-experience-1.md) | Installed Hermes `4162ecf11f6` passed the shadow and active wire/SQLite fixtures with the real local embedding assets and a loopback chat/compile stub. The active fixture covered frozen profile bytes, non-persistent dynamic blocks, retries, tools, traceable handoff, native compaction, vision, high-effort batch dispatch, recall, original archive lookup, correction, and forget. |
| [H-experience-2](handoff/reports/H-experience-2.md) | Frozen dev and holdout improved zero-bigram private positives from 0/18 to 12/18 total, and private negative injections from 21/36 to 4/36. Holdout alone gained 3/6 zero-bigram positives and retained 4/12 forbidden private injections. Direct positives and historical labels did not regress. |
| [H-experience-3](handoff/reports/H-experience-3.md) | Eight core experience checks passed. They cover atomic batches, version chains, a one-task exception and durable preference in one turn, profile eligibility, evidence-backed archive, forget rewrite, and concurrent invalidation. |

Final measured acceptance: `npm test` passed 739/739 with real loopback Qwen and sqlite-vec. `npm run typecheck`, separate strict worker typecheck, `node eval/harnesses/pi/e2e/e2e.mjs`, and `git diff --check` passed. The test-owned embedding listener was released. A real chat/compile provider and a Telegram gateway were not used in this run. The two-week trial is pending user activation.

## Real-model memory recheck (2026-11-21)

Synthetic replays used the authorized Nous Portal free routes. [Evidence](eval/results/hermes-real-model-recheck/record.json) records Qwen4-Max and LongCat 2.5 at 5/12 each with the original answer prompt. Both got 4/4 missing-evidence questions after supplying the correct source. The focused prompt reduced exact disclosure from three cases to zero for both, while Qwen4 still mentioned the user's own record in three. The actual Qwen4 batch write improved from 5/6 to 6/6 after clarifying ordinary private visibility. The [report](docs/testing/report.md) gives scope and limitations. Telegram and the two-week trial remain pending.

## Repository layout and test evidence (accepted 2026-11-20)

The approved stage started on `codex/repo-layout-and-evidence` from `606b1c4d2cd1e6542720572a9aeb7f4f4f425930`. The runtime uses the core package and compile templates. Host integrations live in `adapters/`. The Pi lab lives in `eval/harnesses/pi/`; `lab/pi/run.sh` forwards to it. Replay fixture paths are owned by tests. See the [English README](README.md), [Chinese guide](docs/zh/README.md), and [test report](docs/testing/report.md).

- `npm test` passed 725 checks. `npm run typecheck` and `node eval/harnesses/pi/e2e/e2e.mjs` passed. `bash eval/benchmark/backends/qualify.sh` completed 17 turns and native deletion in each lane. The benchmark and compile regression suites passed 22 checks. `node --no-warnings eval/local-model/protected/run.mjs --mode stub` passed.
- A standalone temporary copy of the core and runtime prompts rendered all four compile tasks, compiled a synthetic Chinese record, and ran the inspect CLI. The legacy launcher preserved its arguments, cwd, standard input and isolation flags. A byte comparison against the entry commit verified 22 frozen artifacts, including prompts, replay replies, benchmark inputs and Pi pins.
- At acceptance, the [evidence index](eval/results/index.json) covered 9 runs. Three expose independently traceable per-probe or per-clause data from retained artifacts. Six link preserved historical reports as `report_only`. Acceptance checked 106 local document links, 28 source digests, and report figures against the structured records. Final measured checkpoint `1c77d0590e2e0e17314490ace744417a691f11a1`.
- Reporting follow-up centers the three complete ValiseMemo and Mem0 pairs and adds four `report_only` records for the original Grok pair, the partial Hindsight pair, Graphify archive retrieval, and the recorded Pi smoke. The index now covers 13 runs. The report pins the Mem0 OSS LongMemEval publication and records the conditions for reusing its question-level results. The follow-up verified 13 indexed records, 15 report source digests, 84 local links, the paired figures, and all 500 unique scored Mem0 question IDs. No benchmark was rerun.

## GPT-OSS Pi memory comparison (closed 2026-11-20)

The approved local comparison started on `codex/pi-gptoss-benchmark` from `1a48dae0f23088d03d5ac04babc669ef77cb3ad2`. The two fresh Pi 1.5.2 lanes completed 17 turns each. ValiseMemo and Mem0 OSS both scored 9/11 in an independent blind review. The separate `low` compiler run scored 37/46 and failed two critical checks. The original stream classifier flagged completed streams, with lane completion verified from independent downstream records and a live recheck of the fixed relay. The confirmed port-8000 listener was stopped after artifacts were saved, and the port was released.

`bash eval/benchmark/backends/qualify.sh` completed both stub lanes. The benchmark regression suites passed 16 checks, the frozen compiler runner passed six checks, and `npm test` passed 725 checks. The measured local command, probe results, receipt paths and shutdown evidence are in [E-pi-gptoss](handoff/reports/E-pi-gptoss.md). Final measured checkpoint `b6b29ec358c7c5778f6f705c1aea263ed1bd8b53`.

## Local-only memory and recall generalization

| Stage | Branch and entry | Verification and checkpoint |
| --- | --- | --- |
| Freeze a recall stress benchmark | `codex/pi-recall-stress` from `a6bb208`, with the archived Pi benchmark as the unchanged baseline. | Accepted suite `38c81c1112de67ccdce8aa19cd0b504946dbd5ec`. `node --test eval/recall-stress/runner.test.mjs` passed 6 checks. `node eval/recall-stress/run.mjs --split all` ran 36 scenarios and 144 probes. It measured 58/94 expected context labels, 21 forbidden private injections and 1 forbidden historical injection, with no model calls. The original benchmark is unchanged. Final checkpoint `e24eed9d6d0aba3ec08228d9138e22093d6f7531`. [Protocol and measured results](handoff/reports/E-recall-stress.md). |
| Local compile evaluation and protected Pi session | `codex/local-model-eval` from accepted stress checkpoint `e24eed9d6d0aba3ec08228d9138e22093d6f7531`. | Evaluation completed. The two local compiler candidates failed the quality and state gates: Q4 31/46, Q8 24/46, Grok 45/46 in blind review. The protected Pi experiment passed measured egress and recovery checks. Both real Q4 runs misclassified the synthetic health item. `node --test eval/local-model/compile/runner.test.mjs` passed 6 checks, `npm test` passed 725 tests, and `npm run typecheck` passed. Measured checkpoint `a77f6662fff5e0fd720458736cb7411276b0227f`. [Commands, timings and evidence](handoff/reports/E-local-model-stage.md). |
| Hybrid recall shadow evaluation | Planned branch `codex/pi-hybrid-recall`, starting at a passing local-model checkpoint. | Pending the stage-two compiler gate. The branch has yet to be created. The planned comparison covers FTS, local embedding and optional Laya on the frozen probes. Enabling experimental behavior for user sessions requires separate approval. |

The user-requested `qwen3.8-27b` follow-up used the configured Alibaba Cloud provider. The frozen compiler suite completed all 20 calls and scored 45/46 ordinary clauses after semantic review. Six of seven critical checks passed. The current schedule time was corrupted. Local 27B deployment and the stage-two gate remain pending. [Follow-up report and evidence](handoff/reports/E-qwen27b-compile.md).

## Pi recall hardening (accepted 2026-11-19)

| Stage | Branch and entry | Verification and checkpoint |
| --- | --- | --- |
| Retire the Hindsight lane | `codex/pi-benchmark-mem0` from `b2b2e9b6195baf34352aaab1e2cdaf2d358f191d`, the completed prior benchmark. The user approved active retirement and historical retention. | Accepted implementation `35aa3607d6817d1f59dd348ae9b71f042f8033e1`. `bash eval/benchmark/backends/qualify.sh` completed 17 turns in 12 Pi sessions on each of ValiseMemo and Mem0. Both native forget receipts succeeded. `rg -i hindsight eval/benchmark` found no active entries. Final checkpoint `7ddc41962d9d3f3a7afc585402b7e95841ca1bd9`. See [retirement report](handoff/reports/E-pi-retire.md). |
| Historical and private recall | `codex/pi-recall-hardening` from the retirement acceptance `7ddc41962d9d3f3a7afc585402b7e95841ca1bd9`. | [Independent acceptance](reviews/pi-recall-hardening-acceptance.md) passed on audited code `8fa7dc002d0b10f19ede7ae8cbc4546bbd5b9f21`. `npm test` passed 725 tests. `npm run typecheck` and `node lab/pi/e2e/e2e.mjs` passed. Both fresh Grok lanes completed 17 turns and scored 11/11. ValiseMemo passed the old schedule, private sleep, suppression and native forgetting checks. Final measured checkpoint `32fb4232e7c0f3fc6d89c8a98cc7a15e66879430`. See [run report](handoff/reports/T-recall-1.md). |

Use ValiseMemo and Mem0 for active paired comparisons. Graphify stays in the archive evaluation. The earlier benchmark reports and raw synthetic evidence are retained. Historical recall is bounded to recognizable wording and an identifiable immediate predecessor. This one complete pair and its deterministic regressions do not establish a repeated-correction rate over time. The separate harness and local dialogue-model cycles are deferred.

## Pi open-source memory benchmark (results recorded 2026-11-19)

The approved stage used paired, isolated Pi 1.5.2 lanes started from empty stores with one fixed synthetic evaluation and a USD 5 API-equivalent allowance per pair. Graphify had a separate archive control. The entry condition was the accepted Pi audit and the user's evaluation plan. Branch `codex/pi-memory-benchmark` starts at `83d77763f84b6168ba648032f8c3881fec6fe1ac`. The measured evaluation checkpoint is `8a356f2a4de068c5445614f28a677304f0105f9b`.

| Task | Verification and outcome |
| --- | --- |
| [E-pi-1](handoff/tasks/E-pi-1.md) | Accepted at `e409909`. `node --test eval/benchmark/runner.test.mjs` passed seven checks. The common Pi stub and controlled gateway passed. Bounded retry and settlement fixes were verified through `21e1662`. |
| [E-pi-2](handoff/tasks/E-pi-2.md) | Accepted lane qualification at `7be5160`. `bash eval/benchmark/backends/qualify.sh` completed both native backends against stubs. Real Grok took the Hindsight comparison through the historical schedule question before the budget guard stopped it. The Mem0 OSS pair completed all 17 turns per lane, with blind results and native storage probes. |
| [E-archive-1](handoff/tasks/E-archive-1.md) | Accepted at `b864db5`. `python3 -B -m unittest discover -s eval/benchmark/archive -p 'test_*.py'` passed. Structural and real-Grok semantic iterations measured first indexing, incremental update and retrieval. |

`npm test` passed 698 tests. `npm run typecheck` and `node lab/pi/e2e/e2e.mjs` passed. The [measured report](handoff/reports/E-pi-benchmark.md) records tool versions, artifact paths, timing, token receipts, blind scores, and the scope of native deletion. Hindsight's real privacy and forgetting results remain unavailable. The account billed amounts were unavailable. The separate integration cycle can branch from this checkpoint after approval.

## Codex Goal (accepted 2026-11-19)

Complete synthetic Pi reply recording and one recorded Grok smoke, then audit the current Pi MVP and resolve evidenced blockers within its existing design. See [GPT.md](GPT.md) for role and model routing. This authorization supersedes the earlier milestone instructions to wait for permission to schedule Test or Audit. Keep Chinese milestone reports and request a decision if work needs a product scope, design, or data-scope change.

| Stage | Branch | Entry condition and start SHA | Acceptance and checkpoint |
| --- | --- | --- | --- |
| Pi compile recording and diagnostic smoke | `codex/pi-compile-recording` | User-approved plan and isolated worktree from `394332ac085ec7e84d2088010912aa18cd939186` | Accepted 2026-11-19. Verified implementation SHA `f1b4181f1ee97e6e54aa11802c67d3f1fcb3f138`. npm test: 673 passed. npm run typecheck and Pi stub E2E passed. [Recorded Grok smoke](handoff/reports/T-smoke-2.md): 15 chat + 7 compile calls, 100.371 s compile time, zero failures, and seven exact offline replay hits. The earlier sleep-wake loss did not reproduce. The model omitted the frequency and perceived benefit at extraction. The report records an unintended Pi global settings write and the separate coffee boundary omission. Final stage checkpoint: `369db655cd948c90924ff2b604d2e619dbe12799`. |
| Pi MVP audit and closure | `codex/pi-mvp-audit` | Stage 1 accepted. Started from `369db655cd948c90924ff2b604d2e619dbe12799` | Accepted 2026-11-19. Verified implementation SHA `0859c330e1697e14d889c275284a59130348bbee`. The [entry audit](reviews/M-final-5.md) found five high and one medium. M-fix-19 through M-fix-24 closed those reproductions. M-fix-25 closed the two additional history-forget reproductions. [Independent re-verification](reviews/M-final-5-recheck.md) passed in scope. npm test: 698 passed. npm run typecheck and Pi stub E2E passed. The stage branch tip also contains the acceptance notes. |
| Local-model evaluation | `codex/local-model-eval` | Accepted audit checkpoint and a user-provided local runtime | Deferred beyond the current Goal. Compare the synthetic smoke against Grok. |

The audit lists the older flattened-rotation ambiguity and historical-sweep timing as limits. The Grok evidence is from stage 1. Stage 2 verification used local stubs and recorded replies. The Pi settings side effect is still documented in T-smoke-2.

Create each stage on a new local branch and retain the accepted checkpoints. Use one local commit per accepted task and stage explicit paths. Never push. The original checkout and its existing edits are outside this Goal.

## Goal (set 2026-11-18, user-approved)

MVP: in Pi, what the user says today (preferences, facts) is remembered in a new session tomorrow; every turn's injection is inspectable; "forget this" deletes completely.
Scope: M1 + minimal compile + minimal inspect/forget. Out: handoff cards, commitments, personas, periodic rules (full M2).
Finish line: synthetic multi-turn fixture compiles into items and a new session's first injection contains them; byte-level 0 residue after forget; tests and typecheck pass; Audit passes the final review; one real-model smoke run within the 5 USD cap.

Overnight rules (user-approved): the orchestrator approves dev plans that meet the task sheet's finish line, don't touch docs/, `eval/datasets/` or `future/`. Stop and wait for the user on: design conflicts, scope changes, deletion-type actions, Pi API vs docs mismatch, two failed acceptances of one task. Git: branch `mvp-1`, one commit per accepted task, no push. Morning summary goes in `MORNING.md`.

Order: M0-audit-2 (done) → M0-fix-4 → M1-1 (Dev) ∥ M1-2 (Sonnet subagent, own worktree) → M1-3 → M2-min-1 → M3-min-1 (subagent) → M1-4 + real smoke → final audit.

## Milestone A (set 2026-11-18, user: report at each milestone end, no free-running Dev/Audit loop)

**A = Pi end to end with the real model. ENDED 2026-11-18: report given to the user; next steps wait for the user's decisions.** Tasks: M-fix-10 (forget-time sweep) then M-pi-1 (adapter wiring, compile through Pi's model, smoke run with the user's Grok login, quota stop at 15 calls). Audit M-final-5 is NOT dispatched inside A. At the end of A I stop and give the user a metrics report; Audit and the next milestone wait for the user's word.

Decisions 2026-11-18: Pi hook approved (03 §3.5, 08 §8.4 updated); compile uses the host's model via Pi (no key in ValiseMemo); if quota runs out the user adds a custom provider.

## Milestone B (set 2026-11-18): privacy that never gets in the way. ENDED 2026-11-18, run 4 reported to the user (findings: private recall 0/5, sweep over-reach, slow compile)

User decisions: default preset `balanced` (store first, no prompts; health/money/intimacy/trauma as `private`), `sealed` later, `model_location` explicit. Order: M-fix-12 -> M-priv-1 -> M-priv-2 (CLI tier/approve/privacy) -> Test re-run in balanced and local modes -> weak-model run with a local model. Report to the user after the Test re-run; Audit only on the user's word.

## Milestone D (2026-11-19): privacy and faithfulness fixes verified in real Grok

Run 9 (673 tests): correction works, private gift not recalled on an unrelated Mira question, 0 compile failures, 79 s compile, forget 0 bytes. Open: the sleep clause `半夜老是醒` is still dropped in session 1's compile (runs 8, 9; cause unknown, original text not stored); local small-model run waits for the user's runtime info; Audit round not yet run for privacy/recall/sweep/faithfulness changes. Proposed next: record real model replies from the synthetic smoke (so we can see exactly what the model wrote and build real fixtures), then Audit.

## Milestone C (set 2026-11-18): fixes from run 4, then compile latency. ENDED 2026-11-18 after run 6 (compile 411 s -> 172 s, 0 failures, quality held); next options with the user: local small-model run, fix assistant advice stored as user detail, Audit round. Fixes verified in run 5 (private recall works, Mira kept, 0 queued, 0 bytes); reported to the user; open: split health items, compile latency

M-fix-13 -> M-fix-14 -> Test re-run (balanced; health probes H1/H2; Zorblat forget must leave Mira in the profile). Open design discussion with the user afterwards: compile latency (281 s and 401 s at shutdown, 10-15 merge calls per session, start blocking on leftover compile) and the local small-model run. Report to the user after the re-run; no Audit without the user's word.

## Current milestone

**M0 data and storage**: implemented in `packages/core/` (uncommitted; 44 tests pass on 2026-11-18). The first audit (`reviews/M0.md`, 5 high / 6 medium / 8 low) found issues; M0 is accepted only after M0-fix-1..3 and a re-audit.

Next: **M1 capture and injection** (`docs/08_roadmap.md` §8.1).

## Tasks

| ID | Title | Role | Tier | Depends on | State | Report |
|---|---|---|---|---|---|---|
| M0-fix-1 | Redaction over-match, number rules, meta/injection redaction | dev | Opus, medium | — | accepted 2026-11-18 (follow-ups folded into fix-2 Part 0) | handoff/reports/M0-fix-1.md |
| M0-fix-2 | Storage integrity (allowlist, source constraints, perms, export) | dev | Opus, medium | M0-fix-1 | accepted 2026-11-18 | handoff/reports/M0-fix-2.md |
| M0-fix-3 | Forgetting (retention split, injection-log columns, residue) | dev | Opus, medium | M0-fix-2 | accepted 2026-11-18 (108 tests) | handoff/reports/M0-fix-3.md |
| M0-audit-2 | Re-audit of fix-1..3 | audit | Opus, medium | M0-fix-3 | done: 19/19 old items closed, 1 high / 5 medium / 6 low new | reviews/M0-2.md |
| M0-fix-4 | Audit-2 findings (redaction N1/N4, enforcement N2/N6, N3, N5, feedback, tests) | dev | Opus, medium | M1-1 approved parts | accepted 2026-11-18 (219 tests) | handoff/reports/M0-fix-4.md |
| M1-1 | Pi lab and extension skeleton, injection log | dev | Opus, medium | M0-fix-3 | core hooks + lab skeleton accepted (145 tests); adapter wiring DRAFT held for user's Pi-hook decision | — | handoff/reports/M1-1.md |
| M1-2 | Retrieval, scoring, memory-block rendering | dev | Sonnet, high | M0-fix-2 | accepted 2026-11-18 (138 tests); integration with hooks.ts pending in M1-1 | handoff/reports/M1-2.md |
| M1-3 | Directives, host text, logical-session rollover | dev | Opus, medium | M1-1 | core accepted 2026-11-18 (294 tests); Pi-adapter half waits for user's hook decision | handoff/reports/M1-3.md |
| M1-4 | Synthetic smoke scenarios (M1 exit) | dev | Sonnet, high | M1-1..3 | core scenarios accepted 2026-11-18 (317 tests); Pi transcript + real-model smoke deferred | — | handoff/reports/M1-4.md |
| M2-min-1 | Minimal compile (extract, merge, profile rewrite) | dev | Opus, medium | M1-3 | accepted 2026-11-18 (306 tests; replay-only, never run against a real model); M2-min-1b (directive fallback) accepted, 311 tests | — | handoff/reports/M2-min-1.md |
| M3-min-1 | Minimal inspect/forget CLI | subagent | Sonnet, high | M2-min-1 | accepted 2026-11-18 (163 tests; feedback cleanup duplicated in CLI until M0-fix-4 lands) | handoff/reports/M3-min-1.md |
| M-fix-10 | Forget-time sweep for short verbatim copies | dev | Opus, medium | M-fix-9 | accepted 2026-11-18 (454 tests; cost: chatty forget may tombstone many items, see report) | handoff/reports/M-fix-10.md |
| M-pi-1 | Pi adapter end to end + real-model smoke | dev | Opus, medium | M-fix-10 | accepted 2026-11-18 (466 tests, e2e PASS in real Pi with stub model; no real-model call yet) | handoff/reports/M-pi-1.md |
| M-pi-2 | Compile diagnosable and patient (reason codes, call log, timeouts, retry cap) | dev | Opus, medium | M-pi-1 | accepted 2026-11-18 (476 tests) | handoff/reports/M-pi-2.md |
| M-fix-11 | Smoke findings: stale profile, invented kinship detail, confidentiality flag, run.sh stdin, forget notice | dev | Opus, medium | M-pi-2 | accepted 2026-11-18 (499 tests) | handoff/reports/M-fix-11.md |
| M-fix-12 | New session never gets a stale profile after forget (deterministic fallback) | dev | Opus, medium | — | accepted 2026-11-18 (505 tests) | handoff/reports/M-fix-12.md |
| M-priv-1 | Privacy presets and visibility tiers (open/private/sealed) | dev | Opus, medium | M-fix-12 | accepted 2026-11-18 (525 tests; private recall is lexical only, paraphrase risk) | handoff/reports/M-priv-1.md |
| M-priv-2 | CLI tier/approve/privacy show + config file | dev | Sonnet, high | M-priv-1 | accepted 2026-11-18 (539 tests) | handoff/reports/M-priv-2.md |
| M-fix-13 | Forget sweep: only units with no surviving support (stop erasing Mira) | dev | Opus, medium | M-priv-2 | accepted 2026-11-18 (543 tests) | handoff/reports/M-fix-13.md |
| M-fix-14 | Private recall by coverage score (+ aliases option) | dev | Opus, medium | M-fix-13 | accepted 2026-11-18 (558 tests) | handoff/reports/M-fix-14.md |
| M-fix-15 | Sibling recall (a split memory comes back whole) | dev | Opus, medium | M-fix-14 | accepted 2026-11-18 (575 tests) | handoff/reports/M-fix-15.md |
| M-perf-1 | Compile speed: reasoning level, earlier background compile | dev | Opus, medium | M-fix-15 | accepted 2026-11-18 (589 tests; idle compile not testable via -p, needs pauses) | handoff/reports/M-perf-1.md |
| M-perf-2 | Merge lookup: subject marker 用户 as stop term | dev | Sonnet, high | M-perf-1 | accepted 2026-11-18 (600 tests; merge calls 12 -> 2 on scripted sequence) | handoff/reports/M-perf-2.md |
| M-fix-16 | Assistant advice must not become a detail of the user's memory (prompt + clause guard) | dev | Opus, medium | M-perf-2 | accepted 2026-11-18 (617 tests) | handoff/reports/M-fix-16.md |
| M-fix-17 | User's explicit secrecy request -> visibility private (run 7: secret gift recalled on an unrelated Mira question) | dev | Opus, medium | M-fix-16 | accepted 2026-11-19 (657 tests) | handoff/reports/M-fix-17.md |
| M-fix-18 | Run 8 regressions: advice filter dropped true user facts (correction lost); name alias recalls private item | dev | Opus, medium | M-fix-17 | accepted 2026-11-19 (673 tests) | handoff/reports/M-fix-18.md |
| T-smoke-1 | Smoke protocol (Part 1), real-model run (Part 2 after M-pi-1) | test | Sonnet, medium | M-pi-1 (Part 2) | Part 1 done (protocol); Part 2 run 2 done 2026-11-18: 23 calls, 0 compile failures, forget 0 bytes in DB; memory findings 1-8 in report (stale profile, candidate items, Pi session files keep forgotten text) | handoff/reports/T-smoke-1.md |
| M-final | Final review (M1 + compile + control) | audit | Opus | all above | dispatched | — | reviews/M-final.md |

States: open → in progress → in review → accepted / rejected. Task sheets: `handoff/tasks/`. Dev reports: `handoff/reports/`. Audit findings: `reviews/`.

Dev tasks run one at a time while they touch the same files (fix-1 → fix-2 → fix-3). M1-2 may overlap with fix-3 (different directories).

## Where things are

| What | Where |
|---|---|
| Design | `docs/` (start at `docs/README.md`) |
| Decision log | `docs/08_roadmap.md` §8.4 |
| Open design questions | `docs/08_roadmap.md` §8.5 |
| Conventions for all sessions | `CLAUDE.md` |
| Core library | `packages/core/` |
| Task sheets / dev reports / audits | `handoff/tasks/`, `handoff/reports/`, `reviews/` |
| Persistent sessions | Test `local_798b21ff-01b0-4632-9ad4-06cd3d28c660` (Sonnet, medium; smoke runs, no product edits), Audit `local_0c370979-8936-4546-8394-a836b5fccf1c`, Development `local_7e9e6b84-acbc-42a9-ac62-eccce9b0e82d` |

## Recent decisions

- 2026-11-18: English base for everything the tool is built from; discussion and design docs in Chinese. Memory-block tags (05 §5.2, 04 §4.5) and redaction rules (06 §6.2) updated.
- 2026-11-18: audit H1 resolved: retention expiry deletes records only; items stay. Injection log gets `staging_ids` / `handoff_from` (04 §4.13). Locked items hit by forgetting go to the user (`forget_locked`). Docs 04 §4.5/4.6/4.13/4.14, 05 §5.10/5.12, 06 §6.2 updated.
- 2026-11-18: credentials: redaction stays as the default safety net; agent accounts are `account` items with `secret_ref` (reference, never a value); no vault in ValiseMemo (storing and fetching credentials is the host's or the user's job); the vault idea is archived under `future/` (06 §6.2, 04 §4.4, 08 §8.4). Backlog: add `account` kind and `secret_ref` column when M2 needs it.
- Model routing added to CLAUDE.md; the user switches session models by hand.

## Not committed yet

Everything since `1ac5465`: M0 code (`packages/`, `package.json`, `package-lock.json`), doc edits, `CLAUDE.md`, `STATUS.md`, `handoff/`. Waiting for the user to ask for a commit.

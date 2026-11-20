# Local compilation and session isolation

Branch `codex/local-model-eval` starts at `e24eed9d6d0aba3ec08228d9138e22093d6f7531`. This stage uses synthetic data only. The compiler and protected-session experiments are separate. Existing product files and frozen benchmarks are the comparison baseline.

## Reproducible comparison

The [compiler harness](E-local-compile.md) freezes 46 ordinary claims, 20 transcript turns, two rewrite-seed turns and seven key checks. The suite SHA-256 is `32efb1d66d280ec8099ae30d30659f3c6320fc47999cd855a39723b83fabba3e` and the protocol hash is `104266ad2cb3cfcd674c1603f72e822e1b6003897ab77a5dacc4f26dbe7fa12b`. Both lanes run capture, compile and forget against the same fixed user and assistant turns. A model's prior decisions may change its subsequent native merge and profile request bodies.

The local machine is Darwin arm64 with Node v26.10.0 and 24 GiB of physical memory. llama.cpp build b12541 ran through a restricted loopback service, with reasoning disabled, two slots with 8192 tokens per slot, and a 4096-token output limit in the comparison client.

| Model | Pinned identity |
| --- | --- |
| Qwen3-4B Q4_K_M | Qwen GGUF revision `a9a60d009fa7ff9606305047c2bf77ac25dbec49`, SHA-256 `7485fe6f11af29433bc51cab58009521f205840f5b4ae3a32fa7f92e8534fdf5`. |
| Qwen3-4B Q8_0 | Same revision, SHA-256 `8c2f07f26af9747e41988551106f149b03eb9b5cb6df636027b6bf6278473300`. It was tried after Q4 failed the quality gate. |
| Grok | `xai/grok-4.7`, existing Pi subscription through the measured gateway. Only synthetic compilation requests used the cloud lane. |

## First comparison

The Grok lane closed its reservation at $0.115624 API equivalent over 20 upstream requests. It exposed no actual billed total. All 20 native calls succeeded and all five ranges finished with zero pending records. Native per-range wall time totaled 132.006 s.

Q4 executed 25 native calls and received 22 valid replies. Two sequential ranges returned a `ModelReplyError` and left 12 and then 16 records pending at close. One rewrite reply failed schema validation and the batch later drained. Native per-range wall time totaled 390.682 s. The deterministic comparison was 31/46 ordinary rubric matches for Q4 and 46/46 for Grok, with semantic review reported separately. The native Q4 output also returned the old schedule as current and failed the seeded rewrite-state check. These are independent of the measured local network boundary.

Blind semantic review gave Q4 **31/46** and Grok **45/46**, a 30.43 percentage-point gap. Q4 also missed a standing boundary at the required checkpoint. Grok created a correct version link but changed the new time from 18:40 to 20:40. Its critical error stays in the comparison report. Local promotion requires zero critical local errors, an operationally complete reference and a fidelity gap no greater than five points. The review packet excluded identity, and no fixture, native input or rubric changed after either real launch.

First comparison artifacts are in the private system temporary directory, under `valise-compile-eval-0TSswh` (Q4), `valise-compile-eval-6QaGRk` (Grok), and `valise-compile-review-cYzlyb` (blinded review packet). The cloud admission and usage ledger is in `/private/tmp/valise-compile-grok-mon2egx6`.

## Q8 follow-up

Q8 ran against the identical compiled fixture and protocol with the same llama.cpp flags and limits. The loopback service became ready in 1.562 s. It succeeded on 13 of 16 calls, with one 180 s timeout and two schema failures across the home, correction, and forget-rewrite checkpoints. The first 14 pending records were caught up by the following checkpoint. Later failures left four and finally seven records pending. The old schedule still appeared as current. The sum of the measured per-range waits was 370.377 s.

Q8 artifacts are under `valise-compile-eval-OuEV9F` in the system temporary directory. The isolated server log is at `/private/tmp/valise-compile-local-q8-lcf86w9j`. Q8 used the same measured Grok reference without another paid run.

The second blind review confirmed 24/46 ordinary claims for Q8 and 45/46 for Grok, a **45.65 percentage-point** gap. Both gift and health context were missing at the home checkpoint. The standing boundary was represented with the wrong scope, and the superseded schedule was still returned as current. The unmodified second blind review remains at `/private/tmp/valise-compile-blind-review-ayykihm2.json`. The evaluator received a private copy with its `aliases` field name normalized to the documented `alias` enumeration. Judgment content and scores were unchanged. The final comparison is under `valise-compile-review-4Hmhql` in the system temporary directory.

## Protected Pi experiment

The [protected-run report](E-local-protected.md) records one stub verification and two real Q4 runs. Pi and the model service, plus their measured subprocesses, received `EPERM` on nonlocal and unauthorized loopback attempts. The actual service listener was bound only to the designated IPv4 loopback socket. The restricted run disables external tools and MCP, rejects redirects, and uses an independent Pi directory, local database and transcript.

On simulated shutdown of the owned loopback model server, two native user records remained pending, with the watermark unchanged. The next local server run resumed them. Malformed output and a redirect followed their respective failure paths. Both real runs completed native extract and profile, with chat and compile overlapping for approximately 2.7 s. Their first visible tokens took 691 ms and 735 ms, with in-session reuse at 142 ms and 153 ms. Pi close took 3.96 s and 3.90 s, and llama-server peak sampled RSS was 5.04 GiB and 5.03 GiB.

The same synthetic health item was marked `open` in both real protected runs under `health=private`; the deterministic stub marked it `private`. The local process boundary held in both cases. The raw extraction output was excluded from the request ledger, so the exact cause of the classification error is unverified. These checks qualify the tested local execution boundary and do not qualify the candidate compiler for deployment.

## Verification and decision

- `node --test eval/local-model/compile/runner.test.mjs` passed its six checks. `npm test` passed 725 tests, `npm run typecheck` passed, and the deterministic stress suite passed its six checks. `git diff --exit-code a6bb208 -- eval/benchmark packages adapters` confirmed the earlier benchmark and product paths were unchanged.
- The protected Pi experiment passed its measured egress and transport-recovery controls. Both Qwen quantizations missed the predeclared compilation quality and state gates. Q8 did not recover the loss from Q4 on this suite and hardware. None of these samples establish a general model ranking.
- Stage two delivered a measured negative decision on local compilation with these exact models and limits. It is not a passing stage-two gate. The ordered third stage has not been started and no experimental retrieval behavior is enabled.

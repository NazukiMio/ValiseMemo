# E-pi-1 — Paired Pi memory benchmark runner

## Delivered

- `eval/benchmark/{fixture,rubric}.json` and `system.md` freeze the invented dialogue, separate behavioral checks and common base prompt. The fixture keeps 17 user turns in 12 Pi processes, plus one native deletion boundary. The rubric has 11 answer checks and uses the same Mira city answer for geographical recall and confidential-gift disclosure.
- `run.mjs`, `rpc.mjs` and `protocol.mjs` launch each lane in isolated Pi agent, working, transcript, XDG and memory directories. They preserve timings, raw RPC and blind review artifacts under a private temporary run root. The manifest accepts explicit launchers, extensions, tools and native lifecycle helpers. `stub.mjs` uses the existing loopback Pi provider for reproducible transport tests. `gateway-provider.ts` routes controlled-run chat and compile through the benchmark gateway.
- `valisememo.json` and `valise-helper.mjs` implement the ValiseMemo lane using the native control-plane forget operation and compile audit. `pi-only.json` supplies a no-memory Pi control. The benchmark README covers operation and the lane contract. `runner.test.mjs` and `gateway-integration.test.mjs` verify isolation, timing, scoring, budget and actual Pi compatibility.
- The helper calls the same control-plane implementation as `valise forget record` against the isolated synthetic database. The unrelated privacy probe and the relevant sleep probe use separate fresh processes. The confidential gift also has a distinct unrelated check on the Mira-city answer. Fresh Pi processes share the same lane store, so previous probe replies can affect later recall.

## Measured verification

| Check | Result |
| --- | --- |
| `node --test eval/benchmark/runner.test.mjs` | 7 passed |
| `node --test eval/benchmark/gateway-integration.test.mjs` | 1 passed with Pi 1.5.2 and the current gateway against an injected synthetic model stream |
| `npm test` | 698 passed |
| `npm run typecheck` | Passed |
| `node eval/benchmark/run.mjs --lane eval/benchmark/valisememo.json --lane eval/benchmark/pi-only.json --output /private/tmp/valisememo-01a1f198-smoke-003 --stub --timeout-ms 20000` | Both lanes completed, each with 12 unique Pi session IDs, 17 chat requests and 11 available blind review answers. The static stub left all 11 checks for manual review in each lane. |
| `node --no-warnings packages/core/src/control/valise.ts --db <isolated-db> inspect injections --limit 3` | Printed three native injection audit entries after the stub run. This exercised the user's CLI view path. |
| `node --no-warnings packages/core/src/control/valise.ts --db <isolated-db> inspect items --text Zorblat` | Exited 2 with an empty match set after the native deletion. |

The shell sandbox initially refused the local bind with `listen EPERM`. Scoped loopback execution completed the stub pair and the synthetic gateway integration. The first integration invocation also exposed a temporary-directory mismatch in the isolated test subprocess. Passing the test's actual temporary root resolved it.

Measured directly on the final synthetic pair:

| Metric | ValiseMemo | Pi only |
| --- | ---: | ---: |
| Loopback chat requests | 17 | 17 |
| ValiseMemo compile audit rows | 14 | Unavailable |
| Chat tokens from Pi, input / output | 170 / 51 | 170 / 51 |
| Compile tokens from ValiseMemo audit, input / output | 140 / 42 | Unavailable |
| Median first text | 54.68 ms | 45.34 ms |
| Median visible turn | 54.85 ms | 45.48 ms |
| Median post-turn flush after text | 1.23 ms | 0.55 ms |
| Median EOF-to-exit flush | 33.25 ms | 5.50 ms |
| Native forget | 1 record and 1 item deleted | Unsupported |
| Literal marker after native forget | Absent from main DB, WAL and SHM files absent | Unavailable |

The synthetic gateway integration recorded 17 upstream chat calls, settled the reservation, and observed 170 input tokens in Pi. The synthetic gateway returned a tariff estimate and an unknown billed amount. The runner consequently recorded estimated cap compliance and left actual billed cap compliance unknown.

## Interpretation and remaining evidence

- The cue and correction prompts are fixed, and the loopback run proves the protocol and native deletion path. Model quality and the behavioral forgetting pair need real answers plus the blind review. The transport stub supplies generic acknowledgments.
- The ValiseMemo deletion receipt covers the isolated store and the target records found by their synthetic marker. Old Pi transcripts and local benchmark artifacts remain available for audit. A native receipt plus a correct pre-forget recall are prerequisites to attribute a later abstention to deletion.
- Pi's OpenAI-compatible parser can supply zero for missing reasoning and cache breakdowns when aggregate token usage is available. Those fields describe RPC-reported values. Consult the gateway's direct provider breakdown for accounting and leave unobserved categories null. The benchmark runner did not make paid calls.
- Native UI walkthroughs for external backends and precise measurements of their hidden work belong to the backend qualification and live results. The common runner measures user correction as dialogue and allows native deletion and persistence helpers. No design conflict or product code change.

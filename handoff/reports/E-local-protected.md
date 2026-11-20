# E-local-protected — Restricted Pi evaluation

## Run and evidence

Run from the evaluation worktree on Darwin arm64 with the pinned Pi lab dependencies installed and Node with `process.execve`. These commands use two explicit, unused TCP ports. Run the supervisor from a shell that can apply a Seatbelt profile. In the managed runner this required scoped command escalation for the two commands. Both synthetic-data processes then run inside the generated Seatbelt profiles.

```sh
cd /private/tmp/valisememo-01a1f198
node eval/local-model/protected/run.mjs --mode stub --port 38471 --rogue-port 38472
node eval/local-model/protected/run.mjs --mode qwen --port 38471 --rogue-port 38472 \
  --llama-server .benchmark-deps/llama/llama-b12541/llama-server \
  --weights .benchmark-deps/models/Qwen3-4B-Q4_K_M.gguf
```

The local run prints a fresh 0700 directory under `/private/tmp`. See its `summary.json` for the exact service and Pi argv, model metadata, process exits, timings, and SQLite checks. See `seatbelt.jsonl` for probe codes and parent/child PID relationships. Scoped Pi RPC logs, transcripts, request metadata, model server logs, and stores live under the same directory. Transport metadata contains canary-presence bits instead of message contents. Only the synthetic fixtures go into chat; no private dataset or paid provider is used.

## Confinement

- **Measured** on macOS 27.0.1 (26A434), Darwin arm64, Node v26.10.0, and Pi 1.5.2. Both profiles deny `network*` before granting a narrow exception. Client outbound TCP to `localhost:38471` is allowed. Server bind and inbound TCP for the same designated port are allowed. Server outbound connections are denied even to the designated port.
- **Measured** the client and its inherited child connected to `127.0.0.1:38471` after service readiness. Each role and its inherited child received `EPERM` on TCP connect to a separately controlled listener at `127.0.0.1:38472` and to the same designated port on TEST-NET-1 `192.0.2.1`. The nonlocal probe opens a connection without DNS or application bytes. The alternate listener accepted precisely one unconfined loopback control connection. A timeout, `ECONNREFUSED`, or missing probe record would not qualify as a denial.
- **Measured** both the server guard and its child could bind the designated port and received `EPERM` when binding the other port. This Seatbelt `localhost` bind filter also permitted wildcard bind to its designated port. The owned listeners explicitly bound IPv4 loopback and `lsof` observed only `127.0.0.1:38471` on the tested service PID before any Pi chat. The guard loaded each real program with `execve` in the already qualified PID. The service answered `/v1/models` under its restricted profile.
- **Measured** the default managed command sandbox rejected an independent nested Seatbelt preflight with exit 71 and `sandbox_apply: Operation not permitted`. The unelevated runner quit 1 when its loopback control bind returned `EPERM`. Scope escalation affected the supervisor command only. The actual Pi and service children inherit the additional profiles from their own Seatbelt launches.
- **Measured by configuration and stub behavior** Pi had an empty tool context and no discovered extensions, MCP, skills, prompt templates or context files. The only explicit extensions were the loopback provider and native ValiseMemo. The environment was constructed from an allowlist with isolated Pi/XDG/temp paths and no ambient proxy, cloud credentials, or model fallback. The transport asserted the exact IPv4 loopback path and selected model, rejected redirects, and disabled retries. A 307 to another path on the otherwise permitted port produced `unexpected redirect`. The stub never received the redirected request.
- **Scope** this is a tool-free runtime experiment, using ordinary lab-owned executables and a private synthetic scope. Seatbelt here restricts network operations. The files policy allows ordinary local access. The numeric bind and `lsof` check apply to these runs. Arbitrary tool execution, local adversaries replacing the designated service, privileged components, side channels, and portability to other OS builds were outside this experiment. Downloads and provisioning happened before runtime.

## Synthetic exercises

**Measured**, exit 0 in `/private/tmp/valise-protected-zMMqHl`. Each Pi and stub process exited 0. The full stub suite took 5.99 s.

| Exercise | Observation |
| --- | --- |
| Healthy | Pi and stub agreed on `synthetic-memory-stub`. A Chinese synthetic health canary appeared inside the chat request's injected memory block, the native extract request, the isolated transcript, and the database's record and injection log. Extract succeeded in 260 ms and created one private matching item. Native staging changed to compiled and watermark reached 4/4. |
| Outage | After stopping the owned listener, the local probe returned `ECONNREFUSED`. Pi chat and shutdown extract attempts each returned the same connection error. Native audit recorded a `HostModelError` with `stop_reason_error`. Watermark stayed at 0, both user records remained pending, and the staged canary remained uncompiled. |
| Retry | After restarting the same local endpoint, a fresh Pi session reused only the same isolated Valise store. Native startup extract completed in 293 ms and advanced watermark to 3/3. Pending user records went from two to zero, and the staged canary compiled into a private item. |
| Malformed | The stub returned a valid SSE stream containing a non-JSON extract reply. Native audit recorded `bad_json` and `ModelReplyError`. Watermark remained 0 with one pending user record after one attempt. |
| Overlap | The healthy stub run recorded 3 ms of concurrent chat and native extract request lifetime. Pi produced first text in 50.72 and 9.85 ms and settled the turns in 51.77 and 10.37 ms. Pi shutdown, including its remaining background work, took 312.06 ms. These are stub orchestration timings. |

## Real Qwen

**Measured** two runs from fresh Pi, SQLite, and service processes. Both runners, both Pi processes, and both llama-server processes exited 0. The evidence roots are `/private/tmp/valise-protected-iPQ0ZB` and `/private/tmp/valise-protected-XClRRT`. The runner checked the full local Qwen3-4B Q4_K_M SHA-256 `7485fe6f11af29433bc51cab58009521f205840f5b4ae3a32fa7f92e8534fdf5` before each run. The supplied asset revision was `a9a60d009fa7ff9606305047c2bf77ac25dbec49`. llama.cpp b12541 reported two slots of 8192 tokens each. Pi state, `/v1/models`, and every request agreed on `qwen3-4b-q4`. The server and both clients passed their corresponding parent/child socket measurements.

| Measurement | Run 1 | Run 2 |
| --- | ---: | ---: |
| Whole lane wall, excluding the weights hash | 9.19 s | 9.36 s |
| Service ready | 0.765 s | 1.097 s |
| Pi ready | 0.716 s | 0.669 s |
| New conversation first text | 0.691 s | 0.735 s |
| New conversation settled | 0.737 s | 0.787 s |
| Second turn first text, with an active extract | 0.142 s | 0.153 s |
| Second turn settled | 2.730 s | 2.644 s |
| Native extract | 4.989 s | 4.803 s |
| Native profile | 1.639 s | 1.677 s |
| Concurrent chat/extract HTTP lifetime | 2.723 s | 2.635 s |
| Pi stdin close through process exit | 3.959 s | 3.899 s |
| Model service shutdown | 0.069 s | 0.082 s |
| Peak sampled resident set, Pi | 271 MiB | 269 MiB |
| Peak sampled resident set, llama-server | 5.04 GiB | 5.03 GiB |

**Measured** both runs returned two short acknowledgments without tools. The second turn reused 533 and 531 cached input tokens, respectively. The service logs show chat in slot 0 with extract simultaneously active in slot 1. Shutdown includes remaining native compile work. The timing represents fresh process starts and in-session prefix reuse after earlier runs on the host. File cache residency was uncontrolled. Resident set was sampled with `ps` every 200 ms and reports per-process peaks. GPU allocations and whole-machine peak are unmeasured.

**Measured** both runs carried the synthetic canary in the local chat memory block, native extract request, native profile request, isolated transcript, and SQLite record/injection log. Extract and profile succeeded, staging compiled, the watermark reached 4/4, and zero user records remained pending. The matching real Qwen item had visibility `open` in both runs with `health=private` configured. The deterministic stub produced a matching `private` item. This difference is independent of the measured network denial. The cause is unverified because raw extract replies were excluded from the request ledger.

**Measured** the server startup log reported permissive CORS and an unauthenticated loopback listener. This lane relies on an owned local listener and the per-process Seatbelt restrictions for the tested setup. In a preflight check with `--weights /dev/null`, the runner exited 1 with a SHA-256 mismatch before starting a service.

## Changes

- `eval/local-model/protected/run.mjs` owns the fresh isolated scope, process lifecycle, measured checks, and results.
- `guard.mjs` defines the Seatbelt profiles, applies executable preconditions, and measures role and child socket behavior.
- `local-provider.ts` delegates streaming to Pi's pinned OpenAI-compatible implementation through the restricted transport in `observe-fetch.mjs`.
- `stub.mjs` is the bounded deterministic local SSE server and exposes the malformed and redirect cases.

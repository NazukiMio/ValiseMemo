# M-perf-1 report: shorter compile times (reasoning level, idle compile)

Role: dev. Model: Opus 5.5. Not committed. **No real-model call.** I did not touch `docs/`, `AGENTS.md`, `eval/`, `future/` or `lab/pi/package*.json`. The orchestrator approved the plan on 2026-11-18 with two additions: (a) in part 3, say whether a one-line change stops the start from blocking, and do not apply it; (b) log the requested reasoning level in the `compile_call` row.

**Summary:**

| Part | State | How I know |
|---|---|---|
| 1 Reasoning level per tier | done | measured: fake-registry tests; e2e through real Pi 1.5.2, where the stub sees `reasoning_effort: low` on extract/merge and none on profile |
| (b) Level in the `compile_call` row | done | measured: unit test and e2e (rows match the requests) |
| 2 Idle compile (45 s, ≥ 2 turns), adapter `compile_every_turns` 8 | done | measured: fake-clock and core tests; the effect on real sessions is modelled, not measured |
| 3 Start blocking on a leftover compile | report only; not a one-line change | measured: the start blocks for the whole compile |
| 4 Why so many merges | report only | measured on invented pairs; real numbers need the Test run |

## 1. Reasoning level

**Pi 1.5.2 (read from its code and docs):**
- `ctx.modelRegistry.complete()` takes API-specific options only.
- The provider-neutral `reasoning` option is on `ctx.modelRegistry.streamSimple(model, context, { signal, reasoning })`. It returns a stream whose `.result()` is the same `AssistantMessage`.
- Pi's level names are `minimal | low | medium | high | xhigh | max`; a missing level means off.
- Pi **clamps** the level to what the model supports. A model with `reasoning: false` always gets off, with no error.
- **Grok 4.7** (Pi's catalogue) maps `off` and `minimal` to null, so on Grok both clamp up to **low**. Low is the floor there; "off" cannot be had.
- Through the openai-completions API, Pi sends no `reasoning_effort` to Grok URLs (`supportsReasoningEffort: !isGrok`). Pi's xai provider uses openai-responses, which does send it. Read from the code, not measured.

**Built (`adapters/pi/model.ts`):**
- **`VALISE_COMPILE_REASONING`** sets the cheap tier (extract, merge, rewrite). Default `low`.
- **`VALISE_PROFILE_REASONING`** sets the main tier (profile). Default `default`.
- Values: `default | off | minimal | low | medium | high`, case-insensitive; empty means the default.
  - `default` keeps today's `complete()` call, with no level sent;
  - `off` calls `streamSimple` with no level;
  - the others call `streamSimple` with that level.
  - `xhigh` and `max` are left out on purpose: they are not for compile.
- **An invalid value fails at extension load** with a ConfigError naming the variable. Measured in real Pi: ``Failed to load extension: VALISE_COMPILE_REASONING: "turbo" must be one of default, off, minimal, low, medium, high``.
- **A registry without `streamSimple`** (an older or other host) falls back to `complete()` with no error, and the row says `default`.
- A `streamSimple` failure is the same transport error as before (`thrown`, `timeout`, `aborted_by_shutdown`).

**(b) Audit:**
- The `compile_call` row has a new field `reasoning`: the level the client **asked for**, from the fixed vocabulary above. Anything else is not written (tested with junk).
- It is not what the provider used after clamping; Pi does not report that back.
- `inspect compile-calls` prints `reasoning low` per call, plus a line `by reasoning level: extract/low 3, merge/low 7, profile/default 2`.

**e2e:**
- The stub model is now declared `reasoning: true`, so Pi forwards the level.
- New checks: every extract and merge request carries `reasoning_effort: low`, every profile request carries none, and the `compile_call` rows match one for one.
- Real output:

  ```
  reasoning_effort seen by the stub (task/effort): extract/low, profile/-, extract/low, extract/low, merge/low, profile/-, extract/low, extract/low
  compile_call reasoning (task/level): extract/low, profile/default, extract/low, extract/low, merge/low, profile/default, extract/low, extract/low
  ```

**Quality:** low reasoning may extract worse. That is for the Test session to measure (compile ms and item quality, run 5 against a run with the new defaults).

## 2. Earlier background compile

**Core:**
- `idleCompile(db, client, { compileOptions, minTurns })` starts an incremental compile in the background only if:
  - no compile is running on this database (the same `inflight` map as `turn()`);
  - at least `minTurns` user messages are uncompiled.
- It returns the running promise, or null, and never rejects.
- `endSession`, rollovers and `turn()` already wait on `inflight`, so the shutdown compile runs after it and only does what is left.

**Adapter:**
- `adapters/pi/idle.ts` holds `IdleTimer`, which takes injectable timers and imports nothing from Pi:
  - it is **armed at `agent_end`**, when the host's turn is over;
  - it is **cleared at `before_agent_start`**, when the user has sent something and the host's turn is starting;
  - it is **stopped at `session_shutdown`**;
  - Node's handle is `unref`'d, so it never keeps Pi alive.
- So an idle compile never *starts* while the host's model call is in flight.
- A compile that is already running when the user types keeps running. That is the same as today's every-N-turns compile; recall does not wait for it.
- `turn()` gets `compileEveryTurns: 8` from the adapter. The core default stays 20.

**New env:**

| Variable | Default | Meaning |
|---|---|---|
| `VALISE_IDLE_COMPILE_S` | 45 | Seconds idle after a reply before a compile; 0 = off |
| `VALISE_IDLE_MIN_TURNS` | 2 | Uncompiled user messages needed for an idle compile |
| `VALISE_COMPILE_EVERY_TURNS` | 8 | The adapter's background-compile trigger |

**How I chose the numbers (inferred from the run 3-5 figures, not measured):**
- Sessions have 4-5 turns; extract takes 36-110 s and merges 2-30 s.
- In a chat a person usually reads the reply for tens of seconds. 45 s is long enough that a quick follow-up does not start a compile mid-thought, and short enough to fire in most pauses.
- minTurns 2 rather than 1 roughly halves the extract calls compared with compiling after every turn, and each extract gets a little more context.
- 8 (rather than 20) is for chats with no 45 s pause. It is roughly the "two sessions' worth" seen in the smoke runs.

**Modelled effect** (turns left for the shutdown compile, and compile runs):

| Session | Old (20, no idle) | New, user pauses ≥ 45 s after each reply | New, no pauses (rapid chat) |
|---|---|---|---|
| 4 turns | 4 left, 1 run at quit | 0 left (idle runs after turns 2 and 4) | 4 left |
| 5 turns | 5 left | 1 left | 5 left |
| 12 turns | 12 left | 0 left | 4 left (background at turn 8) |

- The shutdown compile then mostly has 0-1 turns to extract plus the profile.
- An idle compile is skipped when one is still running; the next one catches up.
- **Not measured:** real pause lengths, and whether more, smaller extracts cost more in total. Each extract re-sends the prompt and examples, about 2-3 k tokens of input per call.

## 3. Start blocking on a leftover compile (report only)

**Today (from the code, and measured with a scripted slow client):**
- `startSession` closes open sessions. If any closed session is uncompiled, it **awaits the whole compile** (extract, merges, profile) before opening the new session. There is no time limit beyond each call's own timeout (180 s) and the retry caps.
- Pi's `session_start` awaits `startSession`, so **Pi's start blocks for the whole leftover compile**.
- Measured with a fake client at 300 ms per call: a 5-turn leftover made 6 calls (extract, 4 merges, profile) and `startSession` blocked 1854 ms, which is the sum of the calls.
- At run-5 speeds that is about 84 + 3 × 12 + 9 ≈ **130 s** before Pi's first prompt (inferred). The worst case is several 180 s timeouts.
- In run 5 no further session was started, so this was not observed there. In run 4 it was: "Both recovered at the next start (the leftover compile ran)".

**Is there a one-line fix? No.** Making start wait at most ~30 s and finish in the background needs:
1. In `startSession`: run the compile as a tracked background promise (`inflight.set`), wait for it with a limit (`within(p, startWaitMs)`), then open the new session. That is about 5 lines plus an option.
2. In `turn()`: its "closed session uncompiled" check would see the same leftover on the first turn and **await `inflight`**. Without a change there, the first message would block instead of the start, so the wait just moves. That is about 2 more lines (skip the catch-up while a compile is in flight).
3. A consequence to accept: a session that starts before the leftover finishes gets a **stale frozen profile** (the deterministic render or the old snapshot). Items from the leftover reach it only through recall, once they exist.

Not applied, as asked.

**Options:**
- **(a)** The above: a bounded wait at start (`VALISE_START_COMPILE_WAIT_S`, say 30), the compile finishing in the background, the first turn not waiting for it. About 7 lines in core plus the adapter option.
- **(b)** The adapter alone: call `startSession` without the compiler and run the leftover compile from the idle timer or the first turn's background. Hard to keep in one line, because `turn()`'s catch-up would still block the first message unless (a)-2 is done too.
- **(c)** Lower the per-call timeout only at start. Bounds the worst case, not the usual 130 s.
- **(d)** Accept it. With part 2 in place, leftovers should mostly be 0-1 turns, so the start should usually be short. That is inferred; the Test run would show it.

My suggestion: decide after the Test run with part 2's defaults. If the start still waits long, do (a).

## 4. Why 7 merges (report only)

**From `compile.ts`:**
- Every **open** candidate gets a lookup through recall (trigger `other`, the top 5).
- If the lookup returns **any** item, a merge call is made.
- There is **no relevance floor**: one shared term is enough for FTS to find a candidate item.
- Private and sealed candidates never merge (M-priv-1), and the first candidate in an empty store has nothing to match.
- So 7 merges for 3 extracts means about 2-3 open candidates per extract, each matching at least one item.

**The likely cause** (measured on invented pairs): the gists share boilerplate. Every gist starts with `用户` ("the user"), and that is enough for FTS to match unrelated items. Relevance on invented pairs:

| Candidate vs existing | Truth | Relevance |
|---|---|---|
| 用户喝燕麦拿铁 vs 用户每周六去攀岩 | unrelated | 0.286 |
| 用户养了一只猫 vs 用户喝燕麦拿铁 | unrelated | 0.400 |
| 用户在马德里上班 vs 用户每周六去攀岩 | unrelated | 0.333 |
| 用户每周四去攀岩 vs 用户每周三去攀岩 | update | 0.875 |
| 用户的攀岩教练叫老周 vs 用户每周三去攀岩 | supplement | 0.500 |
| 用户只喝燕麦拿铁，不加糖 vs 用户喝咖啡只喝燕麦拿铁 | duplicate | 0.800 |
| 用户的姐妹 Mira 搬到了 Hobart vs 用户的姐妹 Mira 住在墨尔本 | update | 0.667 |

In the start-blocking script above, all 4 merges were between unrelated candidates and items whose only link was `用户说…`.

**Options (none built):**
- **(i) A relevance floor before the merge call:** below it, the relation is `unrelated`, decided in code. In this sample, 0.45 separates all unrelated pairs (≤ 0.40) from all related ones (≥ 0.50). That is a small invented sample, so the gap may be smaller in real use. Alternatively, require ≥ 2 shared content terms excluding `用户`.
  - Risk: a real update phrased with different words (e.g. 搬家 vs 住址) is created as a new item instead of superseding the old one.
  - The contradiction and supersede logic only runs through merge, so a missed merge leaves two conflicting items until the user corrects one.
- **(ii) Treat `用户` / `the user` as a stop term for the lookup only.** Cheaper than (i), and it fixes this cause directly.
- **(iii) Skip the merge when kind or partition differ** (a `plan` against a `preference`). Weaker, because supersede across kinds does happen.
- **(iv) Batch** all open candidates of one extract into a single merge call with their lookups. It saves the per-call prompt overhead (7 calls to about 3) but makes each call longer and more complex. It needs a prompt and schema change, and all fixtures would move.

**How the Test session can count the avoidable ones without changes:** compare `merge` calls in `inspect compile-calls` with the `compile` audit row counts (`created` against `merged` / `supplemented` / `superseded`). A merge call whose candidate ended up `created` (relation `unrelated`) was a call that (i) or (ii) could have skipped, if its relevance was low.

## How it was verified (measured)

1. **Tests:** `test/perf1.test.ts`, 14 tests.
   - **Stated:** I wrote these after the code, not before. To show they test the change, I ran fix-off checks (each file restored afterwards):

     | Fix removed | Failing tests |
     |---|---|
     | The bridge never uses `streamSimple` | 4 |
     | Cheap default not `low` | 3 |
     | `IdleTimer.cancel` does nothing | 2 |
     | No one-at-a-time check in `idleCompile` | 1 |
     | `minTurns` ignored | 1 |
     | No vocabulary check on the audit field | 1 |
     | `stop()` no longer blocks `arm()` | 0 |

     The last one is also guarded by the fire callback's own `#stopped` check, so stop still works; it is a double guard.
2. **Existing tests unchanged.** pi-m1 and pi-m2 use a fake registry without `streamSimple`, so they exercise the fallback path.
3. **tsconfig** now includes `adapters/pi/idle.ts`, so it is typechecked.
4. **Final run:**
   - `npm test` passes **589/589**;
   - `npm run typecheck` exits 0;
   - the e2e prints `E2E PASS` with the new reasoning checks.
5. **Real Pi** refuses `VALISE_COMPILE_REASONING=turbo` at load. Fake provider, unreachable URL; no model call.

### Tests in `test/perf1.test.ts`

- **Bridge:**
  - defaults: cheap → `streamSimple` with `low`, main → `complete()`;
  - `off` → no level; main configured to `medium`; cheap `default` → `complete()`;
  - no `streamSimple` → `complete()`;
  - a `streamSimple` failure → `thrown`.
- **Env:** unset or empty means the default; every value; case; invalid values for both variables are ConfigErrors naming the variable.
- **Audit:**
  - a real `compile()` through the bridge: extract/merge rows `low`, profile rows `default`;
  - `inspect compile-calls` prints the level and the by-level line;
  - a junk level is not written.
- **IdleTimer (fake clock):**
  - it fires once at 45 s, not at 44.999 s;
  - re-arming restarts the countdown;
  - cancel (the user typed) means no fire;
  - stop cancels and blocks later arms;
  - delay 0 is off.
- **idleCompile:**
  - nothing below `minTurns`; it starts at `minTurns`; nothing when everything is compiled;
  - while one runs, another `idleCompile` and a `turn()` background compile return null, with one extract only;
  - `endSession` waits for it.

## Files

| File | Change |
|---|---|
| `adapters/pi/model.ts` | Reasoning per tier through `streamSimple`, fallback, `reasoningFromEnv`, the level in `callUsage` |
| `adapters/pi/idle.ts` (new) | `IdleTimer` |
| `adapters/pi/index.ts` | Env parsing, timer wiring, `compileEveryTurns: 8`, header |
| `packages/core/src/hooks.ts` | `idleCompile` |
| `packages/core/src/compile/model.ts` | `REASONING_LEVELS`, `ReasoningLevel`, `CallUsage.reasoning_level` |
| `packages/core/src/compile/compile.ts` | The `reasoning` field in `compile_call` |
| `packages/core/src/control/cli.ts` | `inspect compile-calls` prints it |
| `packages/core/tsconfig.json` | Includes `idle.ts` |
| `lab/pi/e2e/fake-provider.ts` | Stub model `reasoning: true` |
| `lab/pi/e2e/e2e.mjs` | Reasoning checks |
| `packages/core/test/perf1.test.ts` (new) | 14 tests |

## Launch notes for the Test session

New env (all optional; the defaults apply when unset):

```bash
VALISE_COMPILE_REASONING=low      # extract/merge/rewrite: default|off|minimal|low|medium|high (Grok 4.7: off/minimal clamp to low)
VALISE_PROFILE_REASONING=default  # profile: same values; default = the model's own
VALISE_IDLE_COMPILE_S=45          # 0 = no idle compile
VALISE_IDLE_MIN_TURNS=2
VALISE_COMPILE_EVERY_TURNS=8
```

To compare with run 5's behaviour:

```bash
VALISE_COMPILE_REASONING=default VALISE_IDLE_COMPILE_S=0 VALISE_COMPILE_EVERY_TURNS=20
```

Per-call levels show in:

```bash
valise inspect compile-calls
```

**For a fair idle-compile test**, the tester should leave pauses over 45 s after some replies. With `-p` / scripted turns that exit right away, the timer never fires: shutdown stops it.

## Doc lines to change (for the orchestrator; not edited)

- **parameters.md:**
  - Pi adapter `compile_every_turns` 8 (the core default stays 20);
  - idle compile 45 s / min 2 turns;
  - cheap-tier reasoning `low`, main `default`.
- **03 §3.5** (Pi hooks): `agent_end` arms the idle timer; `before_agent_start` and `session_shutdown` clear it.
- **04 audit:** `compile_call` may carry `reasoning` (the requested level, fixed vocabulary).

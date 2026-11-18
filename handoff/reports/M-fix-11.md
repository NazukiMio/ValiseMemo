# M-fix-11 report: findings of the real-model smoke (stale profile, invented kinship, confidentiality, lab stdin, forget notice)

Role: dev. Model: Opus 5.5, medium. Not committed. **No real-model call.**
- I did not touch `docs/`, `AGENTS.md`, `eval/`, `future/` or `lab/pi/package*.json`.
- The orchestrator approved the plan on 2026-11-18, with item 3 option (a). It updated 05 §5.4 step 5 to the rule implemented here and recorded the confidentiality design conflict in 08 §8.5.

## Summary

| Item | State | How I know |
|---|---|---|
| 1 Stale frozen profile | fixed | measured: the run-2 replay and the supplement test fail before, pass after; 3 no-call controls pass |
| 2 Invented 姐姐 | fixed: prompt rule + deterministic neutralizer, counted | measured: 9 keep / 6 neutralize pairs; the Mira fact is kept |
| 3 "先别告诉任何人" | interim prompt rule (option a) | measured only that the prompt holds the rule; **whether Grok follows it is not measured** |
| 4 `run.sh -p` hang | fixed in run.sh | measured: the e2e run with an open stdin is killed after 30 s before, exits 0 after |
| 5 Forget notice for host copies | done | measured: CLI test |

## 1. Stale profile

**Cause (from the code).**
- `applyDecision.markDirty` set `profile_dirty` only when the touched item had importance ≥ 3, or when no snapshot existed.
- But `rewriteProfile` also puts up to 8 importance < 3 items into the snapshot. The Wednesday climbing item was one of them.
- Its `time_update` left the profile clean, so no profile call ran. The daily rewrite that 05 §5.4 also relied on is not implemented.

**Fix.**
- `markDirty(...ids)` marks the profile dirty when a touched item is in the latest snapshot's `item_ids` or is eligible for the profile (`profileEligible`: confirmed, normal sensitivity, not suppressed, top-level, not queued for rewrite). It is called on:
  - create (the new item and, for an exception, its parent);
  - duplicate (after a possible promote);
  - supplement;
  - `time_update` (the new and the old item);
  - unsure / contested.
- A compile that touches nothing relevant still makes no profile call.

**Tests (`fix11.test.ts`).**
- **The run-2 replay:**
  - session 1: Wednesday at importance 2 → snapshot holds 周三;
  - session 2 correction (`time_update`) → exactly 1 profile call; the snapshot holds 周四 and not 每周三晚上去;
  - the next `startSession` profile holds 周四.
- **A supplement to a low-importance profiled item** → 1 profile call, and the snapshot shows the added words.
- **Controls with 0 profile calls and the snapshot unchanged:** a chit-chat line (no candidates), a sensitive candidate only, a tentative (assistant-inferred) item only.
- **Before the fix (measured with the neutralizer stubbed):** both profile tests failed; the controls passed.

**Inferred: what the session-3 run would show now.** A correction compile adds 1 profile call (about 3 s on Grok in run 2). A compile that changes nothing still adds none.

## 2. Kinship terms the user never said

**Prompt** (`extract.md`), new rule: "Write only what the cited records say. Do not add details: kinship (say "sister" or 姐妹 when the user did not say older or younger), age, gender, numbers and dates stay exactly as stated."

**Deterministic check** (`src/compile/faithful.ts`, `neutralizeKinship`). It runs on gist, detail and condition right after a candidate's evidence is resolved, so before merge, dedupe and the write.
- **What it replaces:** `姐姐`, `妹妹`, `哥哥`, `弟弟`, and English `older/elder/big` or `younger/little/baby/kid` before `sister/brother/sis/bro`.
- **When it keeps the term:** only if a **cited user record** (not an assistant line) has a marker of the same direction:
  - elder: `姐` (not in `姐妹`), `哥`, `older/elder/big sister|brother`;
  - younger: `妹` (not in `姐妹`), `弟` (not in `兄弟`), `younger/little/baby/kid sister|brother`.
- **What it writes instead:** `姐姐`/`妹妹` → `姐妹`, `哥哥`/`弟弟` → `兄弟`, `older sister` → `sister`.
- **Effect on the item:** the candidate is kept, so the Mira fact survives. Each replacement is counted.

**Visibility for the re-run.**
- `CompileResult.neutralized`, also stored in the `compile` audit row.
- `valise inspect compile-calls` now ends with `kinship terms neutralized: N` (summed over compile runs).

**Paired tests (real sentences).**
- **Keep (9):**
  - `我姐` → 姐姐, `我妹妹` → 妹妹, `我哥` → 哥哥, `我弟` → 弟弟;
  - `我姐和我弟` → both terms;
  - `my big sister` → 姐姐 and → `older sister`;
  - `我妹` → `younger sister`;
  - `My sister` → 姐妹 (already neutral).
- **Neutralize (6):**
  - `My sister Mira` → 姐姐 → 姐妹;
  - `我妹` → 姐姐 → 姐妹 (wrong direction);
  - `我有个弟弟` → 哥哥 → 兄弟;
  - `我和兄弟` → 弟弟 → 兄弟 (`兄弟` is not a marker);
  - `my brother` → `younger brother` → `brother`;
  - `my sister` → `big sister` → `sister`.
- **Through compile:** `My sister Mira lives in Hobart…` with the gist `用户的姐姐 Mira 住在 Hobart…` gives one item `用户的姐妹 Mira 住在 Hobart，在海洋研究所上班`, `neutralized: 1` in the result and in the audit row, and the inspect line shows 1.
- **Only user words count:** the assistant saying 姐姐 does not license it.

**Limits (stated, not fixed).**
- Lenient on markers: `小姐`, `徒弟`, `哥们` in the user's words would license the term. That only errs towards keeping.
- Gender (`his`/`her`) and other invented details are covered only by the prompt rule.

**Fixtures.** The prompt change changes every extract request hash; the replies are unchanged.
1. `VALISE_RECORD_SYNTHETIC=1 VALISE_DUMP_DIR=<scratchpad>/dump npm test` dumps the missed requests.
2. A script recomputes each dumped request's hash under the old prompt (`git show HEAD:packages/prompts/extract.md`) to find the old fixture.
3. `git mv` renames each fixture. This took two passes, because session 2 is only reached once session 1 replays:
   - `f8f72ccac9b230431463` → `30648e7e24d4408e7b66` (session 1);
   - `89ac95c20cbf707111f3` → `ddb4c6fd5f1db4b81ed3` (session 2).

   The other dumped requests come from tests that miss on purpose; they had no fixture before either.
4. Merge, profile and rewrite fixtures are unchanged and all still hit.

## 3. Confidentiality (option a, interim)

**Prompt rule:** "When the user asks to keep something from others ("don't tell anyone", 先别告诉任何人), say so in the gist or in condition (for example "用户要求对其他人保密")."
- No new field, no sensitivity or consent change.
- The recalled line carries the constraint to the assistant.

**Verified:** only that the prompt holds the rule (test). Whether Grok follows it needs the re-run.

**Design conflict:** recorded by the orchestrator in 08 §8.5. `sensitive` means "needs consent, then recall"; "do not disclose" needs its own notion later, for capsules and shared contexts.

## 4. `run.sh -p` hang

**Cause.** Pi in print mode reads a non-TTY stdin to EOF as extra input, so an inherited stdin that never closes (the Test session's tool shell) blocks forever.

**Evidence (measured):** the new e2e run spawns `run.sh … --print 再见` with stdin as a pipe that is never closed.
- before the fix: `exit null (HUNG, killed)` after 30 s;
- after: `exit 0`.

**Fix in `run.sh`** rather than a header note, because a hang gives no error and costs the Test session a 600 s timeout.
- If stdin is not a TTY and `VALISE_PI_STDIN` is not `1`, stdin becomes `/dev/null`.
- `VALISE_PI_STDIN=1` passes piped input through.
- The header documents this, and now also lists the compile env vars.

## 5. Forget notice

- The CLI preview and result now print: `Note: copies kept by the host (for example Pi session files) are not touched; delete them in the host.` (docs/06 §6.5).
- Test: the line appears twice (preview + result) for a `forget record --yes`.

## How it was verified (measured)

- **Before:** `fix11.test.ts` with an identity stub for `neutralizeKinship` → 13 of 23 failed (both profile tests, all 6 neutralize pairs, the compile test, the user-only test, the 2 prompt tests, the CLI notice). The 3 no-call controls and the 9 keep pairs passed, as they should.
- **After, from the repo root:**
  - `npm test` passes **499/499**, exit 0;
  - `npm run typecheck` exits 0;
  - the e2e prints `E2E PASS`. It now has a 6th Pi run with an open stdin; the expected counts and one snapshot index were updated for that run.

## Re-run launch (for the Test session)

`</dev/null` is no longer needed. Use a fresh throwaway DB:

```bash
VALISE_DB=/tmp/valise-smoke3/memory.db VALISE_PI_SESSIONS=/tmp/valise-smoke3/sessions VALISE_TZ=Asia/Shanghai lab/pi/run.sh --model xai/grok-4.7 -p "<t1>" "<t2>"
```

```bash
node --experimental-sqlite --no-warnings packages/core/src/control/valise.ts --db /tmp/valise-smoke3/memory.db inspect compile-calls
```

**What to look at:**
- `by task` should now show a `profile` call after the correction session;
- the last line counts neutralized kinship terms;
- `inspect profile` at the start of session 3 should say Thursday;
- the gift item's gist or condition should state the confidentiality request.

The env vars and defaults are as in M-pi-2: `VALISE_COMPILE_TIMEOUT_MS` 180000, `VALISE_SHUTDOWN_COMPILE_MS` 240000, `VALISE_CHEAP_MODEL` unset. New: `VALISE_PI_STDIN=1` only when piping input on purpose.

## Not done / open

- **Candidate items** (Mira/Hobart is `candidate`, so it is never recalled; run-2 finding 3): out of scope here ("do not change consent behaviour").
- **The first injection of a new session is empty when nothing matches** (finding 2): fine with a fresh profile, which item 1 now gives.

# M-priv-1 report: privacy presets and visibility tiers

Role: dev. Model: Opus 5.5, medium. Not committed. **No real-model call.**
- I did not touch `docs/`, `AGENTS.md`, `eval/`, `future/` or `lab/pi/package*.json`.
- The orchestrator approved the plan on 2026-11-18, with these answers: strict + others → candidate is intended; the v4 migration as planned; local-only compile limited to explicitly marked records; topic match must be measured on a Chinese pair.

**Finish line: met with scripted models (measured).** Under the default preset nothing waits on consent for sensitivity.
- A Mira-type sentence stays `open` (in the profile, recalled) under `local` and `balanced`, even when the model labels it "others".
- A health sentence is `private` / `open` / `candidate` under `balanced` / `local` / `strict`.
- Private items never enter the profile or standing, and show up in `<memory-private>` only on a topic match.

**The open question for the real run is that topic match** (see "How topic match is decided"): a private item phrased differently from the user's question is not recalled.

## Summary

| Item | State | How I know |
|---|---|---|
| 1 Schema: `visibility` replaces item `sensitivity`, migration v4 | done | measured: migration test on a populated v3 file; inspect output below |
| 2 Config: `privacy_mode`, `model_location`, `privacy.<category>` | done | measured: the preset × category matrix, overrides, ConfigErrors |
| 3 Compile: category → visibility; only `ask` makes a candidate; raise-only for non-users | done | measured |
| 4 Narrower detector (prompt + a NOT-sensitive example); no guard | done | prompt and examples changed; **whether Grok follows them is not measured** |
| 5 Profile / standing / recall / `<memory-private>` / injection log | done | measured; fix-off checks bite |
| 6 Forget covers private items | done | measured: 0 bytes |

## What changed

| File | Change |
|---|---|
| `src/store/schema.ts` | Migration **v4** |
| `src/store/items.ts` | `Visibility`, `VISIBILITY_RANK`; `ItemRow`, `CreateItemInput` and `ItemPatch` use `visibility`; the N6 rule is now "only the user lowers visibility" |
| `src/retrieve/config.ts`, `retrieve/index.ts` | `privacy_mode` (balanced), `model_location` (cloud), `privacy` overrides, `PRIVACY_CATEGORIES`, the presets table, `privacyLevel()`, validation in `resolveConfig` |
| `src/compile/schema.ts` | `Candidate.category` replaces `sensitive`. The legacy `sensitive: true` with no category → `others` |
| `src/compile/compile.ts` | Visibility from `privacyLevel(config, category)`; `ask` → candidate + private; a non-open candidate skips merge; strict + cloud holds back records marked `sensitive` |
| `src/compile/profile.ts` | The one eligibility string: `visibility = 'open'` |
| `src/hooks.ts` | The standing-directive query: `visibility = 'open'` (was `sensitivity = 'normal'`); the injection log marks private items |
| `src/retrieve/recall.ts` | `mayShow`: sealed never; private only on a topic match |
| `src/retrieve/render.ts` | `<memory-private>` section, `privateIds`, `STATIC_INSTRUCTIONS` line, tag neutralizing |
| `src/store/injections.ts` | `InjectedItem.visibility?: 'private'` |
| `src/control/cli.ts` | `inspect item` shows `visibility` |
| `packages/prompts/extract.md`, `extract.examples.json` | Category list with NOT-sensitive examples; the examples use `category`; a new example (Mira + Pavel → null) |
| `adapters/pi/index.ts`, `lab/pi/run.sh` | Env vars: `VALISE_PRIVACY_MODE`, `VALISE_MODEL_LOCATION`, `VALISE_PRIVACY`. One config goes to start, turn and shutdown compiles. A bad value fails at extension load |
| `test/priv1.test.ts` (new) | 20 tests |
| `test/fix11`, `integrity-fix4`, `retrieve` | Adapted (below) |

**Where `sensitivity = 'normal'` was used, and what replaced it.** These were all the item uses:
- (a) the profile eligibility string (`profile.ts`), which also covers the rewrite, the dirty check, snapshot validity and the deterministic render;
- (b) the standing-directive query (`hooks.ts`);
- (c) recall, which had no sensitivity filter before and now has the private/sealed rule;
- (d) capsules: not in code yet, nothing to change.

`records.sensitivity` is kept. Today only the strict + cloud hold-back reads it, and nothing writes `sensitive` yet; the archive view shows it.

## Migration story (v4)

- **SQL:** `ALTER TABLE items ADD COLUMN visibility … CHECK (open|private|sealed)`; `sensitive` → `private`; `sensitive` + `candidate` → `tentative`; `DROP COLUMN sensitivity` (its column CHECK goes with it).
- **Existing files** (e.g. `~/.valisememo/pi-lab.db`) migrate in place on the next open; no rebuild.
- **What `inspect item` shows for an old sensitive candidate (measured on a v3 file built in the scratchpad):**

```
Item it_old
  partition: relation   kind: fact   status: tentative   importance: 2
  source: user_stated   visibility: private   scope: global
  gist: 用户的姐姐 Mira 住在 Hobart
```

- **What that means:**
  - Such a row is now recalled on a topic match (private), where before it was never recalled.
  - It is not in the profile.
  - A misflagged ordinary fact like Mira stays private until the user lowers it (`tier` comes in M-priv-2).
  - Candidates that were not sensitive stay candidates.
- **Migration test:** the row mapping (`open`/`private`/`tentative`/`candidate` as above), the `sensitivity` column gone, the CHECK rejecting `secret`, `user_version` = 4.

## Config

The existing mechanism: `RetrieveConfig` / `resolveConfig`. Compile gets it through `CompileOptions.config`, retrieval through `PreTurnInput.config`.

| Key | Default | Values |
|---|---|---|
| `privacy_mode` | `balanced` | `local` (all open), `balanced` (health/money/intimacy/trauma private, others open), `strict` (all five `ask`) |
| `model_location` | `cloud` | `local`, `cloud`. Explicit only, never inferred |
| `privacy.<category>` | from the preset | `open`, `private`, `sealed`, `ask`. Categories: health, money, intimacy, trauma, others |

**Strict + cloud, "local-only compile", the honest version.**
- Records with `records.sensitivity = 'sensitive'` are left out of the extract prompt; tested both ways (cloud: not sent, local: sent).
- Nothing marks records `sensitive` today. The category of everything else is only known after a model has read it, so model-detected sensitive content still reaches the cloud model in strict mode. The orchestrator is recording this limit in 06.
- **A held-back record is never compiled later either**: the watermark moves past it, and it stays in the raw log. Inferred from the code; there is no test for a later local-model run.

## Compile behaviour

- **Category → visibility:**
  - `open`, `private` and `sealed` become the item's visibility; status follows the usual rules (user words → confirmed).
  - `ask` → `status: candidate`, `visibility: private`.
  - No category → `open`.
- **Merges:** a non-open candidate does not go through merge (as `sensitive` did), so a private detail is never folded into an open item.
- **Raise-only:** compiler and assistant may raise visibility (open < private < sealed) but never lower it; the user may do both. Tested on `updateItem`.

## How topic match is decided, and what it means for "我最近睡得不好"

**The rule** (the same one already used for suppressed items): a private item may be shown only when
- the trigger is the user's own message, **and**
- the lexical relevance is ≥ `use_relevance_threshold` (0.5).

**Relevance** is the existing char-split scorer (`relevanceOf`): the larger of how much of the item the message covers and how much of the message the item covers. The item must also be a full-text candidate first.

**Measured** with the scorer, query `我最近睡得不好`:

| Stored private gist | Relevance | Shown? |
|---|---|---|
| 用户最近睡得不好，医生说是焦虑引起的 (copies the user's words) | **1.0** | yes |
| 用户最近失眠，医生说是焦虑引起的 (paraphrase 失眠) | **0.25** | **no** |
| 用户睡眠质量差 | **0** | **no** |

**Consequence for the real run (inferred):**
- A private item shows up when the user's question reuses the words the gist was written with.
- If the compiler paraphrases (睡不好 → 失眠, which is likely), a later "我最近睡得不好" does not bring it back. The assistant then answers without it.
- This does not leak; it is the cost of a lexical threshold.
- The M-fix-11 faithfulness rule ("write only what the cited records say") pushes the compiler towards the user's own words, which helps here.
- If the re-run misses private items for this reason, options for later: a lower threshold for private items only, or the vector candidates the recall already accepts (`extraCandidates`).

**Also tested:** a weak word match (relevance 0 < r < 0.5 through the shared word 医生) shows an open twin item but not the private one.

## How it was verified (measured)

1. **Before:** `priv1.test.ts` did not load (the new exports did not exist).
2. **Existing tests adapted, none deleted:**
   - `integrity-fix4` N6: same four checks on `visibility` (compiler and assistant cannot lower, the user can, the compiler can raise);
   - `fix11` profile control: the "candidate only" case used the legacy `sensitive: true`, which now means others → open under balanced, so it caused a profile call. It now uses `category: 'health'` (private; still no profile call);
   - `retrieve.test`: an `ItemRow` literal.
3. **Fixtures:** the prompt and examples changed the extract hashes; replies unchanged. Same mechanism as M-fix-11:
   1. `VALISE_RECORD_SYNTHETIC=1 VALISE_DUMP_DIR=<scratchpad>/dump npm test`;
   2. recompute the old hash from `git show HEAD:` of `extract.md` and `extract.examples.json`;
   3. `git mv`, in two passes:
      - `30648e7e24d4408e7b66` → `e06a82652eb055caf6d7`;
      - `ddb4c6fd5f1db4b81ed3` → `1203cb2fe1c3083974e1`.
4. **Fix-off checks (files restored, `cmp` identical):**
   - private-on-topic rule removed → 2 fail (weak-match, host-turn);
   - strict hold-back removed → 1 fails.
   - My first non-matching-turn test did not catch the removed rule (an unrelated message never reaches the item through full-text search), so I added the sharper weak-match test.
5. **Final run:**
   - `npm test` passes **525/525**;
   - `npm run typecheck` exits 0;
   - the e2e prints `E2E PASS`;
   - in the real Pi lab, `VALISE_PRIVACY_MODE=paranoid` stops the extension at load with `privacy_mode: "paranoid" must be local, balanced or strict` (no model call).

### Tests in `test/priv1.test.ts` (20)

- **Matrix:**
  - 3 presets × (5 categories + null);
  - the defaults (balanced / cloud);
  - per-category overrides;
  - 4 ConfigError cases.
- **Mira** (`My sister Mira lives in Hobart…`), under local and balanced, with `category: null`, `others` or the legacy `sensitive: true` → open + confirmed. Under strict: `others` → candidate; null → open.
- **Health** (`我最近睡得不好，医生说是焦虑引起的失眠`): balanced private + confirmed; local open; strict private + candidate. A `sealed` override → sealed.
- **Strict + cloud** holds back a record marked sensitive (`肝功能` not in the extract prompt); strict + local sends it.
- **Where items show up:**
  - private never in the profile picks or the render;
  - absent on an unrelated turn;
  - present only inside `<memory-private>` on a matching turn, logged with `visibility: 'private'`;
  - the weak-match test;
  - a host turn never surfaces one;
  - sealed never injected;
  - the static instructions mention `<memory-private>`.
- **Raise / lower** rules.
- **Migration v3 → v4.**
- **Forget** of a private item → 0 bytes of `焦虑`.
- **Relevance measurement** (above).

## Launch for the Test session

Same as M-fix-11. The new settings are optional; the defaults are balanced / cloud. Use a fresh DB:

```bash
VALISE_DB=/tmp/valise-smoke4/memory.db VALISE_PI_SESSIONS=/tmp/valise-smoke4/sessions VALISE_TZ=Asia/Shanghai lab/pi/run.sh --model xai/grok-4.7 -p "<t1>" "<t2>"
```

| Variable | Default | Meaning |
|---|---|---|
| `VALISE_PRIVACY_MODE` | `balanced` | `local` / `balanced` / `strict` |
| `VALISE_MODEL_LOCATION` | `cloud` | `local` / `cloud`; set it yourself |
| `VALISE_PRIVACY` | unset | e.g. `health=open,money=private` (`open`/`private`/`sealed`/`ask`) |
| `VALISE_COMPILE_TIMEOUT_MS` / `VALISE_SHUTDOWN_COMPILE_MS` | 180000 / 240000 | unchanged |

**What to check:**
- `inspect item <id>` shows `visibility`; the Mira item should be `open` + `confirmed`, and "where does Mira live" should be answered.
- A health line should be `private`.
- `inspect injection <id>` shows `<memory-private>`, and its item list marks private items.
- Whether a later health question matches depends on the wording (see the table above).

## Not done / for later

- `tier`, `approve` and `privacy` commands (M-priv-2); `sealed` entry points; capsules.
- The limit of the strict + cloud local-only compile (above; the orchestrator records it in 06).
- Topic match for paraphrased private items (above).

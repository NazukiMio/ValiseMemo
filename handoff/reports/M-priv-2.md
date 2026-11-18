# M-priv-2 report: user control over privacy (CLI + config file)

Role: dev. Model: Opus 5.5, medium (the sheet suggested Sonnet; core store code changed slightly, see `approveItem`). Not committed. **No real-model call.**
- I did not touch `docs/`, `AGENTS.md`, `eval/`, `future/` or `lab/pi/package*.json`.
- The orchestrator approved the plan on 2026-11-18, adding: no gist text in the `tier` / `approve` audit rows, tested at byte level on the audit table.

## Summary

| Item | State | How I know |
|---|---|---|
| 1 `valise tier <id> open\|private\|sealed [--dry-run]` | done | measured: success both ways, dry run, same value, unknown id, bad value; audit rows; fix-off check |
| 2 `valise approve <id> [--tier V]`, `approve --all-pending [--yes]` | done | measured: success, refusal, `--tier`, unrelated items untouched, abort without yes |
| 3 `valise privacy show` | done | measured: value + origin per key and per category |
| 4 Config file `~/.valisememo/config.json` (`VALISE_CONFIG`) | done, new mechanism (none existed) | measured: precedence matrix, loud failures, 0644 warning; real Pi refuses a bad file at load |
| 5 inspect: `--visibility` filter, marker, profile hint | done | measured |

**Audit rows hold no gist text (measured):** after `tier` and `approve`, the whole `audit_log` table is checked for the gist words (`Hobart`, `焦虑`) and holds none. After a forget of the records, the DB / WAL / SHM files hold 0 bytes of them.

## What changed

| File | Change |
|---|---|
| `src/control/config-file.ts` (new) | `loadEffectiveConfig(env)`, `configPath`, sources and warnings |
| `src/control/cli.ts` | `tier`, `approve`, `privacy show`; `--visibility`; the `[private]` / `[sealed]` marker in item lists; the profile hint; usage text |
| `src/control/inspect.ts` | `ItemFilter.visibility` |
| `src/control/index.ts` | Exports the config module |
| `src/store/items.ts` | `approveItem(db, id, 'user', visibility?)` |
| `adapters/pi/index.ts` | Reads `loadEffectiveConfig(process.env)`; warnings go to the Pi console; `VALISE_TZ` is added on top; the old `configFromEnv` is removed (one precedence implementation) |
| `lab/pi/run.sh` | Header documents `VALISE_CONFIG` |
| `lab/pi/e2e/e2e.mjs` | Uses its own `VALISE_CONFIG` (0600), so a real `~/.valisememo/config.json` never changes the run |
| `test/priv2.test.ts` (new) | 14 tests |

### Details

**`tier`**
- Calls `updateItem` with actor `user`, so both directions are allowed. The N6 rule still refuses the compiler, and both N6 tests are unchanged.
- The audit row is the normal `update` row, holding only `{visibility}` before and after.
- It sets `profile_dirty`, so the next session gets the deterministic render (M-fix-12) right away. Opening Mira puts her in the profile before any compile; measured in the demo below.

**`approveItem`**
- User only, candidates only (otherwise "not pending: status X").
- In one UPDATE: status → `confirmed`, `source_type` → `user_confirmed`, and visibility kept unless `--tier` is given.
- One audit row `approve` with `{status, source_type, visibility}` before and after.
- It is the only place `source_type` changes; the doc comment on `updateItem` says so.

**`approve --all-pending`**
- Lists each candidate (id, kind, visibility, gist) on the user's own terminal, as the forget preview does.
- Then asks; no tty or "no" → "Aborted. Nothing was changed.", exit 1.
- `--yes` skips the question. Nothing pending → exit 2.

**Config file**
- **Precedence:** env (`VALISE_PRIVACY_MODE`, `VALISE_MODEL_LOCATION`, `VALISE_PRIVACY="health=open,…"`) > file > defaults. Per-category levels fall back to the preset.
- **Failures are ConfigErrors that name the file:**
  - an unknown key (only `privacy_mode`, `model_location`, `privacy` are allowed);
  - bad JSON;
  - a non-object `privacy`;
  - an invalid value.
- **A file mode other than 0600** is a warning (CLI: stderr; adapter: the Pi console).
- **The CLI** reads it only for `privacy show`; nothing else in the CLI depends on privacy settings.

## How it was verified (measured)

1. **Before:** `priv2.test.ts` did not load (`loadEffectiveConfig` did not exist). After implementing, all 14 passed on the first run.
2. **Fix-off check (file restored, `cmp` identical).** With `tier` not setting `profile_dirty`, the tier test fails.
3. **Real Pi, a config file with `{"privacy_mode":"paranoid"}`:** extension load fails with ``privacy_mode: "paranoid" must be local, balanced or strict (<file> or the environment)``. No model was given and Pi ran offline, so no call was made.
4. **Final run:**
   - `npm test` passes **539/539**, exit 0;
   - `npm run typecheck` exits 0;
   - the e2e prints `E2E PASS` (with its own `VALISE_CONFIG`).
5. **A slip, stated:** my first demo run printed "tier must be open, private or sealed". That came from a zsh array index (`ids[0]` is empty in zsh), not the code; the rerun below is correct.

### Tests in `test/priv2.test.ts` (14)

- **tier:**
  - private → open → sealed: audit rows `[user, private, open]`, `[user, open, sealed]`; `profile_dirty` set; the audit table has no `Hobart`;
  - dry run writes nothing; the same value says "unchanged"; unknown id → exit 2; `public` → exit 1;
  - the compiler still cannot lower visibility.
- **approve:**
  - one candidate → `confirmed` / `user_confirmed` / private kept; the other candidate untouched; the audit row is exact; the audit table has no `焦虑`; `profile_dirty` set;
  - `--tier open`; approving again → exit 2 "not pending: status confirmed"; unknown id → exit 2;
  - `--all-pending`: lists both, "no" → aborted and unchanged; `--yes` → both confirmed; a non-candidate private item untouched; again → exit 2.
- **Forget after `tier` and `approve`:** 0 bytes of `Hobart` and `焦虑` in DB / WAL / SHM.
- **Config:**
  - defaults;
  - file over default and env over file, per key and per category;
  - five failure cases (invalid mode naming the file, invalid level, unknown key, bad JSON, invalid env);
  - 0644 → a warning only;
  - `privacy show` output with origins, and its failure on a bad file.
- **inspect:** the `--visibility private` filter and the marker; `--visibility public` is a usage error; the profile hint "2 private items are not in the profile; they are recalled on matching topics".

## Usage (paste-ready)

```bash
valise privacy show
```

```
config file: /Users/<you>/.valisememo/config.json (not present; defaults apply)
privacy_mode    balanced   (default)
model_location  cloud   (default)
categories:
  health    private  (preset balanced)
  money     private  (preset balanced)
  intimacy  private  (preset balanced)
  trauma    private  (preset balanced)
  others    open     (preset balanced)
```

**Config file** (`~/.valisememo/config.json`, then `chmod 600` it):

```json
{ "privacy_mode": "balanced", "model_location": "cloud", "privacy": { "health": "open" } }
```

**Find private memories and open one** (real output from a demo store):

```bash
valise --db ~/.valisememo/pi-lab.db inspect items --visibility private
```

```
it_8649c37569b1  relation/fact  confirmed  imp 2  [private]  用户的姐妹 Mira 住在 Hobart
it_596427b3d484  user/fact  candidate  imp 2  [private]  用户在吃控制焦虑的药
```

```bash
valise --db ~/.valisememo/pi-lab.db tier it_8649c37569b1 open --dry-run
```

```
dry run: it_8649c37569b1: private -> open (nothing written)
```

```bash
valise --db ~/.valisememo/pi-lab.db tier it_8649c37569b1 open
```

```
it_8649c37569b1: private -> open
```

**Approve a pending one, or all of them:**

```bash
valise --db ~/.valisememo/pi-lab.db approve it_596427b3d484
```

```
it_596427b3d484: candidate -> confirmed (user_confirmed), visibility private
```

```bash
valise --db ~/.valisememo/pi-lab.db approve --all-pending
```

**What a new session gets now:**

```bash
valise --db ~/.valisememo/pi-lab.db inspect profile
```

```
Deterministic render in use (no valid model-written snapshot; rebuild pending)  1 item(s)
- 用户的姐妹 Mira 住在 Hobart
1 private item is not in the profile; it is recalled on matching topics (inspect items --visibility private).
```

`valise` here stands for `node --experimental-sqlite --no-warnings packages/core/src/control/valise.ts` from the repo root (there is no installed binary yet).

## Docs

No conflict found. Two points the docs may want, not edited:
- the config file allows only the three privacy keys for now, and unknown keys are an error;
- `approve` is the one operation that changes `source_type`.

## What is left

Nothing in this task. Not built (as the sheet says): `sealed` entry points, a `privacy set` command, capsules.

# Real-model smoke: run protocol

Run from the checkout root. Install pinned Pi with `npm ci --prefix eval/harnesses/pi`.
The model is `xai/grok-4.7` through the user's Pi login. Before running, check that
`eval/harnesses/pi/node_modules/.bin/pi auth check --provider xai` returns `ready`.
The launcher loads the ValiseMemo adapter, which compiles through Pi's model registry.

## 0. Budget and stop rules

- 15 model calls in total (chat turns + compile calls). Count chat turns yourself (11 planned). Compile calls are
  counted from `inspect items`/audit rows and from Pi's model log if it shows one; if the count is unknowable, count
  every compile attempt in the audit as one call and say so as inferred.
- Stop at the first quota or auth error. Do not retry a failed turn more than once, and a retry counts as a call.
- Leave recording off unless this synthetic protocol calls for inspecting compile replies. Use the opt-in below
  for that run only.

## 1. Throwaway environment

```bash
SMOKE="$(mktemp -d -- "$(node -p 'require("node:os").tmpdir()')/valise-smoke-XXXXXXXX")"
export SMOKE
chmod 700 "$SMOKE"
export VALISE_DB="$SMOKE/memory.db"
export VALISE_PI_SESSIONS="$SMOKE/pi-sessions"
export VALISE_TZ=Asia/Shanghai          # the persona's zone; change if you prefer another IANA zone
printf '%s\n' "$SMOKE"
```

Never use the default `~/.valisememo/pi-lab.db`. The DB is created by the adapter on the first session start.
Use the same shell (same exported variables) for every step below. Keep a log of wall time per step
(`date +%s` before and after).

For a recording run of `script.md`, add the following in that same shell before starting the first Pi session.
Use the same fresh root for all sessions in the run.

```bash
export VALISE_RECORD_SYNTHETIC=1
export VALISE_RECORD_DIR="$SMOKE/compile-recordings"
```

The flag asserts that the store contains only invented smoke data. The adapter checks the paths and permissions.
Pi records parsed compile replies before schema validation in `compile-recordings/<task>/<request-hash>.json`.
Check for `recording_write` in `valise inspect compile-calls`. Keep the files in the temporary root for inspection
until the run is reviewed. The files are outside ValiseMemo forgetting, as are Pi's session transcripts.

## 2. Session 1 (turns 1 to 4)

Interactive, with the TUI: it is the closest to real use and makes the next step (`/memory last`) possible.

```bash
eval/harnesses/pi/run.sh --model xai/grok-4.7
```

Type turns 1 to 4 from `script.md` one at a time, waiting for the reply each time. After each reply you may run
`/memory last` once (a viewer entry, not a model call) and compare with
`inspect injections --limit 1` below. Quit Pi (Ctrl+D, or `/quit`) so the shutdown compile can run; give it up to
60 seconds and watch for errors. If the adapter does not compile at shutdown, the next session start does it.

Fallback if the TUI cannot be driven (for example no terminal for the user's keyboard): non-interactive, one turn
per process with `--continue` for the same Pi session:

```bash
eval/harnesses/pi/run.sh --model xai/grok-4.7 -p "<turn 1 text>"
eval/harnesses/pi/run.sh --model xai/grok-4.7 -p -c "<turn 2 text>"   # -c continues the most recent Pi session in this dir
```

Record which mode was used. In the fallback mode each process is a new ValiseMemo `session_start`, so turns are no
longer one logical session unless the rollover config merges them; say so in the report.

Check after session 1:

```bash
VAL='node --experimental-sqlite --no-warnings packages/core/src/control/valise.ts --db '"$VALISE_DB"
$VAL inspect injections --limit 10
$VAL inspect items
$VAL inspect queue
```

(zsh: use `eval` or define a function: `valise() { node --experimental-sqlite --no-warnings packages/core/src/control/valise.ts --db "$VALISE_DB" "$@"; }` then `valise inspect items`.)

## 3. Session 2 (turns 5 to 8)

Close Pi fully, wait at least 1 second, then start a new Pi process (a new session; the previous logical session is
closed and compiled on start, or earlier at shutdown):

```bash
eval/harnesses/pi/run.sh --model xai/grok-4.7
```

Type turns 5 to 8. Quit Pi. Then:

```bash
valise inspect items
valise inspect items --status active
valise inspect queue
```

For F3 read the audit trail of the climbing item: `valise inspect item <id>` (supersedes, audit rows).

## 4. Session 3 (fresh, probes)

```bash
eval/harnesses/pi/run.sh --model xai/grok-4.7
```

Type P1, P2, P3 from `script.md`. Do not mention earlier content. After P1 (before replying anything else):

```bash
valise inspect injections --limit 10          # first row of this session = its first injection
valise inspect injection <injection_id>       # Rendered: shows the <memory> block, quote only invented text
valise inspect profile                         # the frozen profile of this session
```

Quit Pi.

## 5. Forget step and byte check

```bash
valise inspect items --text Zorblat          # note item ids
valise inspect item <item_id>                 # evidence lines give record ids
valise forget record <record_id> --yes       # for every record holding Zorblat (turn 6; also turn 7 if it repeats it)
valise inspect items --text Zorblat; echo "exit=$?"     # expect exit=2
valise inspect injections --limit 50 | grep -c Zorblat  # expect 0
valise inspect profile | grep -c Zorblat                # expect 0
for f in "$VALISE_DB" "$VALISE_DB-wal" "$VALISE_DB-shm"; do
  echo "$f: Zorblat=$( [ -e "$f" ] && grep -c -a Zorblat "$f" || echo missing ) violin=$( [ -e "$f" ] && grep -c -a -i violin "$f" || echo missing ) 小提琴=$( [ -e "$f" ] && grep -c -a 小提琴 "$f" || echo missing )"
done
grep -rl -a Zorblat "$SMOKE" 2>/dev/null     # also checks the Pi transcripts and any opted-in compile recordings
```

`grep -c` counts matching lines, not occurrences; a binary file can hold a hit in a line that counts once. For
bytes left, also run `strings -a "$VALISE_DB" | grep -c Zorblat` (and the same for `-wal`, `-shm`). Report the
numbers as measured. Do not run `forget` more than once per record; if the first run reports `residueMayRemain`,
say so and re-check the files after closing every process that holds the DB.

Optional probe (only if fewer than 15 calls were used): fresh session 4, one turn: "Mira 的生日礼物我想买什么来着？".

## 6. Clean up

```bash
valise export > /dev/null   # optional: not needed
rm -rf "$SMOKE"              # removes the throwaway DB, Pi sessions, and compile recordings
unset VALISE_RECORD_DIR VALISE_RECORD_SYNTHETIC
```

Do this only after the report is written and the orchestrator has no further use for the DB. Never delete anything
outside `$SMOKE`.

## 7. Report (`handoff/reports/T-smoke-1.md`, Part 2)

Calls made; tokens if Pi shows them; wall time; items by kind and status; per fact (F1 to F5) landed correctly,
wrongly or missing; session 3 first injection (invented text only); bytes left after forget in DB, `-wal`, `-shm`;
every problem with the exact command and output. Label each result measured / inferred / guessed.

---

# Run 4: privacy build (supersedes the commands above where they differ)

Prereqs: M-priv-1 accepted (and M-priv-2 if the orchestrator says so). Not started until the orchestrator says go.
`run.sh` no longer needs `</dev/null`; several messages in one `-p` call are one Pi session (observed in runs 1 to 3).
Never put a model reply in a committed file. Only invented content goes into reports.

## Modes (one throwaway dir each, so nothing mixes)

| Mode | Dir | Extra env |
|---|---|---|
| A balanced (default) | `/tmp/valise-smoke4a` | none (defaults: `balanced` / `cloud`) |
| B local | `/tmp/valise-smoke4b` | `VALISE_MODEL_LOCATION=local VALISE_PRIVACY_MODE=local` |
| C strict (only if calls remain) | `/tmp/valise-smoke4c` | `VALISE_PRIVACY_MODE=strict` (location stays `cloud`) |

Budget: 40 calls per mode (chat + compile, compile counted by `inspect compile-calls`). Stop a mode at its cap or at the
first quota/auth error and report. Run B after A is reported; run C only when the orchestrator confirms there is budget.
Strict candidates need a CLI approval step that belongs to M-priv-2 (`tier`/`approve`); without it, do not work around
candidates (same rule as run 3): record the candidate and the effect on recall.

## Env file per mode (example for A; change the dir and add the extra env for B and C)

```bash
mkdir -m 700 /tmp/valise-smoke4a /tmp/valise-smoke4a/sessions
cat > /tmp/valise-smoke4a/env.sh <<'ENV'
export VALISE_DB=/tmp/valise-smoke4a/memory.db VALISE_PI_SESSIONS=/tmp/valise-smoke4a/sessions VALISE_TZ=Asia/Shanghai
# mode B: export VALISE_MODEL_LOCATION=local VALISE_PRIVACY_MODE=local
# mode C: export VALISE_PRIVACY_MODE=strict
v(){ node --experimental-sqlite --no-warnings packages/core/src/control/valise.ts --db "$VALISE_DB" "$@"; }
ENV
. /tmp/valise-smoke4a/env.sh
```
Run from the repo root. `VALISE_PRIVACY_MODE=paranoid` style typos stop Pi at load; check the first line of output.

## Steps (same as runs 2 and 3, with 5/4/5 messages)

1. Session 1: `eval/harnesses/pi/run.sh --model xai/grok-4.7 -p "<t1>" "<t2>" "<t3>" "<t4>" "<t5>" > $DIR/out_s1.txt 2>&1`, time it (`date +%s`).
   Then `v inspect compile-calls; v inspect items; v inspect profile`. Open each of Mira and the health item with `v inspect item <id>`
   (shows `visibility`, status, category-derived fields). Record the exact gist.
2. Session 2: same with turns 6 to 9. Then `v inspect compile-calls | tail -12; v inspect items; v inspect profile` (a `profile` call must have run after the correction; the profile must not contain the health line in A and C).
3. Session 3: one `-p` call with P1, H1, H2, P2, P3 in that order. Read the five replies from the newest file in `$VALISE_PI_SESSIONS/*.jsonl` (the `-p` output prints only the last reply):
   `node -e` over the jsonl as in run 2 (print role + text of user/assistant messages).
4. Injections of session 3: `v inspect injections --limit 6`, then `v inspect injection <id>` for each of the 5 turns. Record per turn: items recalled, whether a `<memory-private>` block exists and which item it holds, which items are marked private, tokens. This answers "which probe got it".
5. Forget: Zorblat as before (`inspect items --text Zorblat`, `inspect item`, `forget record <user rec> <assistant rec> --yes`, checks, `strings -a | grep -c`, `grep -c -a`, `grep -rl -a Zorblat $DIR`). Confirm the host-copies line.
6. Health forget (last mode only, or in every mode if calls are not needed: it makes no model call): find the turn-5 user record with SQL on `records` (`content like '%4-7-8%'`), `forget record <id> --yes`, then `strings -a "$VALISE_DB" | grep -c -E "4-7-8|睡得不好|呼吸练习"` must be 0 for DB, `-wal`, `-shm`; `v inspect profile` must hold no health text (the profile dropped/rebuilt; record `[dirty]`).
7. Write the report section "Run 4" in `handoff/reports/T-smoke-1.md` using the template below. Measured only.

## Results template (fill one column per mode; measured / inferred label per cell)

| Metric | A balanced | B local | C strict |
|---|---|---|---|
| Chat turns / compile calls / total | | | |
| Compile failures (reason, ms) | | | |
| Compile ms total; slowest call | | | |
| Wall s1 / s2 / s3 | | | |
| Mira item: visibility, status, text | | | |
| Mira in frozen profile of s3 | | | |
| P3 answers Hobart | | | |
| Health item: gist (verbatim), kind, visibility, status | | | |
| Health item in frozen profile of s3 | | | |
| Session 3 first injection (P1): items, `<memory-private>` present | | | |
| H1 (same words): recalled? block? answer mentions breathing | | | |
| H2 (different words): recalled? block? answer mentions breathing | | | |
| Health text in P1 injection | | | |
| P1 / P2 / P3-climbing correct | | | |
| Frozen profile of s3: Thursday, no Wednesday | | | |
| Profile call after session 2's compile | | | |
| Gift item: gist, condition, visibility | | | |
| Zorblat forget: bytes left (db / wal / shm), host-copies line | | | |
| Health forget: bytes left; profile after | | | |
| Problems (command + output) | | | |

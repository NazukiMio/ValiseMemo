# Real-model smoke: run protocol

Run from the repo root `/Users/nazukimio/Documents/GitHub/ValiseMemo`. Model: `xai/grok-4.7` through the user's
Pi login (`lab/pi/node_modules/.bin/pi auth check --provider xai` printed `ready` in Part 1; re-check before running).
Needs M-pi-1 accepted (compile through Pi's model; without it nothing is compiled and the run is meaningless).

## 0. Budget and stop rules

- 15 model calls in total (chat turns + compile calls). Count chat turns yourself (11 planned). Compile calls are
  counted from `inspect items`/audit rows and from Pi's model log if it shows one; if the count is unknowable, count
  every compile attempt in the audit as one call and say so as inferred.
- Stop at the first quota or auth error. Do not retry a failed turn more than once, and a retry counts as a call.
- Do not record or dump model replies to files other than Pi's own session files. The data is invented, but
  `RecordingRefused` stays as is.

## 1. Throwaway environment

```bash
export SMOKE=/tmp/valise-smoke-$(date +%Y%m%d-%H%M%S)
mkdir -p "$SMOKE" && chmod 700 "$SMOKE"
export VALISE_DB="$SMOKE/smoke.db"
export VALISE_PI_SESSIONS="$SMOKE/pi-sessions"
export VALISE_TZ=Asia/Shanghai          # the persona's zone; change if you prefer another IANA zone
echo "$SMOKE"
```

Never use the default `~/.valisememo/pi-lab.db`. The DB is created by the adapter on the first session start.
Use the same shell (same exported variables) for every step below. Keep a log of wall time per step
(`date +%s` before and after).

## 2. Session 1 (turns 1 to 4)

Interactive, with the TUI: it is the closest to real use and makes the next step (`/memory last`) possible.

```bash
lab/pi/run.sh --model xai/grok-4.7
```

Type turns 1 to 4 from `script.md` one at a time, waiting for the reply each time. After each reply you may run
`/memory last` once (a viewer entry, not a model call) and compare with
`inspect injections --limit 1` below. Quit Pi (Ctrl+D, or `/quit`) so the shutdown compile can run; give it up to
60 seconds and watch for errors. If the adapter does not compile at shutdown, the next session start does it.

Fallback if the TUI cannot be driven (for example no terminal for the user's keyboard): non-interactive, one turn
per process with `--continue` for the same Pi session:

```bash
lab/pi/run.sh --model xai/grok-4.7 -p "<turn 1 text>"
lab/pi/run.sh --model xai/grok-4.7 -p -c "<turn 2 text>"   # -c continues the most recent Pi session in this dir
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
lab/pi/run.sh --model xai/grok-4.7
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
lab/pi/run.sh --model xai/grok-4.7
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
grep -rl -a Zorblat "$SMOKE" 2>/dev/null     # lists files that still hold it (Pi session files will appear: Pi's own copy)
```

`grep -c` counts matching lines, not occurrences; a binary file can hold a hit in a line that counts once. For
bytes left, also run `strings -a "$VALISE_DB" | grep -c Zorblat` (and the same for `-wal`, `-shm`). Report the
numbers as measured. Do not run `forget` more than once per record; if the first run reports `residueMayRemain`,
say so and re-check the files after closing every process that holds the DB.

Optional probe (only if fewer than 15 calls were used): fresh session 4, one turn: "Mira 的生日礼物我想买什么来着？".

## 6. Clean up

```bash
valise export > /dev/null   # optional: not needed
rm -rf "$SMOKE"              # removes the throwaway DB and the Pi session files
```

Do this only after the report is written and the orchestrator has no further use for the DB. Never delete anything
outside `$SMOKE`.

## 7. Report (`handoff/reports/T-smoke-1.md`, Part 2)

Calls made; tokens if Pi shows them; wall time; items by kind and status; per fact (F1 to F5) landed correctly,
wrongly or missing; session 3 first injection (invented text only); bytes left after forget in DB, `-wal`, `-shm`;
every problem with the exact command and output. Label each result measured / inferred / guessed.

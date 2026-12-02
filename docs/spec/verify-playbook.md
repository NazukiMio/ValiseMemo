# Verify playbook (cold start, read-only on the repo)

For a fresh reviewer or session. Run from the repo root. Everything writes only under `$VP`; nothing touches a real store,
`~/.valisememo`, or a Hermes profile. No step calls a real model unless a human approves F9. Needs Node >= 24, `sqlite3`.
Record for every step: the command, its exit code, and the output lines named under "expect". Say which results are
measured here and which are known gaps.

## Start and clean up

```sh
export VPB="$(mktemp -d)"; echo "$VPB"; export VP="$VPB/vp" && mkdir -p "$VP" && export VALISE_STORE="$VP/memory.db"
hook() { printf '%s' "$1" | node --no-warnings packages/claude-code/hooks/hook.mjs; echo " [exit=$?]"; }
stop() { node --no-warnings --input-type=module -e "const {callService}=await import('./packages/core/src/service/client.ts'); await callService(process.argv[1],'shutdown',{},{spawn:false}).catch(()=>{})" "$1"; }
# cleanup, always, at the end; then delete the directory printed above by its literal path:
find "$VP" -name '*.db' | while read -r s; do stop "$s"; done; sleep 1; pgrep -fl "valised.mjs.*$VP" || echo "no daemon left"
```

## Feature map

**F0 Suite and machine check.** `npm test`, `npm run typecheck`, `npx valise doctor`.
Expect: all exit 0. Core reports 0 fail; the 10 skips are known (8 `KNOWN_GAP` F2 in `test/compile/`, 2 need sqlite-vec
in `test/retrieve/hybrid.test.ts`). Doctor prints PASS for node, node:sqlite, daemon. After `npm test`,
`pgrep -fl valised.mjs` lists no daemon left by the suite.

**F1 Claude Code hook round trip (daemon autostart).**
```sh
hook '{"hook_event_name":"SessionStart","session_id":"s1","source":"startup"}'
hook '{"hook_event_name":"UserPromptSubmit","session_id":"s1","prompt":"以后推荐菜谱请避开花生。数据库密码：Hunter2pass!，token: sk-ant-abcdefghijklmnopqrstuvwx，帮我查一下157392号文件"}'
hook '{"hook_event_name":"PreToolUse","session_id":"s1","tool_name":"Bash","tool_input":{"command":"ls"}}'
hook '{"hook_event_name":"Stop","session_id":"s1","last_assistant_message":"好的，以后避开花生。"}'
hook '{"hook_event_name":"SessionEnd","session_id":"s1","reason":"exit"}'
cat "$VP/hook-timing.ndjson"
```
Expect: every call `exit=0`. SessionStart prints `additionalContext` starting `<memory-guide>`. The prompt prints a
`<memory now=…>` block with a `<directives>` line. PreToolUse, Stop and SessionEnd print nothing. Timing lines have
`"ok":true` and no content. Note the `ms` values (measured 2026-11-26: 32–162 ms on a quiet machine, up to ~570 ms
for the first call, which starts the daemon).

**F2 Redaction before write (boundary pair).**
```sh
sqlite3 "$VALISE_STORE" "select role, content from records order by ts, tick"
```
Expect: the password and the `sk-ant-` key read `[REDACTED:…]`; `157392号文件` is kept verbatim (false-positive guard).
Known gap, not a failure today: e-mail and phone numbers are not masked live. By design (minimal rule set, 2026-11-26)
a password in prose without a separator (`我的密码是 Hunter2pass`, `取款密码 1234`) is kept.

**F3 Status and transparency.** `npx valise --db "$VALISE_STORE" status`, then `inspect injections --limit 5`, and `ui --help` (check `valise ui` is listed).
Expect: exit 0; `compile: off` with the reason; `preset: warm (default)`; `mode: degraded` lists compile off and lexical-only recall; the injection
list shows the turn from F1 and why each line was chosen. (`valise ui --db "$VALISE_STORE"` opens the interactive local console on `127.0.0.1`.)

**F4 Delete with preview.**
```sh
R=$(sqlite3 "$VALISE_STORE" "select record_id from records where role='user' and content like '%花生%'")
npx valise --db "$VALISE_STORE" delete record "$R" </dev/null; echo "exit=$?"
npx valise --db "$VALISE_STORE" delete record "$R" --yes; echo "exit=$?"
sqlite3 "$VALISE_STORE" "select role, content from records"; sqlite3 "$VALISE_STORE" .dump | grep -c 花生
```
Do not pipe `valise` into `tail` or `head` when you need its exit code: the shell reports the last command's.
Expect: without `--yes` it prints the preview, `Aborted. Nothing was deleted.`, exit 1. With `--yes`: `Deleted for good.`,
exit 0; the user record and the assistant's echo of that turn are gone; grep count 0 (fixed in C5, was audit M3).
The forget notebook (keepsake) is covered by `test/control/notebook.test.ts`.

**F5 Presets and privacy as the user sees it.** `npx valise --db "$VALISE_STORE" privacy show`, then `privacy explain`,
`preset careful`, `privacy show` again, `preset warm`, and `npx valise --help`.
Expect: `preset: warm (default)`, `care area: 150 tokens (preset warm)`, every line naming its source (preset or
valise.json); after `preset careful` the assistant line says "only when the conversation touches their topic" and the
care area is off; `privacy explain` lists health, trauma, money, intimacy, others with an example each; `--help` lists
at most 8 everyday commands and points to `valise help advanced`. No "standard", "unconfirmed" or old level table.

**F5b Compile location registration.** With `"compile":{"base_url":"http://127.0.0.1:9/v1","model":"m"}` in
`$VP/valise.json`: `status`, then `model local </dev/null`, `model local --yes`, `model`, edit `model` to `"m2"`,
`model` again, `model cloud`.
Expect: `key variable none (keyless)` and `location cloud` before registration (loopback is not trusted by itself);
without `--yes` it asks and registers nothing; after `--yes` `location local (registered)`; after the model change
`location cloud (local registration void: the route changed)`; `doctor --db` passes the route as cloud.

**F6 Fail-open when the service cannot start.**
```sh
VALISE_STORE=/dev/null/x/memory.db VALISE_HOOK_CONNECT_MS=300 hook '{"hook_event_name":"UserPromptSubmit","session_id":"s2","prompt":"hi"}'
```
Expect: `exit=0`, no output, within about one second.

**F7 Concurrent cold start (regression for audit H1).**
```sh
for i in 1 2 3 4 5 6 7 8 9 10; do mkdir -p "$VP/c$i"; node --no-warnings --input-type=module -e "
const {callService}=await import('./packages/core/src/service/client.ts'); const s=process.argv[1];
const r=await Promise.allSettled([1,2].map(()=>callService(s,'session.open',{agent:'claude-code',host_session_id:'h'+Math.random()},{timeoutMs:3000})));
console.log(r.map(x=>x.status).join(','))" "$VP/c$i/m.db"; sleep 1
  echo "c$i uv=$(sqlite3 "$VP/c$i/m.db" 'pragma user_version') errors=$(grep -c Error "$VP/c$i/valised.log")"
  npx valise --db "$VP/c$i/m.db" inspect items >/dev/null 2>"$VP/c$i/err"; grep -h . "$VP/c$i/err"; done
```
Expect: every trial `fulfilled,fulfilled`, the latest `user_version`, `errors=0`, no `inspect` error. Fixed in C2
(measured 2026-11-26: 50/50 clean; before the fix 1 of 20 and 2 of 10 trials left the store unopenable at version 3).

**F8 Hermes (environment-gated).** Only with a Hermes install:
`<hermes venv>/bin/python -B packages/hermes/verify_installed.py <hermes dir>` (loopback stub model, temp profile).
Without Hermes, write "environment limited: Hermes host not covered".

**F9 Real compile model (human approval required, costs money).** Not part of a default run. With an approved route in
`$VP/valise.json` and its key variable set, repeat F1 with three user turns, close the session, wait for compile, then
`inspect items`. Otherwise write "environment limited: compile path covered only by scripted replies".

## Evidence contract

Keep: exit codes; the F1 context JSON; `hook-timing.ndjson`; the F2 and F4 `records` dumps; F3 and F5 output; the F7
table; the last 20 lines of every `valised.log` under `$VP`; and the cleanup line `no daemon left`. Never paste real
personal content; the playbook uses invented sentences only. Update this file in the same task whenever a CLI flag,
hook event, default or known issue above changes.

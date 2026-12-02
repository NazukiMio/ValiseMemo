# ValiseMemo

ValiseMemo is a long-term memory layer for personal and companion agents.
It records conversations in a local SQLite store, compiles supported facts and preferences with a model you choose, and picks the memory each turn needs.
You can inspect what it knows and what it injected, and forget any of it.

## Requirements

- Node.js 24 or later, with npm.
- A host agent: [Claude Code](#use-with-claude-code) or [Hermes](#use-with-hermes).
- For Hermes: an existing Hermes install (its own Python environment), and a model endpoint for compiling memory.

## Install

```sh
git clone <this repository> ValiseMemo
cd ValiseMemo
npm ci
npx valise doctor
```

`valise doctor` checks the machine before you configure anything: Node 24 or later, `node:sqlite`, and that a throwaway service starts and stops. It prints `PASS`, `WARN`, `FAIL` or `SKIP` for each check with a one-line fix, never prints a secret, and exits 1 on a failure. Give it a store (`--db`) or a Hermes profile (`--profile <dir>`) and it also checks the settings, the compile key variable (by name only), the embedding sidecar and the profile binding. `npx valise --help` lists every command.

The packages are not published to a registry. Hosts load them from this checkout, so keep it in place after setup.

| Package | What it is |
| --- | --- |
| `packages/core` | Memory runtime, the `valise` command and the `valised` service daemon |
| `packages/prompts` | Compile prompt templates |
| `packages/hermes` | Hermes plugin |
| `packages/claude-code` | Claude Code plugin (hooks and an MCP server) |

## Presets

You choose one preset at setup (`valise setup`) and can switch any time with `valise preset <name>`; every switch is logged. A preset sets how private memories are used, the care area, the extra model calls, the budgets and what `forget` does. `valise privacy show` prints what the current settings do, and `valise privacy explain` shows where each kind of memory goes.

| Preset | What it does | Cost |
| --- | --- | --- |
| `warm` (default) | Health, boundaries and standing instructions you confirmed stay in view, as many as a 150-token care area holds; other private things come up when your message touches them. Forget keeps the memory in a notebook only you can open (`valise notebook`); delete removes it for good | A private memory can show up when it was not needed; two extra model calls per compile batch |
| `careful` | Private things stay out of view until your message touches them. Forget deletes for good (it asks first) | An unspoken constraint (an allergy, a condition) is not used until you bring it up; "touches" means shared words unless vector recall is on |
| `light` | One model call per compile batch, a shorter profile (500 tokens) and turn block (1000), a smaller care area (100). Forget deletes for good (it asks first) | Related requests find fewer memories; usefulness ranking does not learn |

In every preset health, money, intimacy and trauma are stored private (the compile model decides the category and sometimes gets it wrong). Memories go into the assistant's context, and so to its model provider, and your conversation goes to the compile model you configure; subagents and other people never get private memories.

Advanced: every value a preset sets can be set in `valise.json` next to the store (`privacy.main_policy`, `compile.cues`, `compile.use`, `budgets.*`, `forget.mode`); an explicit key wins over the preset, and `valise status` lists such overrides. Other settings with their defaults:

| Setting | Default | Trade-off |
| --- | --- | --- |
| Compile model | off until an endpoint and a model are set (a key variable only if the endpoint needs one) | Until then new facts stay as raw text and nothing is recalled from them |
| `compile_min_turns`, idle compile, idle exit | 2 user turns, 120 s, 600 s | Compile waits for a pause; the service exits when idle |
| Vector recall | off (add an `embedding` block to turn it on) | Without it, recall is lexical only. With it, a local model embeds text and needs a Python with torch |
| `agents.<host>.model_location` | `cloud` | Where the assistant's own model runs. With `cloud`, the memory tools (`memory_view`, `archive_lookup`) leave private content out; the memory injected each turn is the same either way. Set `local` only when the host's model runs on this machine |

`valise --help` lists the everyday commands; `valise help advanced` lists the rest. Known gaps are in [docs/known-limitations.md](docs/known-limitations.md), and what changed is in [CHANGELOG.md](CHANGELOG.md).

## Use with Hermes

The Hermes plugin is a thin client of the memory service (`valised`), the same service Claude Code uses. It answers one Telegram DM (your exact chat and sender ids) and the Hermes CLI of the same profile, and both share one memory store. Group chats, other senders, cron jobs, subagents and integrations get no memory and leave no record.

**1. Create a separate trial profile.** The directory must be new or empty. The command writes only into that directory and stops if it already has content, so it never changes your existing Hermes profile.

```sh
VALISE_PROFILE=/absolute/path/to/new-test-profile
npx valise hermes init --profile-dir "$VALISE_PROFILE"
```

This writes:

- `config.yaml` from the [profile template](packages/hermes/profile-overlay.yaml);
- `valisememo/valise.json`, which holds the service settings;
- a link from `plugins/valisememo` to `packages/hermes`.

**2. Edit `$VALISE_PROFILE/config.yaml`.** It holds only the host binding under `valisememo:`. Start in `shadow` and move to `active` later (step 5):

- `mode`: `shadow` records turns only. `active` also adds memory and the memory tools.
- `telegram.chat_id` and `telegram.user_id`: your numeric ids.
- `cli`: whether the profile's Hermes CLI uses the same memory (default `true`).
- `store`: optional. See the note on sharing below.
- `node`: optional.
- `calendar_read_tool`: optional.

**3. Choose a preset and set the compile model** in the profile's store, as for Claude Code:

```sh
npx valise --db "$VALISE_PROFILE/valisememo/memory.db" setup
```

The other service settings also live in `valisememo/valise.json`, not in `config.yaml`:

- budgets;
- `embedding`, for hybrid recall;
- `timezone`;
- `compile.use`;
- `agents.hermes.model_location` (`cloud` by default; set `local` only when Hermes' own model runs on this machine).

Put the compile key in the environment variable that `api_key_env` names, either in the environment or in Hermes' `.env`. The plugin passes only that one variable to the service.

In shadow mode nothing reaches the compile model, even with a route set: the service holds the batch compile, the cue pass and the use pass while a shadow host has uncompiled turns, and `valise status` says `compile held`. When you switch to `active`, those collected turns are compiled from then on.

**4. Check it:**

```sh
npx valise doctor --profile "$VALISE_PROFILE"
npx valise --db "$VALISE_PROFILE/valisememo/memory.db" status
/absolute/path/to/hermes-agent/venv/bin/python -B packages/hermes/verify_installed.py /absolute/path/to/hermes-agent
```

- `doctor --profile` checks the machine, `valise.json`, the compile key variable (by name), the embedding setup, the plugin link, the bound entries, the mode, and whether the store is held in shadow. Fix every `FAIL` before you start Hermes.
- `status` shows the store, the compile route, the preset, and a `host: hermes` line with the bound entry points, the mode, sessions and turns.
- `verify_installed.py` runs the installed Hermes against a loopback stub model with a temporary profile. It makes no real model calls.

Start Hermes with `HERMES_HOME` set to this profile, as Hermes' own documentation describes, for example `HERMES_HOME="$VALISE_PROFILE" hermes gateway run` or `HERMES_HOME="$VALISE_PROFILE" hermes`. Tell it one harmless preference in Telegram, then ask about it in a new CLI session.

**5. Shadow first, then active.** Run in `shadow` for a few days: Hermes behaves as before, ValiseMemo only records, and nothing reaches the compile model (`valise status` says `compile held`). When you are ready, set `mode: active` in `config.yaml`, restart Hermes and run `doctor --profile` again. The turns collected in shadow are compiled from then on.

**Changing the Telegram ids.** The store keeps the first list of entry points it saw. After you change the ids, a turn from the new ids is refused, Hermes logs one warning, and the store stays unchanged. Rebind on purpose:

```sh
npx valise hermes bind --profile-dir "$VALISE_PROFILE" --entry telegram:CHAT_ID:USER_ID --entry cli
```

**Sharing one store with Claude Code** is possible but not the default. Set `valisememo.store` to the absolute path of the Claude Code store. Both hosts then use the same memories, the same `valise.json` and one service.

**Roll back.** Start Hermes with your original profile again (`HERMES_HOME` unset or pointing at the old directory); ValiseMemo never edits it. To stop memory but keep recording, set `mode: shadow`. The trial profile, its store (`valisememo/memory.db`) and `valisememo/schedule.md` stay in the trial directory until you delete it.

**Upgrading a trial profile from before HERMES-V2.** The old plugin kept its own database (`valisememo.sqlite`) and settings in `config.yaml`. The new plugin does not read them. Create a new trial profile, or move the settings into `valisememo/valise.json` and start with an empty store. Old trial profiles that link to `adapters/hermes` also need relinking:

```sh
ln -sfn "$PWD/packages/hermes" "$VALISE_PROFILE/plugins/valisememo"
```

## Use with Claude Code

The plugin talks to `valised`, a small local service that owns one store file. You never start it yourself: the first hook starts it, and it exits after ten idle minutes.

**1. Choose a store and put the `valise` command on your PATH.** Add these lines to your shell profile, so Claude Code, the service and the `valise` command all use the same store:

```sh
export VALISE_STORE="$HOME/.valisememo/memory.db"
export VALISE_COMPILE_API_KEY=...        # the key for your compile model; any variable name works
```

Then, from this checkout:

```sh
npm link -w packages/core                # installs `valise` and `valised` on your PATH
```

**2. Choose a preset and set the compile model.** Run this in a terminal and answer the questions:

```sh
valise setup
```

- Preset: `warm`, `careful` or `light` (see [Presets](#presets)); Enter keeps `warm`.
- Compile model: an endpoint URL (HTTPS, or HTTP on loopback), then the `model` and the *name* of the variable that holds the key (`VALISE_COMPILE_API_KEY` above). Press Enter at the URL to set it up later. The key itself never goes into a file. A local model that needs no key: press Enter at the key question. Until a compile model is set, memory is kept as raw text only. The service reads the key from the environment Claude Code was started in.
- Where the compile model runs: setup asks whether the endpoint runs on this machine or one you control. Only a yes registers that exact route (endpoint, model, key variable) as local; otherwise it is treated as a cloud provider, loopback addresses included. Changing any of the three voids the registration. Later: `valise model` shows it, `valise model local` registers the current route (asks first), `valise model cloud` clears it.

**3. Start Claude Code with the plugin:**

```sh
claude --plugin-dir "$PWD/packages/claude-code"
```

The plugin adds memory at session start and before each prompt, adds standing constraints before a tool runs (it never blocks or changes a tool call), records the assistant's replies, and compiles in the background when a session ends. It also gives the assistant three tools: `memory_search`, `memory_remember` (only when you ask it to remember something) and `memory_forget` (only when you ask it to forget: with `warm` the memory goes to your notebook at once; when you say delete, or with `careful` and `light`, it shows a preview and waits for you to reply "确认删除" or "I confirm deletion").

**4. Check it or open the web console:**

```sh
valise ui                                # local browser console (settings, memories, timeline, hosts)
valise status                            # service, store, compile model, preset, degraded mode
valise inspect injections                # what was injected each turn, and why
```

If the service is down or fails, Claude Code carries on without memory; nothing blocks your turn. Hook timings (no content) are in `hook-timing.ndjson` next to the store.

## Migrate from your current agent

Your current agent can hand its history to a new ValiseMemo store. Give it the skill at `packages/core/skills/migrate/SKILL.md` (`npx valise migrate skill-path` prints the path). The agent dumps its conversations, memory files and known memory failures, then packs them with `valise migrate pack`, which redacts by fixed rules (e-mail, IP, phone, account ids, handles, keys and tokens). Nothing in this step calls a model.

```sh
npx valise --db "$VALISE_DB" migrate import ./export --dry-run
npx valise --db "$VALISE_DB" migrate import ./export --confirm TOKEN
npx valise --db "$VALISE_DB" migrate verify
```

The dry run prints counts, redaction hits, the estimated compile calls and a confirm token. The import needs that token, or a `migrate.max_calls` cap in `valise.json` that covers the estimate. With cues on (the default) the cue calls are not part of the estimate, so the cap alone is not enough: use the token, or set `compile.cues` to `false` for the import. Conversations become records, keep their original times, and are compiled in the background like live turns. Strict privacy with a cloud model still holds sensitive records. Running the import again adds nothing new. Memory files and failures go to intake only. They are not recalled or compiled until you review them:

```sh
npx valise --db "$VALISE_DB" intake list --conflicts-only
npx valise --db "$VALISE_DB" intake accept INTAKE_ID
npx valise --db "$VALISE_DB" intake reject INTAKE_ID
```

`--conflicts-only` hides entries that a compiled item already says. Accepting a failure entry needs `--gist "the corrected fact"`. Import into a new store: a store already in daily use is refused unless you pass `--after-use`. Switching to the new profile is your step, and the old profile stays as it was.

## Known limitations

This is a beta. The gaps you should know about before trusting it with personal data are in [docs/known-limitations.md](docs/known-limitations.md), including: live-turn redaction does not mask e-mail, IP, phone numbers, account ids or handles; other people's facts are stored as yours; the third-person check can miss ("my friend ..."); stemming is English-only.

## Inspect and forget

```sh
npx valise --db "$VALISE_DB" inspect items
npx valise --db "$VALISE_DB" inspect injections --limit 5
npx valise --db "$VALISE_DB" forget item ITEM_ID      # warm: into your notebook; careful/light: delete
npx valise --db "$VALISE_DB" notebook                 # what you forgot; notebook restore ID brings it back
npx valise --db "$VALISE_DB" delete item ITEM_ID      # for good, with the assistant's reply in that turn
```

Forget and delete are different. With `warm`, forgetting hides a memory from the assistant, the compiler and search, but keeps it in a notebook only you can open; `valise notebook restore` brings it back exactly as it was. `delete` (and `notebook delete`) removes it for good: it shows what will go, asks first, and also removes the source messages and the assistant's replies in those turns. It reaches only the ValiseMemo store. Host transcripts and exports are managed through the host's own storage. For Hermes, the store is `valisememo/memory.db` inside the profile, unless `valisememo.store` names another path. `npx valise --help` lists every command.

Your choice of compile provider and privacy settings decides where model requests go. Read the privacy design before you use personal data with a cloud provider.

## Develop

```sh
npm test
npm run typecheck
```

See [AGENTS.md](AGENTS.md) for conventions.

## Design docs

The design notes in [`docs/`](docs/README.md) are in Chinese and written for people. Code never reads them, and no package ships them.

## License

ValiseMemo is free software under the [GNU Affero General Public License v3.0 only](LICENSE) (`AGPL-3.0-only`). If you run a modified version for other people over a network, you must offer them its source.

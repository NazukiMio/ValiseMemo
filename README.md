# ValiseMemo

ValiseMemo is a long-term memory layer for personal and companion agents.
It records conversations in a local SQLite store, compiles supported facts and preferences with a model you choose, and picks the memory each turn needs.
You can inspect what it knows and what it injected, and forget any of it.

## Requirements

- Node.js 24 or later, with npm.
- A host agent: [Claude Code](#use-with-claude-code), [Hermes](#use-with-hermes) or [Pi](#use-with-pi).
- For Hermes: an existing Hermes install (its own Python environment), and a model endpoint for compiling memory.

## Install

```sh
git clone <this repository> ValiseMemo
cd ValiseMemo
npm ci
npx valise --help
```

The packages are not published to a registry. Hosts load them from this checkout, so keep it in place after setup.

| Package | What it is |
| --- | --- |
| `packages/core` | Memory runtime, the `valise` command and the `valised` service daemon |
| `packages/prompts` | Compile prompt templates |
| `packages/hermes` | Hermes plugin |
| `packages/pi` | Pi extension |
| `packages/claude-code` | Claude Code plugin (hooks and an MCP server) |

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

**2. Edit `$VALISE_PROFILE/config.yaml`.** It holds only the host binding under `valisememo:`:

- `mode`: `shadow` records turns only. `active` also adds memory and the memory tools.
- `telegram.chat_id` and `telegram.user_id`: your numeric ids.
- `cli`: whether the profile's Hermes CLI uses the same memory (default `true`).
- `store`: optional. See the note on sharing below.
- `node`: optional.
- `calendar_read_tool`: optional.

**3. Set the compile model and privacy level** in the profile's store, as for Claude Code:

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
npx valise --db "$VALISE_PROFILE/valisememo/memory.db" status
/absolute/path/to/hermes-agent/venv/bin/python -B packages/hermes/verify_installed.py /absolute/path/to/hermes-agent
```

- `status` shows the store, the compile route, the privacy level, and a `host: hermes` line with the bound entry points, the mode, sessions and turns.
- `verify_installed.py` runs the installed Hermes against a loopback stub model with a temporary profile. It makes no real model calls.

Start Hermes with `HERMES_HOME` set to this profile, as Hermes' own documentation describes, for example `HERMES_HOME="$VALISE_PROFILE" hermes gateway run` or `HERMES_HOME="$VALISE_PROFILE" hermes`. Tell it one harmless preference in Telegram, then ask about it in a new CLI session.

**Changing the Telegram ids.** The store keeps the first list of entry points it saw. After you change the ids, a turn from the new ids is refused, Hermes logs one warning, and the store stays unchanged. Rebind on purpose:

```sh
npx valise hermes bind --profile-dir "$VALISE_PROFILE" --entry telegram:CHAT_ID:USER_ID --entry cli
```

**Sharing one store with Claude Code** is possible but not the default. Set `valisememo.store` to the absolute path of the Claude Code store. Both hosts then use the same memories, the same `valise.json` and one service.

**Roll back.** Start Hermes with your original profile again. The trial profile, its store (`valisememo/memory.db`) and `valisememo/schedule.md` stay in the trial directory until you delete it.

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

**2. Set the compile model and your privacy level.** Run this in a terminal and answer the questions:

```sh
valise setup
```

- Compile model: `base_url` (HTTPS, or HTTP on loopback), `model`, and the *name* of the variable that holds the key (`VALISE_COMPILE_API_KEY` above). The key itself never goes into a file. Compile stays off until all three are set; memory is then kept as raw text only. The service reads the key from the environment Claude Code was started in.
- Privacy level, shown with each level's trade-off:

  | Level | Private memories are injected | Sensitive raw text to a cloud compile model |
  | --- | --- | --- |
  | `open` | when the topic is related | yes — *not available yet* |
  | `standard` (default) | only when you bring the topic up yourself | yes |
  | `strict` | only when the agent searches and you confirm | no — *not available yet* |

  You can change it later with `valise privacy set <level>`; every change is logged. `forget` works the same at every level.

**3. Start Claude Code with the plugin:**

```sh
claude --plugin-dir "$PWD/packages/claude-code"
```

The plugin adds memory at session start and before each prompt, adds standing constraints before a tool runs (it never blocks or changes a tool call), records the assistant's replies, and compiles in the background when a session ends. It also gives the assistant three tools: `memory_search`, `memory_remember` (only when you ask it to remember something) and `memory_forget` (it shows a preview and waits for you to reply "确认删除" or "I confirm deletion").

**4. Check it:**

```sh
valise status                            # service, store, compile model, privacy level, degraded mode
valise inspect injections                # what was injected each turn, and why
```

If the service is down or fails, Claude Code carries on without memory; nothing blocks your turn. Hook timings (no content) are in `hook-timing.ndjson` next to the store.

## Use with Pi

Pi uses the same `valised` service and store as Claude Code. Set up the store, the `valise` command and the compile model as in steps 1 and 2 of [Use with Claude Code](#use-with-claude-code), then load the extension (Pi `@earendil-works/pi-coding-agent` 1.5.2):

```sh
pi -e "$PWD/packages/pi/index.ts"
```

The extension reads `VALISE_STORE` (or `VALISE_DB`; default `~/.valisememo/pi-lab.db`). It adds the profile to Pi's system prompt and the turn's memory as the last message, records the assistant's replies and tool results, and leaves compile to the service, which uses the compile model in `valise.json` (not Pi's own model) and runs in the background after a session ends. `/memory last` or `/memory turn <n>` shows what was injected. If the service is down, Pi carries on without memory.

## Migrate from your current agent

Your current agent can hand its history to a new ValiseMemo store. Give it the skill at `packages/core/skills/migrate/SKILL.md` (`npx valise migrate skill-path` prints the path). The agent dumps its conversations, memory files and known memory failures, then packs them with `valise migrate pack`, which redacts by fixed rules (e-mail, IP, phone, account ids, handles, keys and tokens). Nothing in this step calls a model.

```sh
npx valise --db "$VALISE_DB" migrate import ./export --dry-run
npx valise --db "$VALISE_DB" migrate import ./export --confirm TOKEN
npx valise --db "$VALISE_DB" migrate verify
```

The dry run prints counts, redaction hits, the estimated compile calls and a confirm token. The import needs that token, or a `migrate.max_calls` cap in `valise.json` that covers the estimate. Conversations become records, keep their original times, and are compiled in the background like live turns. Strict privacy with a cloud model still holds sensitive records. Running the import again adds nothing new. Memory files and failures go to intake only. They are not recalled or compiled until you review them:

```sh
npx valise --db "$VALISE_DB" intake list --conflicts-only
npx valise --db "$VALISE_DB" intake accept INTAKE_ID
npx valise --db "$VALISE_DB" intake reject INTAKE_ID
```

`--conflicts-only` hides entries that a compiled item already says. Accepting a failure entry needs `--gist "the corrected fact"`. Import into a new store: a store already in daily use is refused unless you pass `--after-use`. Switching to the new profile is your step, and the old profile stays as it was.

## Inspect and forget

```sh
npx valise --db "$VALISE_DB" inspect items
npx valise --db "$VALISE_DB" inspect injections --limit 5
npx valise --db "$VALISE_DB" forget item ITEM_ID
```

`forget` shows what it will remove and asks before it acts. It reaches only the ValiseMemo store. Host transcripts and exports are managed through the host's own storage. For Hermes, the store is `valisememo/memory.db` inside the profile, unless `valisememo.store` names another path. `npx valise --help` lists every command.

Your choice of compile provider and privacy settings decides where model requests go. Read the privacy design before you use personal data with a cloud provider.

## Develop

```sh
npm test
npm run typecheck
```

See [AGENTS.md](AGENTS.md) for conventions.

## Design docs

The design notes in [`docs/`](docs/README.md) are in Chinese and written for people. Code never reads them, and no package ships them.

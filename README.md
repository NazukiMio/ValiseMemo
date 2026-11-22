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

Create a new, separate Hermes profile with the ValiseMemo plugin. The directory must be new or empty. The command writes only into that directory and stops if it already has content, so it never changes your existing Hermes profile.

```sh
VALISE_PROFILE=/absolute/path/to/new-test-profile
npx valise hermes init --profile-dir "$VALISE_PROFILE"
```

This writes `config.yaml` from the [profile template](packages/hermes/profile-overlay.yaml) and links `plugins/valisememo` to `packages/hermes`.

Then edit `$VALISE_PROFILE/config.yaml`:

- `valisememo.compile`: set `model`, `base_url` (HTTPS, or HTTP on loopback) and `api_key_env`. The model should support high reasoning effort. Compile stays off until all three are set.
- Put the API key in the environment variable that `api_key_env` names (the template uses `VALISE_COMPILE_API_KEY`), either in the environment or in `$VALISE_PROFILE/.env`. The key never goes into `config.yaml`.
- `valisememo.telegram`: your numeric Telegram chat and sender ids, then set `valisememo.mode` to `active`.
- `valisememo.embeddings_url` and `valisememo.sqlite_vec_path` turn on hybrid recall. Without them recall stays lexical, and Hermes shows a warning.

Check the profile with Hermes' own Python:

```sh
HERMES_HOME="$VALISE_PROFILE" /absolute/path/to/hermes-agent/venv/bin/python packages/hermes/trial.py status "$VALISE_PROFILE"
```

Start Hermes with `HERMES_HOME` set to this profile, as Hermes' own documentation describes. Ask it to remember one harmless preference, then check that it uses it in the first turn of a new session. To roll back, start Hermes with your original profile again.

**Moved plugin path.** The plugin used to live in `adapters/hermes`. A trial profile made before the move still links there and will not load the plugin. Relink it:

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

Install Pi (`@earendil-works/pi-coding-agent` 1.5.2) and configure a model in Pi. Then load the extension from this checkout and give it a store path:

```sh
export VALISE_DB="$HOME/.valisememo/memory.db"
pi -e "$PWD/packages/pi/index.ts"
```

Compile runs on Pi's active model. Optional settings, such as time zone, privacy mode and a cheaper compile model, are environment variables listed at the top of [`packages/pi/index.ts`](packages/pi/index.ts). Exit the Pi session before you inspect the store, so pending compile work can finish.

## Inspect and forget

```sh
npx valise --db "$VALISE_DB" inspect items
npx valise --db "$VALISE_DB" inspect injections --limit 5
npx valise --db "$VALISE_DB" forget item ITEM_ID
```

`forget` shows what it will remove and asks before it acts. It reaches only the ValiseMemo store. Host transcripts and exports are managed through the host's own storage. For Hermes, the store is the `valisememo.database` file inside the profile. `npx valise --help` lists every command.

Your choice of compile provider and privacy settings decides where model requests go. Read the privacy design before you use personal data with a cloud provider.

## Develop

```sh
npm test
npm run typecheck
```

See [AGENTS.md](AGENTS.md) for conventions.

## Design docs

The design notes in [`docs/`](docs/README.md) are in Chinese and written for people. Code never reads them, and no package ships them.

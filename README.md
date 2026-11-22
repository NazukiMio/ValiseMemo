# ValiseMemo

ValiseMemo is a long-term memory layer for personal and companion agents.
It records conversations in a local SQLite store, compiles supported facts and preferences with a model you choose, and picks the memory each turn needs.
You can inspect what it knows and what it injected, and forget any of it.

## Requirements

- Node.js 24 or later, with npm.
- A host agent: [Hermes](#use-with-hermes) or [Pi](#use-with-pi).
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
| `packages/core` | Memory runtime and the `valise` command |
| `packages/prompts` | Compile prompt templates |
| `packages/hermes` | Hermes plugin |
| `packages/pi` | Pi extension |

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

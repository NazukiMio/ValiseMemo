# ValiseMemo

[中文说明](docs/zh/README.md) · [Design notes (Chinese)](docs/README.md) · [Test report (Chinese)](docs/testing/report.md)

ValiseMemo is a long-term memory layer for personal and companion agents. It captures conversation records, compiles supported facts and preferences, and selects memory for each turn. SQLite stores the records, their evidence, and what was injected. The control CLI lets you inspect, change visibility, and forget specific memories.

## Try it with Hermes

If you already run Hermes, start with the [isolated-profile setup and readiness check](docs/hermes-experience.md#试用配置). In a fresh test profile, ask Hermes to remember one harmless preference and check that it recalls it on the first turn of a new session. The guide includes the compile and embedding checks and the configuration to restore after the trial.

Your choice of provider and privacy settings determines where model requests go. Review the [privacy design](docs/06_privacy_security.md) before using personal data with a cloud provider.

## Run the Pi regression lab

Install Node.js 24 or later. Configure a model in Pi using Pi's own provider settings. From the repository root, start the isolated lab with a fresh database and session directory.

```sh
npm ci --prefix eval/harnesses/pi
scratch=$(mktemp -d)
export VALISE_DB="$scratch/memory.db"
export VALISE_PI_SESSIONS="$scratch/pi-sessions"
bash eval/harnesses/pi/run.sh --model provider/model
```

Replace `provider/model` with a model available in your Pi installation. The lab loads an explicit system prompt and the ValiseMemo adapter. Exit the Pi session before inspecting the store so any pending compilation has a chance to finish.

## Inspect and forget

```sh
node packages/core/src/control/valise.ts --db "$VALISE_DB" inspect items
node packages/core/src/control/valise.ts --db "$VALISE_DB" inspect injections --limit 5
```

To review and forget an item, pass its ID from `inspect items`.

```sh
node packages/core/src/control/valise.ts --db "$VALISE_DB" forget item "ITEM_ID"
```

The CLI previews the native operation and asks for confirmation. Manage Pi transcripts, exports, and other copies through their own storage paths. Pi writes its transcripts to the configured session directory.

## Repository layout

| Path | Purpose |
| --- | --- |
| [`packages/core/`](packages/core/) and [`packages/prompts/`](packages/prompts/) | Memory runtime, unit tests, and compile templates with their examples |
| [`adapters/`](adapters/) | Host integrations and their runtime guidance |
| [`eval/`](eval/) | Test harnesses, synthetic fixtures, and structured evaluation evidence |
| [`docs/`](docs/) | User guides, design notes, and evaluation findings |

The [test report](docs/testing/report.md) explains the setup, individual failures, and what each measurement supports. Its run links lead to [structured evidence](eval/results/index.json), with the [evidence guide](docs/testing/evidence.md) describing how to add a new run.

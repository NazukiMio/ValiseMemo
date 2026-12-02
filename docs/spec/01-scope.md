# 01 Scope — Local Interactive Control Console (Phase 1)

## Core Experience
One command (`valise ui`) launches a zero-dependency local web control console (`127.0.0.1`, per-launch token) where a non-CLI user can inspect health, adjust privacy/model/vector/timeline settings, manage memories and schedules, and set up Claude Code or Hermes without editing JSON/YAML by hand.

## [KEEP]
- **Overview & Health**: `doctor` checks with fix hints, live status, profile/care preview, recent injections, compile batches, and token ledger.
- **Settings & Models**: Switch privacy presets (`warm` / `careful` / `light`), configure `privacy.main_policy`, `forget.mode`, `timezone`, `budgets`, compile route (`base_url`, `model`, `api_key_env` env var name only, `local`/`cloud` registration), `compile.agenda` toggle, and local `embedding` + `rerank` presets/endpoints/sidecars.
- **Memories & Timeline**: Search/filter/edit/approve items (including Chinese text, e.g. `我对花生严重过敏`), forget to user-only notebook with instant undo (`restore`), 2-step permanent delete with preview token, edit `tier='agenda'` dates/precision, and view/add `schedule.md` entries.
- **Hosts**: View Claude Code setup/latency stats; init, inspect, toggle `shadow`/`active`, edit Telegram IDs, and rebind entries for isolated Hermes profiles.
- **Security Boundaries**: Reject missing/wrong token, query-token on `/api/*`, foreign `Host`/`Origin`/`Sec-Fetch-Site`, secret keys pasted into `api_key_env`, arbitrary non-Hermes dirs, and unconfirmed/replayed permanent deletes.

## [CUT]
- No React/Vite/Webpack/Docker/external frontend build deps.
- No cloud hosting or multi-user authentication.
- No plaintext API keys written to `valise.json` or returned to the browser.
- Phase 2 visual `migrate` & `intake` review wizard (deferred to `docs/spec/deferred.md`).

# M-priv-2: user control over privacy (CLI + config file)

Role: dev. Report to `handoff/reports/M-priv-2.md`. Do not commit. Suggested: Sonnet, high (Opus if you find yourself changing core compile/recall again). Plan first, wait for approval.
Depends on: M-priv-1 accepted. Design: `docs/06_privacy_security.md` §6.2 "隐私预设与可见层" and "strict 的已知局限". The user's requirement: the user can open permissions up; privacy must never make the tool forget ordinary things.

## Scope

1. **`valise tier <item_id> open|private|sealed`**: the user changes one item's visibility, both directions (the N6 rule allows the user). Writes an audit row (actor `user`), `--dry-run` shows the change. Refuse unknown ids with exit 2 and a clear message.
2. **`valise approve <item_id>`**: for `candidate` items (strict mode's `ask`, or old migrated rows): status becomes `confirmed`, `source_type` records the user's confirmation, visibility is kept unless `--tier` is given. Audit row. Also `valise approve --all-pending` with the list shown first and a `--yes` requirement (same confirmation style as forget).
3. **`valise privacy show`**: the effective settings (`privacy_mode`, `model_location`, per-category levels after preset and overrides) and where each value came from (default / config file / env). No `set` subcommand: settings live in a config file the user edits.
4. **Config file**: `~/.valisememo/config.json` (path overridable by `VALISE_CONFIG`), read by the Pi adapter and the CLI; precedence env > file > defaults; invalid values fail loudly (same `ConfigError`, no silent fallback); file mode 0600 check is a warning, not an error. Keys exactly as in 06 (`privacy_mode`, `model_location`, `privacy: {health: ...}`), plus nothing else for now. If you find an existing config-file mechanism in the repo, reuse it and say so.
5. **inspect**: `inspect items --visibility private|open|sealed` filter; `inspect items` and `inspect profile` show visibility (check what M-priv-1 already added). A one-line hint in `inspect profile` when private items exist ("N private items are not in the profile; they are recalled on matching topics").

## Tests

Each command with its success path, refusal path and audit row; approve does not touch unrelated items; `tier` lowering is allowed for actor user and the compiler still cannot do it (existing N6 test stays); config precedence matrix (env over file over default); invalid file value fails; forget byte residue stays 0 after `tier`/`approve` (no copy of item text left in audit rows beyond what forget already handles: check that the audit rows do not store gist text). `npm test`, `npm run typecheck`, e2e pass. No real-model call. Do not edit `docs/`.

## Report

Changes (files), verification (commands and counts), exact usage examples I can paste to the user, and any conflict with the docs.

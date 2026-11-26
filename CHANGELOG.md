# Changelog

## Unreleased (branch improve-2026-11-26)

- License: AGPL-3.0-only.
- The Pi extension is retired: no longer a workspace, tested or documented. Claude Code and Hermes remain.
- The retired v1 compile prompts, examples and fixtures are removed.
- The test clock (`VALISE_TEST_CLOCK_OFFSET_SECONDS`) no longer works on the installed daemon; it is a test-only entry now.
- `valise ... | head` no longer crashes with EPIPE, and keeps the command's exit code.
- Two hosts starting the service at the same moment get one service: the store lock is written atomically and a
  starting owner is waited for, not taken over. Schema migrations run in one transaction. A store left half-migrated by
  the old race (it would not open: `duplicate column name`) is repaired the next time it opens.
- **Presets** replace the privacy levels: `warm` (default), `careful` and `light`, chosen in `valise setup` or with
  `valise preset <name>` (logged). A preset sets how private memories reach the assistant, the care area, the cue and
  use passes, the profile and turn budgets and the forget mode (the forget mode takes effect with the notebook, below).
  Explicit `valise.json` keys still win and `valise status` lists them. `valise privacy show` now describes the real
  settings (it used to show the old "standard: only when you bring it up" table, which no longer matched the behaviour),
  and `valise privacy explain` shows where each kind of memory goes. `valise privacy set` and the global
  `~/.valisememo/config.json` / `VALISE_PRIVACY*` settings are gone.
- `valise setup` asks two questions on the default path (preset, compile endpoint or later).
- `valise --help` lists eight everyday commands; `valise help advanced` lists the rest.
- The care area alternates conditions (health, trauma) with boundaries and directives and skips a line that does not
  fit instead of stopping, so a run of instructions no longer crowds out a condition such as depression. Budget stays
  150 tokens (warm); `budgets.care_tokens` sets it.
- The compile model counts as local only when you register that exact route (`valise setup` asks; or
  `valise model local`, logged). An unregistered route is treated as cloud, loopback addresses included; changing the
  endpoint, model or key variable voids the registration. A local model may have no key (`api_key_env` empty): no
  `Authorization` header is sent. `valise status` and `doctor` say which applies and why.
- **Forget and delete are separate.** With `warm` (forget mode `keepsake`), `valise forget item` and the assistant's
  `memory_forget` move a memory into a notebook only you can open: hidden from the assistant, the compiler and search,
  and `valise notebook restore` brings it back exactly. `valise delete item|record|range` and `notebook delete` remove
  for good after a preview, and now also remove the assistant's reply in each deleted turn (it echoed the content).
  With `careful` and `light` (`simple`), forget deletes for good and asks first. `valise forget record|range` are now
  `valise delete record|range`. The forget output says `walResidue` (was `residueMayRemain`): it only ever meant the
  write-ahead log.
- Redaction is now minimal: it masks only shapes that are certain (known key prefixes, private keys, JWTs, URL and
  header credentials, `key: value` / `key=value`, also with `是：`, `为：`, `is:` and `＝`, checksummed card and ID numbers). An unquoted
  value stops at Chinese text and punctuation, so the words after it stay; Chinese quotes `“”「」『』` are handled like
  ASCII ones, and Chinese-quoted Chinese text (`密码是：“忘了”`) is no value. A
  password written in prose (`我的密码是 …`, `my password is …`), a bare PIN, a seed phrase and a passport number are
  kept as written: the host already has them. A card number is masked only right after a bank-card word (银行卡, 信用卡,
  credit/debit/bank card, Visa …; "card number" alone is not one): a phone IMEI, a ticket, membership or canteen-card number and an order number that pass Luhn by
  chance are kept, so the assistant can still look them up.
- The service socket for a long store path now lives in `~/.valisememo/run/` (0700). A socket directory that is a
  symlink, belongs to another user, or (for the shared directories) is open to others is refused, and a client never
  talks to a socket another user owns.

## 0.1.0-beta.1

The first beta. One owner, one agent at a time, installed from a git checkout. Known gaps are in [docs/known-limitations.md](docs/known-limitations.md).

### What it is now

- **One service for every host.** Claude Code, Hermes and Pi all talk to the same local service (`valised`), which owns one SQLite store and starts on the first call. There is one write path: turns are recorded, a model compiles them into memories in batches, and each turn recalls what it needs. The old per-host compile loops, `worker.ts`, `compile/compile.ts` and the v1 hook code are gone.
- **Hermes** (Telegram DM plus the Hermes CLI of one profile) shares one store. `valise hermes init` makes a separate trial profile; `shadow` mode records turns and sends nothing to the compile model until you switch to `active`; starting Hermes with the old profile is the rollback.
- **Pi** uses the service too, with the same compile route as the other hosts.

### Memory and recall

- **Care area.** Confirmed health, trauma, boundary and directive memories that are private always show in a small area of the profile (150 tokens), and other private memories appear when the topic is related (`privacy.main_policy: care`, the default). In your own one-to-one chat they no longer wait for you to bring a topic up.
- **Sharper private labels.** The compile prompt now says what counts as health, money, intimacy and trauma, so lifestyle facts (a vegetarian diet, screen-time rules) are no longer stored as health, and secrets you ask to keep are private.
- **Local vector recall** (optional, `embedding` in `valise.json`): a local embedding model finds related memories that share no words with the request.
- **Retrieval cues, on by default.** After each compile batch one extra call writes short "applies when" cues for open memories, so a request that names a situation finds them. Private memories get no cues on a cloud route. Turn off with `compile.cues: false`.
- **Use pass, on by default.** One extra call per batch checks which injected memories the answer actually used, so useful memories rank higher. Turn off with `compile.use: false`.
- **Budgets** are per store in `valise.json`: profile 800 tokens, turn 1500 (standing instructions up to 300), care area 150.

### Privacy

- Three separate switches instead of one level: what is stored private (`privacy_mode`: `local`, `balanced`, `strict`), when private memories reach the main agent (`privacy.main_policy`: `care`, `topic`, `legacy`, overridable per host), and what may go to a cloud model (docs/09 §9.8). `valise privacy show` and `set` change them; every change is logged.
- A policy layer decides who may read what; `valise iam` shows it. `forget` works the same at every setting.

### Moving in and checking

- **`valise doctor`** (new): checks Node, `node:sqlite`, the embedding sidecar or endpoint, the compile key variable (by name, never the value), and that a throwaway service starts and stops. With `--profile <dir>` it also checks a Hermes profile: the plugin link, the bound entries, the mode, and whether the store is held in shadow. It prints a fix for each failure and exits 1 if one fails.
- **`valise status`** shows the store, compile route, privacy level, cue and vector state, and one line per host.
- **Migrate from your current agent:** `valise migrate pack` (fixed redaction rules), `import` with a dry run and a confirm token, `verify`, and `intake` to review memory files and known failures before they are used. A skill for the agent doing the export is at `packages/core/skills/migrate/SKILL.md`.

### Changed from the previous prerelease

- Cues are now **on by default** for open memories (they were off). This adds one model call per compile batch on your compile route. The migrate dry-run's call estimate does not include cue calls, so with cues on an import needs the confirm token, not just `migrate.max_calls`.
- Package versions are `0.1.0-beta.1`.

### Known limitations

See [docs/known-limitations.md](docs/known-limitations.md). The main ones: live-turn redaction does not mask e-mail, IP, phone numbers, account ids or handles; other people's facts are stored as yours; the third-person check can miss; English-only stemming; no decay yet; no LICENSE file yet.

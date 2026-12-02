# 02 Architecture — Local Interactive Control Console (Phase 1)

## Stack & Layout
- Runtime: Node.js >= 24 (`node:http`, `node:sqlite`, `node:crypto`), zero external runtime dependencies.
- New modules in `packages/core/src/control/`:
  - `console-api.ts`: HTTP-agnostic domain actions (state aggregation, config validation/save/reload, model location, memory/agenda/notebook/schedule CRUD, Hermes/Claude host actions).
  - `console-server.ts`: Hardened `127.0.0.1` HTTP server (`startConsoleServer`), CSRF/Origin/Host/token checks, CSP headers, 128 KB body limit, single-use delete confirmation tokens.
  - `console-ui.ts`: Self-contained single-file HTML/CSS/JS UI (`renderConsoleHtml`), DOM built via `createElement`/`textContent` (no `innerHTML` with user data), EN/ZH UI toggle.
- Existing `dashboard.ts` (`valise inspect web`) remains untouched and read-only.

## One-Way Dependencies
- `cli.ts` -> `console-server.ts` -> `console-api.ts` + `console-ui.ts`
- `console-api.ts` -> `dashboard.ts`, `doctor.ts`, `notebook.ts`, `forget.ts`, `schedule/file.ts`, `service/config.ts`, `service/presets.ts`, `service/batch-compile.ts`, `service/api.ts`, `store/items.ts`, `store/experience.ts`, and dynamic `import('@valisememo/hermes/init.ts')`.
- No cross-package relative paths (`../../`), no imports from `docs/`.

## Verification
- `npm test` (including `packages/core/test/control/console.test.ts` and `test/repo/*.test.ts`)
- `npm run typecheck`
- `.guardrails/verify.sh`
- Live browser check of `valise ui` at `1280x800` viewport.

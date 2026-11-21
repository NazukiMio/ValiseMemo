# H-experience-1 — Hermes request and transcript integration

## Deliverables

- `adapters/hermes/__init__.py` registers an in-process Hermes context engine and delegates compression, tool-result pruning, token tracking and session binding to Hermes's installed `ContextCompressor`. It enables memory only for the configured direct Telegram chat with a matching, context-bound actor, session, and platform message ID.
- `adapters/hermes/worker.ts` uses the local TypeScript core for redaction, capture, session rollover, frozen profiles, hybrid recall, evidence controls, and stateless batch apply. Its adapter tables retain Hermes message identities, frozen profile bytes, handles, sent injection references, and source pointers for handoff. The profile text is cleared synchronously when forgetting or a visibility downgrade invalidates it.
- `adapters/hermes/tools.py` exposes `archive_lookup`, `memory_view`, `memory_correct`, and `memory_forget` through the native engine tool surface. Hermes persists a receipt in the tool-result slot. Only the current request replaces the receipt with the redacted result, preserving tool chronology and keeping the result out of later replay. Previous-turn viewing omits private material.
- `adapters/hermes/profile-overlay.yaml` is the merge template for a dedicated trial profile. `adapters/hermes/verify_installed.py` exercises the actual installed agent with a loopback OpenAI-compatible stub and two temporary SQLite stores.

Only a selected outgoing request receives the memory profile and current block. Existing Hermes history stays available to Hermes. A resumed adapter recovers missing assistant or tool tails only when their preceding user turn was already admitted to ValiseMemo. Pre-install or unauthorized user rows do not enter the ledger on replay. Synthetic compaction rows are excluded. Platform IDs and durable message UIDs distinguish retries from distinct occurrences with the same text.

Native Hermes compaction reduces the provider context while ValiseMemo retains the message identities and data it admitted. A logical ValiseMemo boundary freezes a new profile. Pressure- or turn-count rollover adds a bounded card to the new request when open-visibility, global-scope sources survive. It cites the preceding user request, an explicitly stated next action if present, and recent uncompiled active instructions. The shared directive detector now stages natural Chinese requests such as “以后请先说结论”.

Batch compilation starts after 30 seconds of idle time by default, with at least two eligible user turns. A real boundary or pending rewrite can run a shorter batch. A new authorized turn defers a pending idle timer. The Python host uses its installed OpenAI SDK for one explicitly configured route, requests high reasoning and JSON output, and disables retries, redirects, proxy inheritance, and alternate provider routing. Batch validation or process exit leaves uncommitted records for a subsequent attempt.

## Installed-host verification

Installed Hermes source revision `4162ecf11f6`. Node v26.10.0. The test sets `HERMES_DISABLE_LAZY_INSTALLS=1`, permits Python network resolution only for loopback hosts, and never starts the gateway.

```sh
node_modules/.bin/tsc --noEmit --strict --target esnext --module nodenext \
  --allowImportingTsExtensions --skipLibCheck --types node adapters/hermes/worker.ts
node --test --experimental-sqlite --no-warnings packages/core/test/capture-m13.test.ts

HERMES_SOURCE="/path/to/installed/hermes-agent"
PYTHONDONTWRITEBYTECODE=1 "$HERMES_SOURCE/venv/bin/python" \
  adapters/hermes/verify_installed.py "$HERMES_SOURCE" \
  --embeddings http://127.0.0.1:62428/v1/embeddings \
  --sqlite-vec /path/to/vec0.dylib
```

Measured. Both installed-host modes passed with the real local Qwen endpoint and sqlite-vec v0.1.9. Shadow mode captured the admitted Chinese user turn and assistant reply with zero injections and zero compile requests. Active mode persisted the first turn before background compilation, combined two turns in its first high-reasoning stub call, and retrieved the compiled schedule later. Ordinary requests, provider retries, a cold adapter reload, and tool follow-ups each carried one current block. The archive result included the redacted original excerpt on the wire. The durable transcript stored the receipt, and both ledgers maintained user, assistant call, tool result, and assistant reply order.

Measured. Hermes committed actual in-place compression with a stub summary. Its persisted synthetic summary stayed outside the Valise ledger. The following multimodal request preserved its image part and carried the source-cited rollover handoff. Permanent correction took effect with the frozen profile unchanged. Inspection and forgetting passed through real Hermes tool dispatch. The forgotten item and frozen copy were absent from the Valise store. TypeScript adapter checking passed, and all 110 core capture tests passed.

The test can run without the two vector flags to exercise lexical fallback. That mode checks the host plumbing only. The embedding deployment uses the pinned assets in the H-experience-2 report.

## Isolated profile and rollback

1. Choose a separate `HERMES_HOME` for the trial. Under that home, create `plugins/` and symlink `plugins/valisememo` to the absolute path of this checkout's `adapters/hermes/` directory. Use the installed Hermes profile setup and the Node 24 or newer executable for this profile.
2. Save the trial profile's original `config.yaml`. Merge the named keys from `profile-overlay.yaml`, unioning its disabled toolsets with the existing list and keeping all existing Telegram toolset entries while adding `context_engine`. If there is no prior Telegram list, the template uses the native Telegram bundle. Keep the existing skills and conversation SQLite. Use a fresh owner-only `valisememo.sqlite` under the trial home.
3. Set the exact direct chat and sender IDs. Configure the pinned loopback Qwen endpoint and sqlite-vec extension. Leave compilation disabled until the tenant approves and configures a specific high-reasoning OpenAI-compatible model, HTTPS base URL, and environment key. Use `foreground_model_location: local` only for a direct local provider. Set the desired timezone if it differs from the machine's.
4. Start the isolated profile in `shadow`. Verify capture in its Valise database, then change its mode to `active` and restart only the trial runtime. The config is loaded once for the host worker. If reusing an isolated Hermes history created under native memory, refresh its stored system prompt via Hermes before activating so it adopts the disabled native memory settings.
5. To roll back, stop the trial runtime and restore its saved profile configuration, including `context.engine`, `memory`, and the original toolset configuration. Start that isolated profile again with its existing `state.db`. Leave the original `MEMORY.md` and `USER.md` in place. Keep the separate Valise SQLite file if repeating the trial later.

The actual Telegram bot and gateway will be configured by the owner. No gateway was started and no installed profile config was edited. The SDK integration was measured only with the loopback stub. Provider-managed native compaction routes that bypass the Python compressor, the owner-operated Telegram gateway, and a cloud compile lane were not verified. Temporary corrections are scoped to the active Hermes turn and its tool loop. The adapter assumes the installed host's context-engine callbacks, message UID support, and task-bound gateway identity contract.

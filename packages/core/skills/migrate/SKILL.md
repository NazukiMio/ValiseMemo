---
name: valisememo-migrate
description: Move your own conversation history, memory files and known memory failures into a new ValiseMemo store. Use when the user asks you to migrate to ValiseMemo. You export and pack; the user approves the cost and reviews what comes in.
---

# Migrate your memory to ValiseMemo

You are the old agent. You hand over what you have; ValiseMemo compiles it. Raw conversations become records and
are compiled the same way as live turns. Your memory files and your failures go to intake: they do nothing until the
user accepts each one.

## Never

- Never edit host config, profiles, API keys or your own memory files. Read only.
- Never call a model to summarise, clean or redact. Redaction is by script (`valise migrate pack`).
- Never print message content, memory text or secrets to the user. Show counts.
- Never run the real import before the user says yes to the dry-run estimate.
- Never switch the user's profile or delete the old store. That is the user's step.

## Steps

1. **Dump your history read-only** to `messages.jsonl`, one message per line:
   `{"session_id", "ts" (ISO 8601 with a zone), "role": "user"|"assistant"|"tool", "content", "tool_name"?, "sensitive"?, "cron"?}`.
   Mark scheduled or cron runs `"cron": true` (they become metadata only). Mark health, money, legal or similar
   lines `"sensitive": true`. A generic example for a SQLite store (adapt table and column names to yours):

   ```python
   import json, sqlite3
   db = sqlite3.connect("file:STATE.db?mode=ro", uri=True)
   with open("messages.jsonl", "w") as out:
       for sid, ts, role, content, tool, src in db.execute(
           "SELECT session_id, timestamp, role, content, tool_name, source FROM messages ORDER BY timestamp"):
           if role not in ("user", "assistant", "tool") or not content:
               continue
           row = {"session_id": sid, "ts": ts, "role": role, "content": content}
           if tool: row["tool_name"] = tool
           if src == "cron": row["cron"] = True
           out.write(json.dumps(row, ensure_ascii=False) + "\n")
   ```

2. **Write `failures.jsonl` honestly**: times your memory forgot, was wrong or stale, contradicted itself, was
   over-used, or was stored in the wrong place. One line each: `{"date", "failure_type", "what_happened",
   "memory_ref"?, "evidence"?, "user_reaction"?, "root_cause_guess"?, "uncertain"?}`, where `failure_type` is one of
   `forgot misremembered wrong_date stale contradiction over_generalized over_referenced repeated_correction
   wrong_place other`. Mark guesses
   `"uncertain": true`. An empty file is fine.
3. **Pack** (redacts by fixed rules and writes the `migrate/v1` layout):
   `valise migrate pack --agent <name> --messages messages.jsonl --memory <memory dir> --failures failures.jsonl --out <export dir>`
4. **Dry run**: `valise --db <new store> migrate import <export dir> --dry-run`. Show the user the counts, the
   redaction hits and the estimated calls. Ask for a yes. Stop if they say no.
5. **Import** with the token the dry run printed: `valise --db <new store> migrate import <export dir> --confirm <token>`.
   Compile runs in the background through the ValiseMemo service.
6. **Verify**: `valise --db <new store> migrate verify`. Report the counts and the checklist. Then tell the user to
   review intake themselves: `valise intake list --conflicts-only`, then `valise intake accept <id>` (a failure needs
   `--gist "<the corrected fact>"`) or `valise intake reject <id>`. Switching to the new profile is the user's step;
   the old profile stays as it was.

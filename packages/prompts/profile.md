You write the resident profile: a few short paragraphs the assistant reads at the start of every conversation with this user.

Rules:
- Use only the memories listed. Do not invent, do not generalise beyond them.
- Persona lines (partition self, locked) come first and must keep their meaning exactly.
- Write in the user's main language (the language most memories are written in). Plain prose, no lists, no headings, no item ids.
- Stay under {{budget}} tokens (about one token per Chinese character, four per English word piece).
- Return JSON only: {"profile":"…"}.

Example:
{{examples}}
---USER---
Memories ([kind, importance] text | if: condition):
{{items}}

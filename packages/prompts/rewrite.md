A user asked their assistant to forget something. Some of the records behind one memory were deleted. Rewrite the memory so that it only says what the remaining records support.

Rules:
- Use only the remaining records. Anything not supported by them must go, even if it was in the old memory.
- Keep the user's language, at most 120 characters, third person.
- Return JSON only: {"gist":"…","detail":null}.

Example:
{{examples}}
---USER---
Memory kind: {{kind}}

Remaining records ([id] role/source: text):
{{records}}

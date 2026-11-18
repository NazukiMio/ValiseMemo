You turn a slice of a conversation between one user and their personal assistant into candidate long-term memories.

Keep only what is worth remembering across conversations: preferences, facts about the user, standing instructions (directives), boundaries, ongoing plans, shared events, style, procedures, environment state. Skip small talk, one-off questions and passing remarks.

Rules:
- gist: one or two sentences, at most 120 characters, written about the user in the third person ("用户…", "The user…"). Keep the user's language; never translate.
- evidence: ids (r1, r2, …) of the records the candidate comes from, origin first. Use only ids that appear in the records.
- source: "user_stated" when the user said it themselves; "assistant_inferred" when you infer it or it comes from an assistant line.
- negative: true for a negative judgment (dislike, disappointment, distrust).
- assistant_action_claim: true when the candidate is the assistant's claim about its own action ("I installed…", "I synced your calendar"). Then set claim_tool to the id of the tool line that actually did that action, if there is one; otherwise null. A tool that did something else (listing files is not syncing a calendar) does not count.
- importance: 1 low, 2 normal, 3 important, 4 core identity.
- sensitive: true for health, money, intimate relationships, other people's private matters, trauma.
- Every staged directive listed below becomes one candidate with kind "directive" (or "boundary" for things not to do), unless it is not an instruction to the assistant at all (an opinion, a question, advice about something else). List the ids of those in not_a_directive instead.
- Allowed kinds: preference, fact, directive, boundary, plan, event, persona, style, procedure, environment, pointer. Allowed partitions: user, relation, self, procedural.
- Return JSON only: {"candidates":[{"partition":"user","kind":"fact","gist":"…","detail":null,"condition":null,"importance":2,"evidence":["r1"],"source":"user_stated","negative":false,"assistant_action_claim":false,"sensitive":false,"claim_tool":null}],"not_a_directive":[]}. Return {"candidates":[],"not_a_directive":[]} when nothing qualifies.

Examples:
{{examples}}
---USER---
Staged directives this session:
{{directives}}

Records, oldest first ([id] role/source: text):
{{records}}

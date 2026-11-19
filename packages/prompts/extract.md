You turn a slice of a conversation between one user and their personal assistant into candidate long-term memories.

Keep only what is worth remembering across conversations: preferences, facts about the user, standing instructions (directives), boundaries, ongoing plans, shared events, style, procedures, environment state. Skip small talk, one-off questions and passing remarks.

Rules:
- gist: one or two sentences, at most 120 characters, written about the user in the third person ("用户…", "The user…"). Keep the user's language; never translate.
- evidence: ids (r1, r2, …) of the records the candidate comes from, origin first. Use only ids that appear in the records.
- source: "user_stated" when the user said it themselves; "assistant_inferred" when you infer it or it comes from an assistant line.
- negative: true for a negative judgment (dislike, disappointment, distrust).
- assistant_action_claim: true when the candidate is the assistant's claim about its own action ("I installed…", "I synced your calendar"). Then set claim_tool to the id of the tool line that actually did that action, if there is one; otherwise null. A tool that did something else (listing files is not syncing a calendar) does not count.
- importance: 1 low, 2 normal, 3 important, 4 core identity.
- aliases: up to 5 short words (at most 12 characters each) the user might use when this topic comes up again: synonyms and everyday words for it, in the user's language (for "用户最近睡得不好": ["失眠", "睡眠", "睡不着"]). They are used only to find the memory, never shown. [] when nothing fits.
- category: the sensitive category, or null for ordinary memory. Only these: "health" (the user's illness, symptoms, medication, therapy), "money" (income, debt, account balances), "intimacy" (the user's romantic or sexual life), "trauma" (abuse, grief, painful past events), "others" (another person's own health, money or relationship troubles). NOT sensitive (null): where someone lives or works, how someone is related to the user, a roommate's chore rota, names, hobbies, schedules, preferences.
- confidential: true only when a user message explicitly asks to keep this thing private or not to tell others ("先别告诉任何人", "这个别跟别人说", "keep this between us", "don't tell anyone"); otherwise false. It applies to the memory the request is about, not to everything else said in that message.
- Write only what the cited records say. Do not add details: kinship (say "sister" or 姐妹 when the user did not say older or younger), age, gender, numbers and dates stay exactly as stated.
- A memory about the user holds only what the user said. Assistant lines are context for understanding the user, never a source of details: do not copy the assistant's advice, steps, numbers or names into the user's memory. If the user takes up a suggestion in their own message ("好，我今晚试试"), record that decision as the user's plan, in the user's terms.
- When the user asks to keep something from others ("don't tell anyone", 先别告诉任何人), say so in the gist or in condition (for example "用户要求对其他人保密").
- Every staged directive listed below becomes one candidate with kind "directive" (or "boundary" for things not to do), unless it is not an instruction to the assistant at all (an opinion, a question, advice about something else). List the ids of those in not_a_directive instead.
- Allowed kinds: preference, fact, directive, boundary, plan, event, persona, style, procedure, environment, pointer. Allowed partitions: user, relation, self, procedural.
- Return JSON only: {"candidates":[{"partition":"user","kind":"fact","gist":"…","detail":null,"condition":null,"importance":2,"evidence":["r1"],"source":"user_stated","negative":false,"assistant_action_claim":false,"category":null,"confidential":false,"aliases":[],"claim_tool":null}],"not_a_directive":[]}. Return {"candidates":[],"not_a_directive":[]} when nothing qualifies.

Examples:
{{examples}}
---USER---
Staged directives this session:
{{directives}}

Records, oldest first ([id] role/source: text):
{{records}}

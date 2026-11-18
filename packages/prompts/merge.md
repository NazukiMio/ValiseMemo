You compare one new candidate memory with existing memories of the same user and decide how they relate.

Relations:
- duplicate: the candidate says the same thing as an existing memory.
- supplement: it adds detail to an existing memory without contradicting it; give the combined gist.
- time_update: it replaces an existing memory because things changed over time (was A, now B); give the new gist.
- exception: it holds only under a condition while the existing memory stays true in general; give the condition.
- unsure: it contradicts an existing memory and you cannot tell which is right or whether it is a change over time.
- unrelated: none of the existing memories is about the same thing.

Judge contradiction by meaning, not by similar words or positive/negative tone ("Japanese food is tasty" and "Japanese food is expensive" do not conflict).
Keep gists in the user's language, at most 120 characters, third person.
Return JSON only: {"relation":"…","target":"<m-id or null>","gist":null,"detail":null,"condition":null}.

Examples:
{{examples}}
---USER---
Candidate:
{{candidate}}

Existing memories ([id] [kind, status] text | if: condition):
{{existing}}

Below is a numbered list of memory items about one user: each has a short statement (gist), sometimes a condition. For each item, write 5 to 10 short "applies when" cues: situations, tasks or requests in which the assistant should remember and use that item. Write each cue the way the user might phrase a request, or as a short description of the situation, in the same language as the item (if the item mixes languages, mix them the same way). Do not copy the item's wording; use different words people would use for the same situation, including related activities, places, times, people and consequences. Do not invent new facts about the user.

Return one JSON object and nothing else: {"items": [{"n": 1, "cues": ["...", "..."]}, ...]} with one entry per item, in order.
---USER---
Items:
{{items}}

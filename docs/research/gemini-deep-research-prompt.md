# Gemini Deep Research 提示词：为 ValiseMemo 找真正可借鉴的做法

> 给用户看的说明：把下面"---"之后的全部内容原样粘贴给 Gemini Deep Research。提示词用英文写（模型读英文更稳），要求它用简体中文出报告。资料清单是 2026-11-30 从 `researchMemos.md` 和 Awesome-Agent-Memory（742 星，当天更新）里按简介筛出来的；没有打开任何一篇原文。项目背景只写了设计和测得的数字，不含任何个人信息或真实对话。

---

# Task

You are researching on behalf of a small open-source project, **ValiseMemo**: a long-term memory layer for personal-assistant agents. Your job is to find ideas we can **actually borrow**, given our design, constraints and measured weaknesses described below. Then write a report of **directions**, not summaries.

Read the project context carefully first. Most published memory systems solve problems we do not have (enterprise knowledge, coding agents, multimodal, model training) or use approaches our principles rule out. A good report says no to most sources and explains the few that fit.

# Project context

## What ValiseMemo is

- A personal, isolated, **learning search engine for one user's agent**, plus a small always-on context. It is **not an agent and not a harness**: it never generates user-facing text and never owns the conversation loop.
- Hosts today: Claude Code (plugin with hooks and MCP), Hermes (a personal assistant on Telegram, one-to-one chat), and a CLI. Every current host is a one-to-one conversation with one user.
- Users: individuals, mostly Chinese-speaking with some English. Chinese text handling is a first-class requirement.
- Architecture:
  - a local daemon with one SQLite database;
  - hooks first, MCP as the fallback;
  - TypeScript; license AGPL-3.0.
- **Storage tiers:**
  - raw records: the redacted ledger of every turn;
  - a resident profile: frozen per session, with a hard token budget;
  - a recent tier;
  - a knowledge tier of compiled items: short natural-language gists with structured metadata (kind, partition, status, source, time, importance, visibility, category);
  - a separate **timeline ("agenda") tier**: dated past events and future plans with occurrence spans and a precision (day, weekend, week, month, season, year, approx). It is never injected by default; it is only scanned when the user's message asks about time.
- **Write path ("sleep compile"):** batched and offline. A mid-tier model (Sonnet-class) extracts and updates items from each batch of turns; then a cheap model (Haiku-class) runs a separate agenda pass and a separate cue pass. One cheap call per batch per pass. Write cost matters: personal users pay for every call.
- **Read path:** no generative model at all. Each turn uses:
  - hybrid recall: SQLite FTS5 with CJK-aware tokenization, plus local embeddings;
  - deterministic time-cue rules that resolve "下个月" or "last Wednesday" to a date range;
  - token budgets per block (the time block is 120 tokens; own-schedule questions get 200).
  - Each injection is logged and explainable.
- **Learning today:** after each batch, a judgment of whether each injected item was "used" by the assistant feeds a Beta-style weight, (used + α) / (injected + α + β), on item–tag edges. **Learned weights may only rank, never admit an item past a privacy gate.**
- **Raw archive lookup:** a tool the assistant can call. Today it builds a throwaway lexical (FTS5) index over raw records on every call, with no persistent index and no embeddings.
- **Privacy model:**
  - visibility is open, private or sealed;
  - sensitive categories are health, money, intimacy, trauma and others;
  - a derived level, c1–c4, is computed by code from visibility, category and config (never labelled by a model);
  - IAM roles (worker sub-agents, external tools, a future one-way calendar "sync" role that can read only c1) are enforced in code;
  - a "model location" setting (local or cloud) decides what may be sent to a cloud model.
- **Forget:** "forget" means stop using it, and the history is kept; "delete" is a separate, cascading user action.

## Design principles (hard constraints for your recommendations)

1. **Math and code before prompts.** If counts, weights, thresholds, statistics or deterministic rules can do it, code does it. A model only does the small step code cannot (for example, labelling a category). Prompts are used only after a measured run shows code falls short.
2. **No rule creep.** Edge-case misfires are fixed structurally (a better representation, a learned weight, an evaluation set), not by adding exception lists or more regexes.
3. **Private guards occasions and other roles, not the main assistant.** If the user said it to their assistant, the assistant may use it. Privacy labels exist to keep content out of the wrong occasion (group chats, shared screens, outward sync) and away from other roles, through code-level IAM.
4. **Low user burden.** Presets first; the user should not have to configure or curate memory.
5. **Harness level, not weight level.** No fine-tuning, no RL training of models, no parametric memory. Whatever "learning" we do happens in our own database through counts, weights and indexes.
6. **Cheap and bounded.** Personal users. Prefer zero extra model calls on the read path, and at most one cheap call per batch per pass on the write path. Every block has a hard token budget, and untriggered turns must stay byte-identical.
7. **Local-first and single-file.** SQLite; no graph database server; nothing that requires a hosted service.

## What we have measured (where we are weak)

All numbers come from our own runs.
- **LoCoMo, Standard categories 1–4** (96 questions, 2 conversations):
  - baseline 50/96 → 57/96 with the timeline tier (Haiku judge), or 48 → 55 with a calibrated judge plus adjudication;
  - not yet significant (p ≈ 0.065).
- **A fresh synthetic timeline set** (4 personas: 3 Chinese, 1 English; 52 probes; ground truth from the generator): answerable probes went from 6/28 to 23/28 (p = 0.0001).
- **Root cause of the baseline failures:** of 46 LoCoMo failures, 21 were events the write path judged not worth remembering ("never stored"). The timeline tier now covers 11 of those 21. Write-side judgment of "what deserves memory" is fixed in a prompt and is the same for every user.
- **Compile noise is large.** Two compiles with identical settings differ by about ±6 on 49 questions in one conversation. The count of items labelled private ranged 26, 27 and 39 across three compiles, because the model's "intimacy" labels are unstable. A code rule ("if one item from a raw record is private, its siblings become private") amplifies them, and 6 of 8 recall losses came from that cascade.
- **Owner detection fails.** We tried to decide in code whether a question is about the user's own schedule or about someone else (so private appointments show only for the former). Two rule rounds failed independent review:
  - pronouns (他/她), initials and names that are also month words leaked private rows;
  - a fail-closed version hid the schedule on 33 of 48 ordinary own-schedule phrasings.
- **Time-cue detector recall on a held-out list:** Chinese 81%, English 69%, with 2 false triggers in 100 negatives. The rules are a growing table of sentence patterns.
- **Vague plans** ("下个月要去看车展", "before the end of the year …") often never become timeline rows. Relative weekdays ("上周三" said on a Thursday) are resolved by the model and are sometimes wrong.
- **Raw archive lookup is naive:** lexical only, rebuilt per call.

## Ideas we are already considering (evaluate these against the literature)

- A. Upgrade archive lookup to a persistent CJK full-text index plus the existing vector channel. Then test whether verbatim retrieval recovers the "never stored" questions, which would make a heavier fact-extraction tier unnecessary.
- B. Learn per-user memory preferences with numbers, not prompts. The model labels each candidate's category; code decides keep or weight from per-user category weights that rise on "had to look it up in the raw archive" and on "remember this", and fall on injected-unused and on forget.
- C. Move private-row gating for the main assistant from question parsing to occasion (host-declared one-to-one vs shared) plus role, with a marker on private rows, and let the main model judge who the question is about.
- D. Replace the sentence-pattern time-cue table with: code extracts resolvable time expressions, then a question-form test.
- E. Let code, not the model, resolve relative dates: the model outputs the anchor phrase, and code resolves it against the utterance time.
- F. A person/subject field on items (self vs other), so other people's facts never sit in the resident profile.

# Research questions (in priority order)

1. **Write-side selection without fixed rules.** How do systems decide *what deserves memory* per user, and learn it from feedback, using statistics rather than prompts? Look for count- or utility-based admission, decision-theoretic memory management, recurrence-based consolidation, and feedback-driven reranking that can run as plain math in SQLite. What failure modes have been reported (feedback loops, drift, LLM-rewritten memories degrading over time)?
2. **Verbatim evidence vs extracted facts.** Is there good evidence that storing raw turns and retrieving them well (BM25, CJK n-grams, hybrid, neighbor expansion, iterative search) matches or beats LLM fact extraction on long-term conversational memory? At what cost? What should a persistent archive index look like for mixed Chinese and English?
3. **Privacy for personal memory in practice.** Occasion- or scope-based gating; multi-user and "who said what about whom" extraction; edge vs cloud splitting; provenance and authority; and how benchmarks test privacy (for example, probes on forgetting and scope). Which designs would solve our owner-detection problem without question parsing?
4. **Time.** Deterministic temporal expression resolution (especially Chinese), bi-temporal or validity-interval handling with deterministic supersession, future-oriented or anticipatory memory (plans, reminders) for assistants, and how vague-precision plans are stored and retrieved.
5. **Consolidation ("sleep", "dreaming").** What do production systems do offline, and which parts are deterministic? How do they keep compile noise and label instability from compounding?
6. **Evaluation honesty.** Which benchmarks or harnesses measure cost, latency and privacy as well as accuracy, and which published scores are known to be unreliable? What would a fair, cheap evaluation for a personal, Chinese-first memory layer look like?

# Sources to check

These were picked from titles and one-line descriptions only; nobody has read them yet. Check the ones that bear on the questions above. You may skip any that turn out irrelevant, and you may add sources you find, as long as each addition clearly answers one of the questions. **Treat vendor and leaderboard claims as claims**; say which results are independently reproduced.

## Write-side selection, learning from feedback (Q1)
- What Deserves Memory: Adaptive Memory Distillation for LLM Agents — https://arxiv.org/abs/2508.03341
- Beyond Heuristics: A Decision-Theoretic Framework for Agent Memory Management — https://arxiv.org/abs/2512.21567
- MemRL: Self-Evolving Agents via Runtime Reinforcement Learning on Episodic Memory (non-parametric; check whether its utility update is plain math we could run) — https://arxiv.org/abs/2601.03192
- RecMem: Recurrence-based Memory Consolidation — https://arxiv.org/abs/2605.16045
- Useful Memories Become Faulty When Continuously Updated by LLMs — https://arxiv.org/abs/2605.12978
- EvoMemState: Evolving Memory State for Personal Agents — https://arxiv.org/abs/2611.03743
- Memory Type Varies (MemoType) — https://arxiv.org/abs/2610.11573
- Why Bother Me Again? Benchmarking Personal Agent Memory for Interaction Preferences — https://arxiv.org/abs/2610.30485
- Know Me, Respond to Me: dynamic user profiling benchmark — https://arxiv.org/abs/2504.14225
- Generative Agents (recency / importance / relevance scoring; a baseline only) — https://arxiv.org/abs/2304.03442
- Products: Hindsight (learns from interaction feedback) https://hindsight.vectorize.io/ ; Mnemoverse (helpful or misleading ratings rerank) https://mnemoverse.com ; RetainDB (reuse-based reinforcement) https://retaindb.com ; Honcho (user modeling) https://honcho.dev/
- News: Perplexity "self-improving memory" https://www.perplexity.ai/hub/blog/self-improving-memory-for-agents

## Verbatim evidence, retrieval and indexing (Q2)
- Is Complex Agentic Memory Always Needed? Naive RAG Is Stronger Than We Thought — https://arxiv.org/abs/2610.30755
- Rethinking How to Remember: Beyond Atomic Facts (TriMem) — https://arxiv.org/abs/2605.19952
- Beyond RAG for Agent Memory: Retrieval by Decoupling and Aggregation — https://arxiv.org/abs/2602.02007
- Goal-Directed Search Outperforms Goal-Agnostic Memory Compression — https://arxiv.org/abs/2511.21726
- Is Grep All You Need? How Agent Harnesses Reshape Agentic Search — https://arxiv.org/abs/2605.15184
- SimpleMem — https://arxiv.org/abs/2601.02553 ; LightMem — https://arxiv.org/abs/2510.18866
- HippoRAG — https://arxiv.org/abs/2405.14831 ; HippoRAG 2 (From RAG to Memory) — https://arxiv.org/abs/2502.14802. Personalized PageRank is math; check whether it is worth it at personal scale.
- Mem0 (extract-and-update cost and accuracy) — https://arxiv.org/abs/2504.19413
- A-MEM (linking notes) — https://arxiv.org/abs/2502.12110
- Agent Memory Leaderboard (public Add/Search evaluation; several top entries are plain retrievers) — https://agentmemories.ai/home , results thread https://news.ycombinator.com/item?id=49281370. Entries worth a look:
  - InvMem (vanilla RAG, ranked #1 in academic textual): https://github.com/wenxiaof345-ctrl/vanilla-rag-memory
  - ReFind (iterative BM25 search planning): https://github.com/imlrz/ReFind
  - ActiveMemoryIndex (verbatim turns plus first-person facts): https://github.com/linxuhao/ActiveMemoryIndex
  - AML Memory MVP (CJK FTS5, character n-grams, neighbor expansion): https://github.com/0xboyu/aml-memory-mvp
  - Chronicle Memory (temporal and session-diversity bonuses): https://github.com/simple-boy/Chronicle-Memory
  - Hybrid Memory Search (BM25 and dense fusion): https://github.com/cydd-1972/hybrid_search
- Comparable products:
  - funes (verbatim memory of Claude Code and Hermes sessions, no LLM at ingest): https://github.com/huggingface/funes
  - Claude-Mem (hook-based Claude Code memory): https://github.com/thedotmack/claude-mem
  - Wontopos (no language model in the retrieval path; claims 95.7% LongMemEval-S; check whether that is reproduced): https://wontopos.com/
  - birkin-mnemosyne (BM25 with CJK bigrams; model curation clamped by a deterministic executor): https://github.com/ashmoonori-afk/birkin-mnemosyne

## Privacy, scope, multiple people (Q3)
- MemPrivacy: Privacy-Preserving Personalized Memory Management for Edge-Cloud Agents — https://arxiv.org/abs/2605.09530
- Who Remembers What? Multi-Granularity Memory Extraction for Multi-User, Multi-Agent Interaction (MixUA) — https://arxiv.org/abs/2611.10439
- Remembering When: A Preregistered Test of Dates in AI Memory Systems (half the probes are private; covers forgetting and scope) — https://doi.org/10.5281/zenodo.24500314
- Mi-Memory (Xiaomi; personal-assistant lifecycle, provenance, correction, forgetting) — https://darwin-agent.github.io/Mi-Memory/
- Provenance and authority:
  - From Untrusted Input to Trusted Memory (memory poisoning study) — https://arxiv.org/abs/2606.04329
  - Securing LLM-Agent Long-Term Memory Against Poisoning (TMA-NM) — https://arxiv.org/abs/2606.24322
  - Mnemosyne by rsh1k (trust tiers by provenance) — https://github.com/rsh1k/mnemosyne
  - OWASP Agent Memory Guard — https://owasp.org/www-project-agent-memory-guard/
- MAQS: a 96-item audit checklist for agent memory (could serve as a checklist for us) — https://github.com/alexk202/memory-architecture-standard

## Time and anticipation (Q4)
- Zep / Graphiti (bi-temporal edges; we already studied the paper, so look only for invalidation and supersession details we could do deterministically in SQLite) — https://arxiv.org/abs/2501.13956
- T-Mem: Memory That Anticipates, Not Archives — https://arxiv.org/abs/2606.15405
- StreamMemBench: Streaming Evaluation of Agent Memory for Future-Oriented Assistance — https://arxiv.org/abs/2606.14571
- PASK: Toward Intent-Aware Proactive Agents with Long-Term Memory — https://arxiv.org/abs/2604.08000
- Toward Conversational Agents with Context and Time Sensitive Long-term Memory — https://arxiv.org/abs/2406.00057
- Lians agent memory (bitemporal, deterministic supersession, point-in-time recall, SQLite) — https://www.lians.ai/
- Meta "Active Memory" announcement (2026-10) — https://research.meta.ai/blog/muse-wonder
- Also find the best available deterministic Chinese temporal-expression normalizers (rule-based or statistical, usable from TypeScript or portable to it). Only name ones with an evaluation.

## Consolidation (Q5)
- OpenAI, "Dreaming: Better memory for a more helpful ChatGPT" (2026-06) — https://openai.com/index/chatgpt-memory-dreaming/
- Anthropic, "The components of agent memory" (2026-11) — https://www.anthropic.com/research/components-of-agent-memory
- Letta / MemGPT and its "sleep-time compute" posts — https://arxiv.org/abs/2310.08560 and the Letta blog (search "Letta sleep-time compute")
- From Storage to Experience: A Survey on the Evolution of LLM Agent Memory Mechanisms — https://arxiv.org/abs/2605.06716

## Evaluation honesty (Q6)
- The Benchmark Theatre: Why Almost Nothing You've Read About Agent Memory Scores Is True — https://essays.bloo-mind.ai/posts/2026-05-20-mem-eval/ (written by the list maintainer; weigh accordingly)
- Anatomy of Agentic Memory: Taxonomy and Empirical Analysis of Evaluation and System Limitations — https://arxiv.org/abs/2602.19320
- Agent Memory Benchmark (accuracy, latency and token cost) — https://agentmemorybenchmark.ai/
- Are We Ready For An Agent-Native Memory System? — https://arxiv.org/abs/2606.24775
- HaluMem: Evaluating Hallucinations in Memory Systems — https://arxiv.org/abs/2511.03506
- AMemGym — https://arxiv.org/abs/2603.01966 ; Beyond Static Dialogues — https://arxiv.org/abs/2605.31086
- Survey for orientation only: Memory in the Age of AI Agents — https://arxiv.org/abs/2512.13564

## Deliberately excluded (do not spend time here unless a source directly answers a question)
- Multimodal and video memory.
- Parametric memory, fine-tuning and RL training of models.
- Embodied and robot memory.
- Coding-agent project memory and decision ledgers.
- Multi-agent fleet memory.
- Harness and context-compaction engineering.
- Cognitive neuroscience papers.
- Projects marked disputed (MemPalace, Memvid).

# How to write the report

**Language:** Simplified Chinese. Keep technical terms and paper or product names in English.

**Hard rules:**
- **No pasted source text.** Never reproduce abstracts, long quotes or section-by-section paper summaries. At most one short quote (under 25 words) per source, and only when the exact wording matters. Explain mechanisms in your own words.
- **Directions, not literature reviews.** Every item must end in something ValiseMemo could do, or a reason it should not.
- **Evidence with numbers.** For every claim, give the source link and the setting behind the number (dataset, model, scale). Mark each claim as *reproduced by others*, *paper-reported* or *vendor-claimed*.
- **Respect our principles.** If an idea needs a prompt where code could work, extra read-path model calls, a graph server, a hosted service or model training, say so and either adapt it to our constraints or reject it.
- **Say "not found"** rather than guess. Do not invent numbers or features.

**Structure:**
1. **结论先行** (one page at most): the 5 most valuable directions for us, ranked. One line each: what to do, why, rough cost, and which of our measured weaknesses it addresses.
2. **按研究问题** (Q1–Q6): for each, 1–3 borrowable ideas. Each idea uses this template:
   - 机制: 2–4 sentences, in your own words.
   - 证据: numbers, setting, links, and the evidence grade.
   - 对 ValiseMemo 的落点: which component changes (write path, archive index, read path, privacy gate, time cues, evaluation), and how, concretely.
   - 代价: extra model calls, tokens, latency, storage, implementation size.
   - 风险与反例: including any source that found the opposite.
   - 怎么用我们的条件便宜地验证: a test we could run on our own sets (LoCoMo conv-0/1, our synthetic Chinese timeline set, held-out phrasing lists) with a pass bar.
3. **对我们已有设想的判断:** for each of A–F above, one paragraph: support, refine or reject, with evidence.
4. **不值得借鉴:** a short table of the popular approaches you rejected, one line of reason each (for example: graph database, LLM-rewritten memory, agent self-editing memory).
5. **开放问题:** at most 5 things the literature does not settle that we should test ourselves.

**Length:** about 5,000–8,000 Chinese characters in total. Prefer fewer, better-supported ideas over coverage.

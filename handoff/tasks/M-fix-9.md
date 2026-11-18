# M-fix-9: make context links precise (fewer needless tombstones)

Role: dev. Report to `handoff/reports/M-fix-9.md`. Commits by the orchestrator.
Suggested: Opus, medium; small task, two-line plan is enough. Source: your own measurement in `handoff/reports/M-fix-8.md` (5 of 8 unrelated phrase pairs got context-linked).

## Goal

Cut spurious context links without letting a real copy escape. A missed copy is a privacy leak; a spurious link is only a needless tombstone and a rewrite call. Keep the bias: when unsure, link.

## Items

1. Ignore verbatim windows (and shared keys) made only of high-frequency function characters or words: Chinese `的了是在我你他她它这那有也就都和与及吗呢吧么啊着过个们` and short common English words (the, and, you, was, are, for, not, but, have, with, that, this, from), plus the generic fixed phrases from your probe (`觉得这个`, `一起去`, `知道了`, `is fine`, `really like`). A window counts only if it contains at least one character or word outside that list.
2. For `sharesContent`-based linking require two shared keys that are not in the list (the F4 check itself keeps its current behaviour; only the context linker uses the stricter variant, so confirm no F4 test changes).
3. Tests: your 8 probe pairs: at most 1 spurious link; and real copies still link: the audit H1 sentence (`密室在钟楼背后`), a verbatim copy of an English phrase of ≥ 8 characters with a rare word, a copied name or number, a copied proper noun inside a longer paraphrase. Pin one known miss (a copy made only of listed words) as a documented limit.
4. Re-measure on the M2 fixture (should stay 0 spurious) and report numbers.

## Not in this task

Anything else in M-fix-8's design. Do not touch `adapters/`, `docs/`, `eval/datasets/`, `future/`, `AGENTS.md`.

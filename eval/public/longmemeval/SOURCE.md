# LongMemEval source

Pinned 2026-11-21. Files are fetched into `$VALISE_BENCH_CACHE/longmemeval/` (default `~/.cache/valisememo-bench/longmemeval/`), outside the repo, and are never committed. The repo stores question ids only (`ledger.json`). `fetch.mjs` verifies the sizes and sha256 below; the orchestrator already fetched them, so do not re-download.

| Item | Value |
|---|---|
| Benchmark | LongMemEval (long-term interactive memory for chat assistants), 500 questions |
| Data source | Hugging Face `xiaowu0162/longmemeval-cleaned`, revision `98d7416c24c778c2fee6e6f3006e7a073259d48f` |
| `longmemeval_s_cleaned.json` (variant `s`) | 277383467 bytes, sha256 `d6f21ea9d60a0d56f34a05b609c79c88a451d2ae03597821ea3d5a9678c3a442` |
| `longmemeval_oracle.json` (variant `oracle`) | 15388478 bytes, sha256 `821a2034d219ab45846873dd14c14f12cfe7776e73527a483f9dac095d38620c` |
| Evaluation source | GitHub `xiaowu0162/LongMemEval`, commit `9e0b455f4ef0e2ab8f2e582289761153549043fc`, `src/evaluation/evaluate_qa.py` |
| `evaluate_qa.py` | 7436 bytes, sha256 `ecce9c4c79dc89d99534ac17b383a5cbb5b9f0c69ee98adaf0684742e3d95251` |
| Licence | MIT (upstream `LICENSE` kept as `LICENSE.upstream` in the cache; sha256 `d3c4b9aa54759df6ded337978a6f3b55b75615e5e4525c3b82d7e2627d4b9732`) |

## Judge
`node eval/public/longmemeval/extract-judge.mjs` regenerates `<cache>/longmemeval/judge_prompts.json` from the pinned `evaluate_qa.py`: it checks the source sha256, copies each template string exactly (no paraphrase) and fails unless the seven keys (`single-session-user`, `single-session-assistant`, `multi-session`, `temporal-reasoning`, `knowledge-update`, `single-session-preference`, `abstention`) each have three `{}` slots. The loader (`judge.mjs`) fills them in order, as Python's `str.format` does: question, answer (rubric for preference, explanation for abstention), response.

Upstream judge setup in the script: model `gpt-4o-2024-08-06` (script name `gpt-4o`; also `gpt-4o-mini-2024-07-18` and a local `llama-3.1-70b-instruct`), temperature 0, `max_tokens` 10, the filled template as the only (user) message, label = the lower-cased reply contains `yes`. This harness uses the same prompt and label rule with the run's fixed judge model, and does not cap `max_tokens`. Scores are therefore comparable to published numbers only if the judge model matches (docs/07 §7.8 rule 6).

The dataset's `question_id` ending `_abs` selects the abstention template, as upstream does.

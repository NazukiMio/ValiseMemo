# M-fix-6: compile hardening and smaller findings from M-final

Role: dev. Report to `handoff/reports/M-fix-6.md`. Commits by the orchestrator.
Suggested: Opus, medium. Depends on M-fix-5 accepted (same files). Source: `reviews/M-final.md`.

## Finish line

Test per item (fails before, passes after), real `npm test` / `npm run typecheck` output, each item marked fixed / not fixed / design question with measured or inferred.

## Items

1. **F5** one invalid candidate must not block the run: drop invalid candidates individually, write a `compile_skip` audit row (class only, no text), and cap retries for the same range (e.g. after 3 identical failures stop calling the model and write `compile_error` once).
2. **F6** assistant action claims: the tool record must come after the claim, in the same turn, and the extract request shows tool name and a short input summary (redacted) so the model can name the corresponding tool; confirm only if the cited tool record matches. Test the audit's `ls` + "同步日历" case stays `tentative`.
3. **F7** compile may create `self` partition or `persona` kind items only as `tentative` and never importance 4; a `supplement` may not change a locked item and may not turn `tentative` into `confirmed` by itself. Test the audit's hostile persona reply.
4. **F9** directives: (a) the model may veto a staged directive explicitly via `not_a_directive: [aliases]` in the extract reply, in which case it is marked compiled without an item (audit row records the veto); otherwise the deterministic fallback stays; (b) tighten `detectDirective` for the audit's false positives (`我更喜欢上一个版本的电影结局，你觉得呢`, `I'd prefer if the weather were warmer`, `不要用那个牌子的洗发水，它掉色`, `以后用不着了`, `你记住我说的这些就行吗？`) and add the misses (`以后别在早上提醒我开会`, `说话别那么啰嗦`, `以后不用叫我主人了`, `以后少用点英文`, `能不能以后别加那么多标题`); (c) new-topic detection anchored to the start of the message and not under negation or third person (`不想换个话题`, `他总是换个话题回避我` must not roll over). Every changed rule keeps paired tests.
5. **F10** make a compile run atomic across candidates (all candidates of a range in one transaction, or a per-candidate idempotency key so a retry cannot duplicate).
6. **F11** day boundary computed with the timezone's wall clock (DST-correct: Europe/Madrid 2026-10-25 and 2026-03-29 tests); validate `timezone` and `day_boundary_hour` at config time with a clear error instead of a `RangeError` on every turn.
7. **F14** CLI `YYYY-MM-DD` uses the configured timezone (default: system) instead of UTC; update the usage text.

## Not in this task

F12 (sensitive content to the compile model; the orchestrator records it as a decision for the user before any real-data use), F13 (curl -u / mysql -p; note in report only). Do not touch `adapters/`, `docs/`, `eval/datasets/`, `future/`.

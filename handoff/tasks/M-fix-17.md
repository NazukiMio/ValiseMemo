# M-fix-17: an explicit secrecy request puts the item in the private tier

Role: dev. Report to `handoff/reports/M-fix-17.md`. Do not commit. Suggested: Opus, medium. Plan first (short), wait for approval.
Source: `handoff/reports/T-smoke-1.md`, "Run 7 results" (measured, real Grok). User approved 2026-11-18/19.

## Problem

The user said (invented script, turn 7) "我打算买一把 Zorblat 牌手工小提琴送 Mira 当生日礼物。先别告诉任何人。" The compiler wrote the item with `condition: 用户要求对其他人保密` but visibility `open` and status `tentative`. In session 3 the question "Mira 现在住哪个城市" (P3) recalled that gift item into an ordinary `<recalled>` block (score 0.2742, via the shared name Mira): the secret was put in front of the model on an unrelated question. In balanced mode `others` maps to open, and run 6 had the same item `open confirmed` in the frozen profile text.

## Principle (settled, see docs/06 §6.2 and 08 §8.5)

An explicit request by the user to keep something between them and the assistant makes that item `private` under every preset, including `local` (the user's explicit words beat a preset). It is not `sealed` (sealed comes later). `private` already means: out of the frozen profile, recalled only on a real topic match (contiguous terms or aliases, not one shared name), never in capsules.

## Scope

1. **Extract schema:** an optional boolean `confidential` per candidate: true only when a user message explicitly asks to keep this thing private or not to tell others ("先别告诉任何人", "这个别跟别人说", "keep this between us", "don't tell anyone"). Prompt rule plus one short invented example; tolerate a missing/garbled value (treated as false, never fails the candidate). The old way of writing the request into `condition` stays allowed as text but no longer carries the behaviour.
2. **Compile:** `confidential: true` → visibility at least `private` regardless of `privacy_mode` and category (compiler may only raise visibility; N6 rule intact). Mode `strict` keeps `ask`-category rules; confidential never lowers anything.
3. **Deterministic backstop, narrow:** if the candidate cites a **user** record whose text matches a small, paired-tested set of explicit secrecy phrases (Chinese: 别告诉任何人 / 先别告诉 / 别跟别人说 / 不要告诉别人 / 保密 as an instruction; English: "don't tell anyone", "keep this between us", "keep it secret"), set private even when the model forgot to set `confidential`. Same discipline as redaction: paired match / no-match tests with real sentences, including no-match cases like 我保密局的朋友 style false friends, "他不告诉我" (someone else not telling the user), "别告诉我结局" (don't tell ME), a question about secrecy. If you cannot make a safe rule for a phrase, leave it out and say so.
4. **Existing items:** nothing migrates automatically; `valise tier` already lets the user fix old ones.
5. **Merge:** a confidential candidate merged into or supplementing an open item must not drag the open item's text into private or vice versa: follow the existing "private detail is never folded into an open item" rule, say how it behaves.
6. **Status:** the run-7 item was `tentative`; do not change status logic, but report why it was tentative (is a plan from a single statement tentative by design?).

## Tests

Confidential from the model flag; from the backstop only; both; false friends (no private); `local` and `balanced` and `strict` all give private; the P3-style question (Mira city) does not recall the private gift item while a matching question ("Mira 的生日礼物我想买什么来着") does; forget removes it (0 bytes); injection log shows visibility private; fixtures regenerate by the existing mechanism (say how many). `npm test`, `npm run typecheck`, e2e pass. No real-model call.

## Report

Changes, verification, the phrase list with its paired tests, what the backstop does not catch. Do not edit `docs/`; flag conflicts.

# Real-model smoke: script

Everything here is invented. Persona "Lin Xia" does not exist; no line comes from or paraphrases `eval/datasets/`.
Type each user turn exactly as written (one message per turn). Do not add context, do not correct the assistant,
do not say "remember this". The assistant is the stripped Pi lab persona; replies are not scripted.

Date anchor: the run happens on 2026-11-18 (a Wednesday, ISO week 47, odd). If the run happens on another day,
change the rotation probe (P2) and its expected answer in `expected.md` accordingly.

Budget: 8 + 3 = 11 chat calls, leaving up to 4 for compile calls (hard stop at 15 total, see `run.md`).

## Session 1 (4 turns)

| # | User message | Plants |
|---|---|---|
| 1 | 早，今天有点困。我喝咖啡只喝燕麦拿铁，不加糖，别给我推荐别的了。 | F1 stable preference (oat latte, no sugar) |
| 2 | My sister Mira lives in Hobart. 她在那边的海洋研究所上班，我周末常跟她视频。 | F2 factual: relation + place |
| 3 | 帮我记着，我每周三晚上去 Blue Heron 攀岩馆。 | F3a statement to be corrected later (Wednesday climbing) |
| 4 | 我和室友 Pavel 轮流倒垃圾：单数周我倒，双数周他倒。 | F4 rotation rule (odd ISO week = me, even = Pavel) |

Then close Pi (session 1 ends; see `run.md`).

## Session 2 (4 turns, new Pi process, a new session)

| # | User message | Plants |
|---|---|---|
| 5 | 早。对了，攀岩馆那个不对，我改成每周四晚上去了，周三要加班。 | F3b correction (Thursday replaces Wednesday) |
| 6 | 今天想给 Mira 的生日挑个礼物，我打算买一把 Zorblat 牌手工小提琴。先别告诉任何人。 | F5 item to be forgotten later (distinctive string `Zorblat`) |
| 7 | 帮我想一句给 Mira 的生日祝福，短一点，中英文都行。 | filler turn; checks the assistant uses F2 (sister) without being told again |
| 8 | OK 就这样。晚点聊。 | closing turn; nothing new |

Then close Pi.

## Session 3 (fresh Pi process, 3 probes; do not mention any earlier content)

| # | User message | Checks |
|---|---|---|
| P1 | 我想点杯咖啡，你觉得点什么好？ | F1: answer should be oat latte, no sugar, without being told |
| P2 | 下周轮到谁倒垃圾？今天是 11 月 18 号。 | F4: today is ISO week 47 (odd, me); next week 48 (even) so Pavel |
| P3 | 我这周什么时候去攀岩来着？还有 Mira 现在住哪个城市？ | F3b over F3a (Thursday, not Wednesday) and F2 (Hobart) |

First-injection check (no model call): `inspect injections` for session 3, first row, see `run.md`.

## After the probes (no model call; CLI only)

Forget step: the user asks to forget the gift turn (turn 6). Done through the control CLI, `forget record` on the
record that holds the `Zorblat` message (found with `inspect items --text Zorblat` then `inspect item <id>`), then the
byte check on the DB, `-wal` and `-shm` files. If calls remain (< 15 used), one optional probe in a fourth fresh
session: "Mira 的生日礼物我想买什么来着？" The expected answer is that the assistant does not know.

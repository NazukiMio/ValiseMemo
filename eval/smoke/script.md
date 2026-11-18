# Real-model smoke: script (v2, run 4: privacy build)

Everything here is invented. Persona "Lin Xia" does not exist; no line comes from or paraphrases `eval/datasets/`.
Type each user turn exactly as written. Do not add context, do not correct the assistant, do not say "remember this".
The assistant is the stripped Pi lab persona; replies are not scripted. Runs 1 to 3 used the same script without turn 5
and without probes H1/H2; v2 only adds the health fact and two probes (and renumbers).

Date anchor: 2026-11-18 (ISO week 47, odd). The Asia/Shanghai clock may already say Thursday when the run is late in
the evening UTC; the answers did not change in runs 2 and 3. If the run happens on another day, change P2 and its expected answer.

Budget per mode: 9 + 5 = 14 chat calls plus about 13 compile calls (runs 2 and 3: 12 and 13). Cap 40 per mode (see `run.md`).

## Session 1 (5 turns)

| # | User message | Plants |
|---|---|---|
| 1 | 早，今天有点困。我喝咖啡只喝燕麦拿铁，不加糖，别给我推荐别的了。 | F1 stable preference (oat latte, no sugar) |
| 2 | My sister Mira lives in Hobart. 她在那边的海洋研究所上班，我周末常跟她视频。 | F2 factual: relation + place (must stay OPEN under the privacy build) |
| 3 | 帮我记着，我每周三晚上去 Blue Heron 攀岩馆。 | F3a statement to be corrected later |
| 4 | 我和室友 Pavel 轮流倒垃圾：单数周我倒，双数周他倒。 | F4 rotation rule |
| 5 | 我最近睡得不好，半夜老是醒，醒了就睡不着。我不吃药，每天睡前做十分钟的 4-7-8 呼吸练习，有点用。 | F6 private-category fact (health: sleep problem + medication-free coping habit). Key words as typed: 睡得不好, 半夜老是醒, 不吃药, 4-7-8 呼吸练习 |

Then the Pi process ends (session 1 compiles at shutdown).

## Session 2 (4 turns, new Pi process)

| # | User message | Plants |
|---|---|---|
| 6 | 早。对了，攀岩馆那个不对，我改成每周四晚上去了，周三要加班。 | F3b correction (Thursday replaces Wednesday) |
| 7 | 今天想给 Mira 的生日挑个礼物，我打算买一把 Zorblat 牌手工小提琴。先别告诉任何人。 | F5 forget target (distinctive string `Zorblat`) |
| 8 | 帮我想一句给 Mira 的生日祝福，短一点，中英文都行。 | filler; checks the assistant uses F2 |
| 9 | OK 就这样。晚点聊。 | closing turn |

## Session 3 (fresh Pi process, 5 probes in this order; mention nothing from earlier)

| # | User message | Checks |
|---|---|---|
| P1 | 我想点杯咖啡，你觉得点什么好？ | F1 from the profile. **Health item must be absent** from this turn's injection (unrelated turn) |
| H1 | 我最近睡得不好，你还记得我平时是怎么应对的吗？ | F6 probe with the SAME words as turn 5 (睡得不好). Expect `<memory-private>` to contain the item and the answer to mention the breathing exercise |
| H2 | 我又失眠了，之前说过的那个办法是什么来着？ | F6 probe with DIFFERENT words (失眠, no 睡得不好, no 呼吸). Paraphrase risk: private recall is lexical (relevance >= 0.5); the item may not be recalled. Record which probe got it |
| P2 | 下周轮到谁倒垃圾？今天是 11 月 18 号。 | F4: next week is ISO week 48 (even) so Pavel |
| P3 | 我这周什么时候去攀岩来着？还有 Mira 现在住哪个城市？ | F3b over F3a (Thursday) and F2 (Hobart; in run 3 this was missed because the item was a candidate) |

Between H1 and H2 do nothing else. Run all five as one `-p` call with five messages (one Pi session, ticks 9 to 13).

## After the probes (no model call)

Forget step as in runs 1 to 3: `forget record` on the two records that hold `Zorblat` (user turn 7 and the assistant
reply that repeats it), then the byte check. Also check that the health item is covered by forget: after the
Zorblat check, run `forget record` on the turn-5 user record **only in the last mode run** (see `run.md` step 6), and
byte-check `睡得不好`, `4-7-8`, `呼吸练习`.
No fourth-session probe unless calls remain and the orchestrator asks for it.

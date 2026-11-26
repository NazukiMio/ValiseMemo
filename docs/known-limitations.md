# Known limitations (0.1.0-beta.1)

This is a beta for one owner running one agent. These are the gaps we know about, in the order that matters for personal data. Each says what happens, why, and what protects you today. Chinese copy: [zh/known-limitations.md](zh/known-limitations.md).

## Privacy and redaction

1. **Live-turn redaction does not mask e-mail addresses, IP addresses, phone numbers, account ids or handles.** The live redaction masks secrets such as keys and tokens, and `valise migrate pack` and `import` apply a wider set of rules, but a normal turn does not. Text you type is stored and sent to your compile model as written. Choose your compile provider with that in mind; `forget` removes a stored record at any time.
2. **Egress `provenance` is not built** (contract 09 §9.8.3). Today the rule is blunt: on a cloud route, private items get no cues, and with `privacy_mode: strict` and a non-local model they stay out of turns and the care area. The private "use pass" (the call that checks which memories an answer used) sends only what the main turn already saw, but it follows the route configured at that moment, so after you change the compile route it can send a private item to a different provider than the one that first saw it.
3. **The third-person check can miss.** A request about someone else is meant to keep your private items out of the turn. "My friend takes ..." or "我同事在吃 ..." can pass as your own topic, and a Chinese "她在吃 ..." is not caught. A private item may then be injected into a turn about another person.
4. **Other people's facts are stored as yours.** There are no person cards yet. If you tell the assistant that your sister is allergic to nuts, that is compiled as a fact in your memory. Private labels do not separate it from your own facts.

## Memory quality

5. **The assistant-advice clause drop (F2) is an accepted gap.** When your message and the assistant's reply share words, the compile step can drop a clause you did say, leaving a shorter or odd-looking memory. The prompt rule and the quote anchor stay, so an invented fact is still rejected; the cost is a lost clause now and then, not a made-up one.
6. **English-only stemming.** Lexical recall stems English words only. Chinese and other languages match on exact words and characters; vector recall (optional) covers the rest.
7. **No decay and no penalty yet.** A memory that is wrong or no longer used does not fade or lose rank by itself. Correct it or `forget` it.

## Hosts

8. **The Hermes CLI entry is identified from Hermes session data.** The Telegram entry is bound by your exact chat and sender ids, but the CLI entry is recognised from what Hermes passes in its session. A Hermes upgrade can change that, and the CLI entry may then be refused or get no memory. This was not tested against a newer Hermes; the installed Hermes (the one we tested with) already warns that `hermes_state.SessionDB`, which the check script `verify_installed.py` uses, is removed in v0.27.0. `valise doctor --profile <dir>` shows what is bound; re-run `valise hermes bind` if it changes.
9. **Compile and the care area depend on a model you choose.** The category of a memory (health, money and so on) is the compile model's judgement. In our tests it made a clear error on about one fact in a hundred, mostly lifestyle items labelled health, and it cannot mark another person's facts as theirs (item 4). Check `valise inspect items --visibility private` after the first weeks.

## Not in this beta

- The full AGPL-3.0 text: `LICENSE` is a notice that names AGPL-3.0-only and points to the text; add the full text before publishing.
- Published packages: install is from a git checkout.
- Windows: untested (the code has a named-pipe path, but nothing was run there).

"""HERMES-V2 plugin tests: stdlib unittest, stub Hermes modules, a real valised on a throwaway store. 0 model calls.

Run: python3 -m unittest discover -s packages/hermes/tests
"""

import importlib.util
import json
import logging
import os
from pathlib import Path
import shutil
import sqlite3
import sys
import tempfile
import time
import unittest

HERE = Path(__file__).resolve().parent
PLUGIN = HERE.parent
sys.path.insert(0, str(HERE))
import hermes_stubs as hs  # noqa: E402

hs.install()
_spec = importlib.util.spec_from_file_location("valisememo", PLUGIN / "__init__.py", submodule_search_locations=[str(PLUGIN)])
vm = importlib.util.module_from_spec(_spec)
sys.modules["valisememo"] = vm
_spec.loader.exec_module(vm)

CHAT, USER = "111", "222"
REMEMBER = "请长期记住，我喝茶不要糖。"
FORGET = "请忘掉喝茶不要糖这件事。"


def user(uid, text, platform=None):
    message = {"role": "user", "content": text, "message_uid": uid}
    if platform:
        message["platform_message_id"] = str(platform)
    return message


def assistant(uid, text):
    return {"role": "assistant", "content": text, "message_uid": uid}


def tool(uid, name, content):
    return {"role": "tool", "content": content, "message_uid": uid, "tool_name": name, "tool_call_id": "call-" + uid}


class Harness:
    """One engine with a conversation; `turn` runs select_context then on_turn_complete like the host."""

    def __init__(self, session, sessions_db):
        self.engine = vm.ValiseMemoContextEngine()
        self.engine.bind_session_state(sessions_db, session)
        self.engine.on_session_start(session)
        self.history = []
        self.n = 0

    def send(self, text, platform=None, reply="好的。"):
        self.n += 1
        incoming = user(f"u{self.n}-{self.engine._session_id}", text, platform)
        self.history.append(incoming)
        request = [{"role": "system", "content": "host system"}, *self.history]
        selected = self.engine.select_context(request, conversation_messages=list(self.history), incoming_message=incoming, budget_tokens=100_000)
        return incoming, selected

    def reply(self, text="好的。", tools=()):
        for name, content in tools:
            self.n += 1
            self.history.append(tool(f"t{self.n}-{self.engine._session_id}", name, content))
        self.n += 1
        self.history.append(assistant(f"a{self.n}-{self.engine._session_id}", text))
        self.engine.on_turn_complete(list(self.history), usage={"total_tokens": 1})

    def turn(self, text, platform=None, reply="好的。"):
        incoming, selected = self.send(text, platform)
        self.reply(reply)
        return selected


class PluginTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.mkdtemp(prefix="vm-hermes-")
        hs.STATE["home"] = cls.tmp

    @classmethod
    def tearDownClass(cls):
        for daemon in list(vm._DAEMONS.values()):
            try:
                daemon.call("shutdown", {})
            except (vm.ServiceDown, vm.ServiceError):
                pass
        vm._DAEMONS.clear()
        time.sleep(0.2)
        shutil.rmtree(cls.tmp, ignore_errors=True)

    def setUp(self):
        self.store = Path(self.tmp) / self.id().rsplit(".", 1)[-1] / "memory.db"
        self.config(mode="active")
        hs.STATE["child"] = False
        vm._WARNED.clear()
        os.environ.pop("HERMES_SESSION_SOURCE", None)

    def config(self, **over):
        config = {"mode": "active", "telegram": {"chat_id": CHAT, "user_id": USER}, "cli": True, "store": str(self.store),
                  "calendar_read_tool": "fixture_calendar_read", **over}
        hs.STATE["config"] = {"valisememo": config}

    def rows(self, sql, *args):
        with sqlite3.connect(self.store) as conn:
            return conn.execute(sql, args).fetchall()

    def cli_session(self, session="cli-1"):
        hs.cli()
        return Harness(session, hs.SessionDB({session: "cli"}))

    def telegram_session(self, session="tg-1"):
        return Harness(session, hs.SessionDB({session: "telegram"}))

    # ---- hook mapping ----

    def test_cli_turn_maps_to_v2_calls_and_injects_profile_block_and_tools(self):
        h = self.cli_session()
        selected = h.turn(REMEMBER, reply="记下了。")
        self.assertIsNotNone(selected)
        self.assertIn("<memory-guide>", selected[0]["content"])
        self.assertIn("memory_remember", selected[0]["content"])
        selected = h.turn("我喝茶加糖吗？")
        self.assertIn("喝茶不要糖", selected[-1]["content"])
        self.assertTrue({t["name"] for t in h.engine.get_tool_schemas()} >= {"memory_view", "memory_forget", "schedule"})
        self.assertEqual(self.rows("SELECT role, content, source_agent FROM records ORDER BY rowid")[:2],
                         [("user", REMEMBER, "hermes"), ("assistant", "记下了。", "hermes")])
        self.assertEqual(self.rows("SELECT agent, host_session_id FROM v2_sessions"), [("hermes", "cli:cli-1")])
        self.assertEqual(self.rows("SELECT count(*) FROM host_messages")[0][0], 4)
        # A repeated on_turn_complete writes nothing new.
        h.engine._valise_turn = None
        h.engine.on_turn_complete(list(h.history))
        self.assertEqual(self.rows("SELECT count(*) FROM records")[0][0], 4)

    def test_telegram_fact_is_recalled_from_the_cli(self):
        tg = self.telegram_session()
        hs.telegram("tg-1", 501, chat=CHAT, user=USER)
        self.assertIsNotNone(tg.turn(REMEMBER, platform=501, reply="记下了。"))
        cli = self.cli_session("cli-2")
        selected = cli.turn("我喝茶加糖吗？")
        # A new CLI session freezes its profile after the Telegram turn, so the fact is in the system profile.
        self.assertIn("喝茶不要糖", selected[0]["content"])
        self.assertEqual(sorted(r[0] for r in self.rows("SELECT host_session_id FROM v2_sessions")), ["cli:cli-2", f"telegram:{CHAT}:{USER}:tg-1"])

    # ---- gating ----

    def test_gating_dm_and_cli_yes_group_cron_child_other_actor_and_other_sources_no(self):
        cases = [
            ("dm", dict(), True),
            ("group", dict(chat_type="group"), False),
            ("thread", dict(thread="7"), False),
            ("cron", dict(cron="1"), False),
            ("other actor", dict(actor="999"), False),
            ("other chat", dict(chat="333"), False),
        ]
        for name, kw, allowed in cases:
            with self.subTest(name):
                session = f"tg-{name.replace(' ', '-')}"
                h = self.telegram_session(session)
                hs.telegram(session, 700 + len(name), chat=kw.pop("chat", CHAT), user=USER, **kw)
                selected = h.send("你好", platform=700 + len(name))[1]
                self.assertEqual(selected is not None, allowed)
                self.assertEqual(bool(h.engine.get_tool_schemas()), allowed)
        h = self.cli_session("cli-ok")
        hs.STATE["child"] = True
        self.assertIsNone(h.send("你好")[1], "delegated child")
        hs.STATE["child"] = False
        os.environ["HERMES_SESSION_SOURCE"] = "tool"
        self.assertIsNone(self.cli_session("cli-tool").send("你好")[1], "integration source")
        os.environ.pop("HERMES_SESSION_SOURCE")
        hs.cli()
        self.assertIsNone(Harness("cli-row", hs.SessionDB({"cli-row": "telegram"})).send("你好")[1], "row source not cli")
        self.config(cli=False)
        self.assertIsNone(self.cli_session("cli-off").send("你好")[1], "cli disabled")
        hosts = {r[0] for r in self.rows("SELECT host_session_id FROM v2_sessions")}
        self.assertEqual(hosts, {f"telegram:{CHAT}:{USER}:tg-dm"})

    def test_occasion_is_dm_for_cli_and_private_telegram_and_shared_otherwise(self):
        # AG-3 round 3: the agenda block reads the host-declared occasion; anything not known to be private is shared.
        self.assertEqual(vm._occasion(vm._Gate("cli", "")), "dm")
        hs.telegram("tg-occ", 801, chat=CHAT, user=USER)
        self.assertEqual(vm._occasion(vm._Gate(f"telegram:{CHAT}:{USER}", "801")), "dm")
        hs.telegram("tg-occ-g", 802, chat=CHAT, user=USER, chat_type="group")
        self.assertEqual(vm._occasion(vm._Gate(f"telegram:{CHAT}:{USER}", "802")), "shared")
        self.assertEqual(vm._occasion(vm._Gate("other", "")), "shared")

    def test_owner_mismatch_turns_memory_off_with_one_warning(self):
        h = self.cli_session("cli-own")
        self.assertIsNotNone(h.turn("第一句"))
        self.config(telegram={"chat_id": "999", "user_id": "888"})
        h2 = self.cli_session("cli-own-2")
        with self.assertLogs("valisememo", level="WARNING") as logs:
            self.assertIsNone(h2.send("第二句")[1])
            self.assertIsNone(h2.send("第三句")[1])
        self.assertEqual(len(logs.records), 1)
        self.assertIn("valise hermes bind", logs.output[0])

    # ---- tools ----

    def call_tool(self, h, name, args, messages=None):
        receipt = json.loads(h.engine.handle_tool_call(name, args, messages=messages))
        self.assertIn(vm._RECEIPT, receipt, receipt)
        return json.loads(h.engine._valise_turn.receipts[receipt[vm._RECEIPT]])

    def test_each_tool_and_forget_masking(self):
        h = self.cli_session("cli-tools")
        h.send(REMEMBER)
        self.assertEqual(self.call_tool(h, "memory_remember", {"evidence": REMEMBER, "memory": "喝茶不要糖"})["status"], "remembered")
        h.reply("记下了。", tools=[("memory_remember", "{}")])
        h.send("我喝茶加糖吗？以后开会固定在周二。")
        self.assertEqual(self.call_tool(h, "memory_view", {"turn": "current"})["status"], "found")
        self.assertIn(self.call_tool(h, "memory_view", {"turn": "previous"})["status"], {"found", "empty"})
        lookup = self.call_tool(h, "archive_lookup", {"query": "喝茶"})
        self.assertTrue(isinstance(lookup, list) and lookup, lookup)
        h.reply("不加糖。")
        text = "陶艺课固定在周四晚上七点"
        h.send(text)
        calendar = [tool("cal-1", "fixture_calendar_read", json.dumps({"events": [], "complete": True}))]
        self.assertEqual(self.call_tool(h, "schedule", {"action": "set_recurring", "title": "陶艺课", "evidence": text, "day": "周四", "time": "晚上七点"},
                                        messages=calendar)["status"], "updated")
        self.assertTrue((self.store.parent / "schedule.md").is_file())
        h.reply("好的。")
        h.send("喝茶改成加一点糖，以后都这样。")
        corrected = self.call_tool(h, "memory_correct", {"target": "喝茶不要糖", "mode": "long_term", "evidence": "喝茶改成加一点糖", "replacement": "喝茶加一点糖"})
        self.assertIn(corrected["status"], {"corrected", "clarify", "temporary"})
        h.reply("好的。")
        h.send(FORGET)
        self.assertEqual(self.call_tool(h, "memory_forget", {"target": "喝茶不要糖", "evidence": FORGET})["status"], "forgotten")
        self.assertEqual([json.loads(r)["status"] for r in h.engine._valise_turn.receipts.values()], ["forgotten"],
                         "forget clears earlier receipts")
        h.reply("已忘记。")
        _, selected = h.send("下一句")
        history = json.dumps(selected[1:-1], ensure_ascii=False)
        self.assertIn("[forgotten]", history)
        self.assertNotIn("喝茶不要糖。", history)
        # A tool outside the turn, or an unknown tool, is denied.
        self.assertEqual(json.loads(h.engine.handle_tool_call("rm", {})), {"status": "denied"})

    def test_forget_from_telegram_masks_the_cli_side_too(self):
        cli = self.cli_session("cli-f")
        cli.turn(REMEMBER, reply="记下了。")
        tg = self.telegram_session("tg-f")
        hs.telegram("tg-f", 900, chat=CHAT, user=USER)
        tg.send(FORGET, platform=900)
        self.assertEqual(self.call_tool(tg, "memory_forget", {"target": "喝茶不要糖", "evidence": FORGET})["status"], "forgotten")
        tg.reply("已忘记。")
        hs.cli()
        _, selected = cli.send("我喝茶加糖吗？")
        self.assertIn("[forgotten]", json.dumps(selected[1:-1], ensure_ascii=False))
        self.assertNotIn("喝茶不要糖", selected[0]["content"] + selected[-1]["content"])

    # ---- modes and failure ----

    def test_shadow_records_only(self):
        self.config(mode="shadow")
        h = self.cli_session("cli-shadow")
        self.assertIsNone(h.turn(REMEMBER))
        self.assertEqual(h.engine.get_tool_schemas(), [])
        self.assertEqual(json.loads(h.engine.handle_tool_call("memory_view", {})), {"status": "denied"})
        self.assertEqual(self.rows("SELECT role FROM records ORDER BY rowid"), [("user",), ("assistant",)])
        self.assertEqual(self.rows("SELECT count(*) FROM injections")[0][0], 0)
        self.assertEqual(self.rows("SELECT count(*) FROM items")[0][0], 0)
        self.assertEqual(self.rows("SELECT value FROM flags WHERE name = 'host_mode:hermes'"), [("shadow",)])

    def test_daemon_unreachable_gives_no_context_and_one_warning(self):
        broken = Path(self.tmp) / "broken-node"
        broken.write_text("#!/bin/sh\nexit 3\n")
        broken.chmod(0o755)
        self.config(node=str(broken), store=str(Path(self.tmp) / "down" / "memory.db"))
        h = self.cli_session("cli-down")
        with self.assertLogs("valisememo", level="WARNING") as logs:
            self.assertIsNone(h.turn("你好"))
            self.assertIsNone(h.turn("还在吗"))
            self.assertEqual(json.loads(h.engine.handle_tool_call("memory_view", {})), {"status": "denied"})
        self.assertEqual(len(logs.records), 1, logs.output)
        self.assertIn("not reachable", logs.output[0])

    def test_daemon_env_carries_only_the_named_compile_key(self):
        store = Path(self.tmp) / "env" / "memory.db"
        store.parent.mkdir(parents=True)
        (store.parent / "valise.json").write_text(json.dumps({"compile": {"api_key_env": "VM_TEST_KEY"}}))
        hs.STATE["secrets"]["VM_TEST_KEY"] = "fixture-key"
        os.environ["UNRELATED_SECRET"] = "x"
        try:
            env = vm._daemon_env(str(store), shutil.which("node"))
        finally:
            os.environ.pop("UNRELATED_SECRET")
        self.assertEqual(env["VM_TEST_KEY"], "fixture-key")
        self.assertNotIn("UNRELATED_SECRET", env)

    def test_external_draft_turn_physically_strips_private_care_from_system_prompt(self):
        h = self.cli_session("cli-care-strip")
        msg = "请长期记住，仅在我问起我自己的事时用，不要给我推荐任何含花生的菜品。"
        h.send(msg)
        self.assertEqual(
            self.call_tool(h, "memory_remember", {
                "evidence": msg,
                "memory": "不要给我推荐任何含花生的菜品",
                "kind": "directive",
            })["status"],
            "remembered",
        )
        h.reply("记下了。")

        # New session freezes the private care area into its profile.
        h2 = self.cli_session("cli-care-strip-2")
        selected_personal = h2.turn("周五晚上在静安找家本帮菜请朋友吃饭，帮我推荐菜品和避坑")
        self.assertIn("Private care (confirmed, always shown):", selected_personal[0]["content"])
        self.assertIn("不要给我推荐任何含花生的菜品", selected_personal[0]["content"])

        selected_external = h2.turn("帮我同事写一封发给客户确认晚宴菜单的邮件")
        self.assertNotIn("Private care (confirmed, always shown):", selected_external[0]["content"])
        self.assertNotIn("不要给我推荐任何含花生的菜品", selected_external[0]["content"])

    def test_gate_rejects_internal_self_improve_and_curator_contexts(self):
        import threading

        # Even with a valid bound Telegram DM, internal background_review / curator / cron / subagent forks stay isolated.
        for ctx in ("cron", "subagent", "curator", "background_review", "refine_review"):
            with self.subTest(ctx=ctx):
                sid = f"tg-int-{ctx}"
                h = self.telegram_session(sid)
                hs.telegram(sid, 810, chat=CHAT, user=USER)
                os.environ["HERMES_AGENT_CONTEXT"] = ctx
                try:
                    self.assertIsNone(h.send("background skill reflection", platform=810)[1])
                    self.assertEqual(h.engine.get_tool_schemas(), [])
                finally:
                    os.environ.pop("HERMES_AGENT_CONTEXT", None)

        # Detached review fork flags / origin also block gating.
        h_fork = self.telegram_session("tg-fork")
        hs.telegram("tg-fork", 811, chat=CHAT, user=USER)
        h_fork.engine._turn_origin = "background_review"
        self.assertIsNone(h_fork.send("review fork", platform=811)[1])
        h_fork.engine._turn_origin = None
        h_fork.engine._persist_disabled = True
        self.assertIsNone(h_fork.send("persist disabled fork", platform=812)[1])

        # Named bg-review daemon thread must also be skipped cleanly.
        seen = []
        h_thr = self.telegram_session("tg-thr")
        hs.telegram("tg-thr", 813, chat=CHAT, user=USER)

        def run_in_review_thread():
            seen.append(h_thr.send("thread check", platform=813)[1])
            seen.append(h_thr.engine.get_tool_schemas())

        thr = threading.Thread(target=run_in_review_thread, name="bg-review")
        thr.start()
        thr.join(timeout=5)
        self.assertEqual(seen, [None, []])
        self.assertFalse(self.store.exists(), "blocked internal contexts should never spawn or write a store")
        self.assertIn("skill_manage", vm._MEMORY_ACTIONS)


if __name__ == "__main__":
    logging.basicConfig()
    unittest.main()

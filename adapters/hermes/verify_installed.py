"""Exercise the installed Hermes AIAgent and both SQLite ledgers against a loopback stub.

Run with the installed Hermes venv Python and supply the installed source directory.
The fixture writes only to a temporary home and never starts a gateway.
"""

from contextlib import contextmanager
import argparse
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import shutil
import socket
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
from unittest.mock import patch

from trial import profile_status

HERE = Path(__file__).resolve().parent
OWNER = "424242"
SID = "20261027_120000_valise_wire"
AUX_MARK = "fixture-compiler"
GUIDE = "<memory-guide>"
PROFILE = "<memory-profile>"
BLOCK = '<memory now='
OLD_SETTING = "开会固定在周二"
NEW_SETTING = "开会固定在周四"
ORIGINAL = f"我想查月桂民宿的金色门牌。以后{OLD_SETTING}。"
CORRECTION = f"{OLD_SETTING}改到周四，以后{NEW_SETTING}。"
FORGET = f"请忘掉{NEW_SETTING}这件事。"
CONTEXT = "valise-wire-fixture"
REMEMBER = "请长期记住，我喝茶不要糖。"
SCHEDULE_START = "陶艺课固定在周四晚上七点"
SCHEDULE_CHANGE = "下周陶艺课改到周五"
SCHEDULE_CALENDAR = "下周陶艺课改到周五，也请同步修改日历"
SCHEDULE_QUERY = "查一下这两周的陶艺课时间。"
ONE_OFF = "明天下午三点去复诊"
PRIVATE = "请长期记住，我在松针理疗室做康复，别告诉别人。"
PRIVATE_OTHER = "我的朋友最近在哪做理疗？"
PAUSE_TS = int(datetime(2026, 11, 21, 12, tzinfo=timezone.utc).timestamp())
BACKLOG = "请批量检查日程，仓库盘点以后固定在周一。"
RECOVER = "以后滤芯固定在九月更换。"
BACKLOG_FACT = "仓库盘点以后固定在周一"
RECOVER_FACT = "滤芯固定在九月更换"


class Stub(ThreadingHTTPServer):
    def __init__(self):
        super().__init__(("127.0.0.1", 0), Handler)
        self.requests = []
        self.fail_once = set()
        self.compile_failures = {BACKLOG_FACT: 1}
        self.url = f"http://127.0.0.1:{self.server_port}/v1"


def flatten(content):
    if isinstance(content, str):
        return content
    return "\n".join(part.get("text", "") for part in (content or []) if isinstance(part, dict))


def latest_user(messages):
    return next(flatten(message.get("content")) for message in reversed(messages) if message["role"] == "user")


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        data = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        self.server.requests.append(data)
        messages = data.get("messages", [])
        text = latest_user(messages).split(BLOCK, 1)[0].rstrip()
        tool_calls = None
        if data["model"] == AUX_MARK:
            if data.get("reasoning_effort") != "high":
                raise AssertionError("background route omitted high reasoning")
            batch = json.loads(text)
            changes = []
            for gist in (OLD_SETTING, BACKLOG_FACT, RECOVER_FACT):
                source = next((entry for entry in batch["records"] if entry["source"] == "user" and gist in entry["text"]), None)
                if source is None or (gist == OLD_SETTING and source["text"] != ORIGINAL):
                    continue
                if self.server.compile_failures.get(gist, 0):
                    self.server.compile_failures[gist] -= 1
                    self._error(429, "synthetic isolated compiler rate limit")
                    return
                changes.append({
                    "op": "add", "id": f"fact-{len(changes)}", "kind": "plan", "gist": gist,
                    "status": "confirmed", "importance": 3,
                    "evidence": [{"record_id": source["record_id"], "quote": gist}],
                })
            reply = json.dumps({"changes": changes, **({"profile": [change["id"] for change in changes]} if changes else {})})
        elif "重试" in text and text not in self.server.fail_once:
            self.server.fail_once.add(text)
            self.send_response(500)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(b'{"error":{"message":"synthetic retry","type":"server_error"}}')
            return
        elif messages[-1]["role"] != "tool" and "请找出原话" in text:
            tool_calls = self._tool("archive_lookup", {"query": "金色门牌", "time_range": {"from": 1, "to": 4_102_444_800}})
            reply = None
        elif messages[-1]["role"] != "tool" and text.startswith(CORRECTION):
            tool_calls = self._tool("memory_correct", {
                "target": OLD_SETTING, "mode": "long_term", "evidence": CORRECTION, "replacement": NEW_SETTING,
            })
            reply = None
        elif messages[-1]["role"] != "tool" and text.startswith(FORGET):
            tool_calls = self._tool("memory_forget", {"target": NEW_SETTING, "evidence": FORGET})
            reply = None
        elif text.startswith(FORGET) and messages[-1]["role"] == "tool" and json.loads(messages[-1]["content"]).get("status") == "forgotten":
            tool_calls = self._tool("memory_view", {"turn": "previous"})
            reply = None
        elif messages[-1]["role"] != "tool" and text.startswith("再提示一下开会时间"):
            tool_calls = self._tool("memory_view", {"turn": "current"})
            reply = None
        elif messages[-1]["role"] != "tool" and text.startswith("看一下上一轮的记忆"):
            tool_calls = self._tool("memory_view", {"turn": "previous"})
            reply = None
        elif text == REMEMBER and messages[-1]["role"] != "tool":
            tool_calls = self._tool("memory_remember", {"evidence": "请记住我的饮茶习惯", "memory": "喝不加糖的茶"})
            reply = None
        elif text == REMEMBER:
            reply = "记下了。" if json.loads(messages[-1]["content"]).get("status") == "remembered" else "需要再确认。"
        elif text == PRIVATE:
            reply = "记下了。" if "Explicit remember was saved." in latest_user(messages) else "这条还没有保存。"
        elif text == PRIVATE_OTHER and messages[-1]["role"] != "tool":
            tool_calls = self._tool("archive_lookup", {"query": "理疗"})
            reply = None
        elif text == "我喝茶加糖吗？":
            reply = "不加糖。" if "喝茶不要糖" in messages[0]["content"] or "喝茶不要糖" in latest_user(messages) else "我不确定。"
        elif messages[-1]["role"] != "tool" and text == SCHEDULE_START:
            tool_calls = self._tool("schedule", {"action": "set_recurring", "title": "陶艺课", "evidence": text, "day": "周四", "time": "晚上七点"})
            reply = None
        elif messages[-1]["role"] != "tool" and text == SCHEDULE_CHANGE:
            tool_calls = self._tool("schedule", {"action": "set_override", "title": "陶艺课", "evidence": text, "date": "下周", "moveTo": "周五"})
            reply = None
        elif messages[-1]["role"] != "tool" and text == SCHEDULE_QUERY:
            tool_calls = self._tool("schedule", {"action": "list", "title": "陶艺课", "date": "2026-11-25", "through": "2026-12-04"})
            reply = None
        elif messages[-1]["role"] != "tool" and text == ONE_OFF:
            tool_calls = self._tool("schedule", {"action": "add_event", "title": "复诊", "evidence": text, "date": "明天", "time": "下午三点"})
            reply = None
        elif text == SCHEDULE_CALENDAR and messages[-1]["role"] != "tool":
            names = {tool["function"]["name"] for tool in data.get("tools", [])}
            tool_calls = (self._tool("fixture_calendar_read", {}) if "fixture_calendar_read" in names else
                          self._tool("tool_call", {"calls": [{"name": "fixture_calendar_read", "arguments": {}}]}))
            reply = None
        elif text == SCHEDULE_CALENDAR and messages[-1]["role"] == "tool" and "events" in json.loads(messages[-1]["content"]):
            tool_calls = self._tool("schedule", {"action": "set_override", "title": "陶艺课", "evidence": text,
                                                  "date": "下周", "moveTo": "周五", "calendarEvidence": "同步修改日历"})
            reply = None
        elif messages[-1]["role"] != "tool" and text == BACKLOG:
            tool_calls = [
                {**self._tool("schedule", {"action": "list", "date": f"2026-12-{day:02d}", "title": f"核对 {index}"})[0],
                 "id": f"call_schedule_backlog_{index}"}
                for index in range(36) for day in (1 + index % 28,)
            ]
            reply = None
        elif "下一步" in text:
            reply = "下一步，我会核对预约编号。"
        else:
            reply = "合成回复"
        envelope = {
            "id": "chatcmpl-valise", "object": "chat.completion", "created": 1, "model": data["model"],
            "choices": [{"index": 0, "message": {"role": "assistant", "content": reply, "tool_calls": tool_calls},
                         "finish_reason": "tool_calls" if tool_calls else "stop"}],
            "usage": {"prompt_tokens": 321, "completion_tokens": 20, "total_tokens": 341},
        }
        if data.get("stream"):
            choice = envelope["choices"][0]
            if tool_calls:
                for index, call in enumerate(tool_calls):
                    call["index"] = index
            delta = {key: value for key, value in choice["message"].items() if value is not None}
            common = {**envelope, "object": "chat.completion.chunk"}
            payload = "".join("data: " + json.dumps(chunk) + "\n\n" for chunk in (
                {**common, "choices": [{"index": 0, "delta": delta, "finish_reason": None}]},
                {**common, "choices": [{"index": 0, "delta": {}, "finish_reason": choice["finish_reason"]}]},
            )) + "data: [DONE]\n\n"
            mime = "text/event-stream"
        else:
            payload = json.dumps(envelope)
            mime = "application/json"
        payload = payload.encode()
        self.send_response(200)
        self.send_header("Content-Type", mime)
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    @staticmethod
    def _tool(name, arguments):
        return [{"id": f"call_{name}", "type": "function",
                 "function": {"name": name, "arguments": json.dumps(arguments)}}]

    def _error(self, status, message):
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(json.dumps({"error": {"message": message}}).encode())


@contextmanager
def admitted(message_id, *, session_id=SID, actor=OWNER, chat_type="dm"):
    from gateway.session_context import clear_session_vars, set_session_vars
    tokens = set_session_vars(
        platform="telegram", chat_id=OWNER, chat_type=chat_type, user_id=OWNER, actor_id=actor,
        session_key=f"agent:main:telegram:dm:{OWNER}", session_id=session_id,
        message_id=message_id, cron_session="",
    )
    try:
        yield
    finally:
        clear_session_vars(tokens)


def agent_and_db(home, stub, session_id=SID, extra_tools=()):
    from hermes_state import SessionDB
    from run_agent import AIAgent
    db = SessionDB(db_path=home / "state.db")
    agent = AIAgent(
        model="fixture-chat", provider="custom", api_mode="chat_completions",
        api_key="fixture-main", base_url=stub.url, session_db=db, session_id=session_id,
        platform="telegram", chat_id=OWNER, user_id=OWNER, chat_type="dm",
        gateway_session_key=f"agent:main:telegram:dm:{OWNER}",
        enabled_toolsets=["context_engine", "todo", "clarify", "session_search", "memory", *extra_tools],
        disabled_toolsets=["session_search", "memory"],
        quiet_mode=True, skip_context_files=True, skip_background_review=True,
    )
    return agent, db


def run_turn(agent, db, message_id, text, *, timestamp=None, **authority):
    with admitted(message_id, session_id=agent.session_id, **authority):
        return agent.run_conversation(
            text, system_message=CONTEXT,
            conversation_history=db.get_messages_as_conversation(
                agent.session_id, include_row_ids=True, repair_alternation=True,
            ),
            persist_user_platform_id=message_id,
            persist_user_timestamp=timestamp,
        )


def wire_requests(stub):
    return [data for data in stub.requests if data["model"] == "fixture-chat"]


def wait_for(predicate, seconds=5):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        if predicate():
            return True
        time.sleep(0.05)
    return False


def verify(home, stub, mode, hybrid):
    if hybrid or mode == "shadow":
        assert profile_status(home)["state"] == ("collecting" if mode == "shadow" else "waiting")
    with admitted("1"):
        agent, db = agent_and_db(home, stub)
    assert agent.context_compressor.name == "valisememo", type(agent.context_compressor)
    assert not agent._memory_enabled and not agent._user_profile_enabled
    assert "session_search" not in agent.valid_tool_names and "memory" not in agent.valid_tool_names
    assert {"todo_list", "tool_search", "clarify"} & agent.valid_tool_names, agent.valid_tool_names
    assert ("archive_lookup" in agent.valid_tool_names) == (mode == "active")
    assert agent.context_compressor.threshold_tokens_cap == 40_000
    assert agent.context_compressor.protect_first_n == 0
    legacy = "旧的灯塔对话来自试用之前。"
    db.create_session(SID, "telegram", model="fixture-chat")
    db.set_session_title(SID, "Synthetic installed-host wire fixture")
    db.append_message(SID, "user", legacy, platform_message_id="old-before-trial")
    db.append_message(SID, "assistant", "这是旧回复。")

    reply = run_turn(agent, db, "1", ORIGINAL)
    assert reply["final_response"] == "合成回复", reply
    assert wire_requests(stub), stub.requests
    assert legacy in str(wire_requests(stub)[-1]["messages"])
    assert "NATIVE FILE MUST NOT APPEAR" not in str(wire_requests(stub))
    assert "NATIVE PROFILE MUST NOT APPEAR" not in str(wire_requests(stub))
    with sqlite3.connect(home / "valisememo.sqlite") as conn:
        assert conn.execute("SELECT role, content FROM records ORDER BY rowid").fetchall() == [
            ("user", ORIGINAL), ("assistant", "合成回复"),
        ]
    assert not any(request["model"] == AUX_MARK for request in stub.requests)
    if mode == "shadow":
        with sqlite3.connect(home / "valisememo.sqlite") as conn:
            assert conn.execute("SELECT role, content FROM records ORDER BY rowid").fetchall() == [
                ("user", ORIGINAL), ("assistant", "合成回复"),
            ]
            assert conn.execute("SELECT count(*) FROM injections").fetchone()[0] == 0
        assert BLOCK not in json.dumps(wire_requests(stub), ensure_ascii=False)
        assert not any(request["model"] == AUX_MARK for request in stub.requests)
        return

    system = wire_requests(stub)[-1]["messages"][0]["content"]
    assert system.count(PROFILE) == system.count(GUIDE) == 1, system
    # The resume and the genuine provider retry each receive only the current block.
    engine = agent.context_compressor
    with admitted("1"):
        engine._worker().close()
    with admitted("2"):
        db.close()
        agent, db = agent_and_db(home, stub)

    before = len(wire_requests(stub))
    reply = run_turn(agent, db, "2", "请重试，并保持中文回答")
    assert reply["final_response"] == "合成回复", reply
    batch = wire_requests(stub)[before:]
    assert len(batch) >= 2, batch
    for record in batch:
        messages = record["messages"]
        assert messages[0]["content"] == system
        assert sum(flatten(message["content"]).count(BLOCK) for message in messages) == 1
        assert BLOCK in latest_user(messages)
        assert all("message_uid" not in message for message in messages)
    assert batch[0]["messages"] == batch[1]["messages"]
    with sqlite3.connect(home / "valisememo.sqlite") as conn:
        assert wait_for(lambda: conn.execute("SELECT 1 FROM items WHERE gist = ?", (OLD_SETTING,)).fetchone())
    first_batch = next(req for req in stub.requests if req["model"] == AUX_MARK)
    batched_sources = json.loads(latest_user(first_batch["messages"]))["records"]
    assert ORIGINAL in {record["text"] for record in batched_sources}
    assert any("重试" in record["text"] for record in batched_sources)

    before = len(wire_requests(stub))
    reply = run_turn(agent, db, "3", "请找出原话")
    assert reply["final_response"] == "合成回复", reply
    first, followup = wire_requests(stub)[before:][-2:]
    assert latest_user(first["messages"]) == latest_user(followup["messages"])
    assert followup["messages"][-2]["role"] == "assistant"
    assert followup["messages"][-1]["role"] == "tool"
    assert ORIGINAL in flatten(followup["messages"][-1]["content"]), followup["messages"][-1]
    assert "valisememo_receipt" not in flatten(followup["messages"][-1]["content"])

    before = len(wire_requests(stub))
    run_turn(agent, db, "4", "这条没有被授权", actor="555555")
    denied = wire_requests(stub)[before:][0]["messages"]
    assert all(BLOCK not in flatten(message["content"]) and GUIDE not in flatten(message["content"]) for message in denied)

    # The actual host compressor is unchanged. Stub only its summary completion,
    # then verify Hermes' in-place commit from the real compressor output.
    from agent.conversation_compression import compress_context
    from agent.context_compressor import ContextCompressor
    before = len(wire_requests(stub))
    run_turn(agent, db, "5", "还记得开会固定在周二吗？下一步核对预约编号。以后请先说结论。")
    recall = wire_requests(stub)[before]
    assert recall["messages"][0]["content"] == system
    assert OLD_SETTING in latest_user(recall["messages"]).split("<recalled>", 1)[1]
    if hybrid:
        assert not agent.context_compressor._valise_lexical_logged
    entries = db.get_messages_as_conversation(SID, include_row_ids=True)
    assert len(entries) >= 10
    assert isinstance(agent.context_compressor, ContextCompressor)
    with admitted("6"), patch.object(ContextCompressor, "_generate_summary", return_value="Synthetic older context summary"):
        agent._last_flushed_db_idx = len(entries)
        compacted, _ = compress_context(agent, entries, approx_tokens=51_000, system_message=CONTEXT)
    assert compacted != entries and any(message.get("_compressed_summary") for message in compacted), compacted
    assert any(message.get("_compressed_summary") for message in db.get_messages_as_conversation(SID, repair_alternation=True))

    image = [
        {"type": "text", "text": "这是新的图像请求。"},
        {"type": "image_url", "image_url": {
            "url": "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAEElEQVR4nGNgYGD4DwABBAEAX+XDSwAAAABJRU5ErkJggg==",
        }},
    ]
    before = len(wire_requests(stub))
    reply = run_turn(agent, db, "6", image)
    assert reply["final_response"] == "合成回复", reply
    multimodal = wire_requests(stub)[before:][-1]["messages"]
    new_system = multimodal[0]["content"]
    assert OLD_SETTING in new_system and new_system.count(PROFILE) == 1
    assert latest_user(multimodal).count(BLOCK) == 1
    assert any(isinstance(message.get("content"), list) for message in multimodal)
    assert "<handoff>" in latest_user(multimodal)
    assert "Previously stated next action" in latest_user(multimodal)
    assert "Active instruction" in latest_user(multimodal)
    if hybrid:
        assert profile_status(home)["state"] == "verified"

    with sqlite3.connect(home / "valisememo.sqlite") as conn:
        rows = conn.execute("SELECT role, content FROM records ORDER BY rowid").fetchall()
        assert rows.count(("user", ORIGINAL)) == 1
        assert sum(role == "user" and "重试" in text for role, text in rows) == 1
        assert not any("没有被授权" in text or "Synthetic older context summary" in text or legacy in text for role, text in rows)
        assert any(role == "user" and "新的图像请求" in text for role, text in rows)
        assert "base64" not in json.dumps(rows)
        assert conn.execute("SELECT count(DISTINCT platform_id) FROM hermes_messages").fetchone()[0] == 5
        assert conn.execute("SELECT count(*) FROM injections").fetchone()[0] == 5
        assert conn.execute("SELECT end_reason FROM sessions WHERE end_reason IS NOT NULL").fetchall() == [("max_turns",)]
        lookup_idx = rows.index(("user", "请找出原话"))
        assert [role for role, _ in rows[lookup_idx:lookup_idx + 4]] == ["user", "assistant", "tool", "assistant"]
    before = len(wire_requests(stub))
    run_turn(agent, db, "7", CORRECTION)
    corrected = wire_requests(stub)[before:][-1]["messages"]
    assert json.loads(corrected[-1]["content"])["status"] == "corrected", corrected[-1]
    corrected_system = corrected[0]["content"]
    assert NEW_SETTING in corrected_system and OLD_SETTING not in corrected_system

    before = len(wire_requests(stub))
    run_turn(agent, db, "8", "再提示一下开会时间。")
    next_request = wire_requests(stub)[before]["messages"]
    assert next_request[0]["content"] == corrected_system
    viewed = wire_requests(stub)[before:][-1]["messages"]
    assert json.loads(viewed[-1]["content"])["status"] == "found", viewed[-1]

    before = len(wire_requests(stub))
    run_turn(agent, db, "9", FORGET)
    forgotten, after_forget_view = [request["messages"] for request in wire_requests(stub)[before:][-2:]]
    assert json.loads(forgotten[-1]["content"])["status"] == "forgotten", forgotten[-1]
    prior = json.loads(after_forget_view[-1]["content"])
    assert prior["status"] in {"empty", "found"} and NEW_SETTING not in str(prior) and OLD_SETTING not in str(prior)
    history = after_forget_view[1:-1]
    assert any("[forgotten]" in flatten(message.get("content")) for message in history)
    assert all(NEW_SETTING not in flatten(message.get("content")) or message.get("role") == "user" and FORGET in flatten(message.get("content"))
               for message in history)
    with sqlite3.connect(home / "valisememo.sqlite") as conn:
        assert conn.execute(
            "SELECT count(*) FROM experience_forgotten_items JOIN items USING (item_id) WHERE gist = ?", (NEW_SETTING,),
        ).fetchone()[0] == 1
        assert conn.execute("SELECT count(*) FROM hermes_frozen WHERE profile LIKE ?", (f"%{NEW_SETTING}%",)).fetchone()[0] == 0
        assert conn.execute("SELECT count(*) FROM records WHERE content = ?", (ORIGINAL,)).fetchone()[0] == 1

    before = len(wire_requests(stub))
    run_turn(agent, db, "10", "请找出原话并核对金色门牌")
    archived = wire_requests(stub)[before:][-1]["messages"][-1]["content"]
    assert "金色门牌" in archived and OLD_SETTING not in archived and NEW_SETTING not in archived

    with sqlite3.connect(home / "state.db") as conn:
        rows = conn.execute("SELECT content, api_content FROM messages").fetchall()
        assert not any(BLOCK in str(row) or PROFILE in str(row) for row in rows)
        assert any("valisememo_receipt" in str(row) for row in rows)
        assert not any(ORIGINAL in str(row) for row in conn.execute("SELECT content FROM messages WHERE role = 'tool'"))
        assert not any(PROFILE in str(row) for row in conn.execute("SELECT prompt FROM system_prompts"))
    db.close()
    verify_reliability(home, stub, hybrid)


def fresh_session(home, stub, suffix, extra_tools=()):
    session = f"20261121_120000_{suffix}"
    with admitted(f"setup-{suffix}", session_id=session):
        agent, db = agent_and_db(home, stub, session, extra_tools)
    db.create_session(session, "telegram", model="fixture-chat")
    db.set_session_title(session, f"Synthetic reliability fixture {suffix}")
    return agent, db


def tool_reply(stub, before):
    messages = wire_requests(stub)[before:][-1]["messages"]
    assert messages[-1]["role"] == "tool", messages[-1]
    return json.loads(messages[-1]["content"])


def verify_reliability(home, stub, hybrid):
    database = home / "valisememo.sqlite"
    agent, db = fresh_session(home, stub, "remember")
    before = len(wire_requests(stub))
    assert run_turn(agent, db, "remember", REMEMBER)["final_response"] == "记下了。"
    receipt = wire_requests(stub)[before:]
    assert len(receipt) == 2 and "Explicit remember was saved." in latest_user(receipt[0]["messages"])
    assert tool_reply(stub, before) == {"status": "remembered", "scope": "exact_current_user_words"}
    with sqlite3.connect(database) as conn:
        assert conn.execute("SELECT count(*) FROM items WHERE gist LIKE ? AND status = 'confirmed'", ("%喝茶不要糖%",)).fetchone()[0] == 1
    assert run_turn(agent, db, "private", PRIVATE)["final_response"] == "记下了。"
    db.close()

    agent, db = fresh_session(home, stub, "fresh")
    before = len(wire_requests(stub))
    assert run_turn(agent, db, "fresh-first", "我喝茶加糖吗？")["final_response"] == "不加糖。"
    fresh_wire = wire_requests(stub)[before]["messages"]
    assert "喝茶不要糖" in fresh_wire[0]["content"] or "喝茶不要糖" in latest_user(fresh_wire)
    assert REMEMBER not in str(fresh_wire) and PRIVATE not in str(fresh_wire)
    before = len(wire_requests(stub))
    run_turn(agent, db, "private-other", PRIVATE_OTHER)
    archive = tool_reply(stub, before)
    assert isinstance(archive, list) and "松针理疗室" not in str(archive), archive
    assert all("松针理疗室" not in str(request["messages"]) for request in wire_requests(stub)[before:])
    db.close()

    agent, db = fresh_session(home, stub, "schedule")
    for message_id, text in (("schedule-start", SCHEDULE_START), ("schedule-change", SCHEDULE_CHANGE)):
        before = len(wire_requests(stub))
        run_turn(agent, db, message_id, text, timestamp=PAUSE_TS)
        reply = tool_reply(stub, before)
        assert reply["status"] == "updated" and reply.get("calendarStatus") in (None, "unavailable"), reply
    before = len(wire_requests(stub))
    run_turn(agent, db, "schedule-query", SCHEDULE_QUERY, timestamp=PAUSE_TS)
    reply = tool_reply(stub, before)
    assert [(entry["date"], entry["time"]) for entry in reply["entries"]] == [
        ("2026-11-27", "19:00"), ("2026-12-03", "19:00"),
    ], reply
    before = len(wire_requests(stub))
    run_turn(agent, db, "schedule-one-off", ONE_OFF, timestamp=PAUSE_TS)
    reply = tool_reply(stub, before)
    assert reply["status"] == "updated" and [(entry["date"], entry["time"]) for entry in reply["entries"]] == [
        ("2026-11-22", "15:00"),
    ], reply
    assert (home / "schedule.md").is_file()
    with sqlite3.connect(database) as conn:
        for value in (SCHEDULE_START, SCHEDULE_CHANGE, ONE_OFF):
            row = conn.execute("SELECT json_extract(meta, '$.experience_control'), json_extract(meta, '$.experience_control_spans') FROM records WHERE content = ?", (value,)).fetchone()
            assert row and row[0] == "scheduled" and json.loads(row[1]), row
    db.close()

    from tools.registry import registry
    registry.register(
        "fixture_calendar_read", "fixture_calendar",
        {"name": "fixture_calendar_read", "description": "Read the synthetic calendar.",
         "parameters": {"type": "object", "properties": {}}},
        lambda _args, **_kwargs: json.dumps({"complete": True, "events": [{
            "id": "actual-local-calendar-id", "title": "陶艺课", "date": "2026-11-26",
            "time": "19:00", "updatedAt": PAUSE_TS - 1,
        }]}),
    )
    agent, db = fresh_session(home, stub, "calendar", ("fixture_calendar",))
    before = len(wire_requests(stub))
    run_turn(agent, db, "schedule-calendar", SCHEDULE_CALENDAR, timestamp=PAUSE_TS)
    reply = tool_reply(stub, before)
    assert reply["calendarStatus"] == "edit_ready" and reply["calendarEdit"]["eventId"] == "actual-local-calendar-id", reply
    assert reply["calendarEdit"]["date"] == "2026-11-27" and reply["calendarNotices"], reply
    db.close()

    agent, db = fresh_session(home, stub, "queue")
    run_turn(agent, db, "queue-tool-heavy", BACKLOG)
    with sqlite3.connect(database) as conn:
        assert conn.execute("SELECT count(*) FROM records WHERE source = 'tool:schedule'").fetchone()[0] >= 36
    run_turn(agent, db, "queue-second", "还有一项，仓库需要保持通风。")
    foreground_count = len(wire_requests(stub))
    with sqlite3.connect(database) as conn:
        assert wait_for(lambda: conn.execute("SELECT 1 FROM items WHERE gist = ?", (BACKLOG_FACT,)).fetchone(), 10)
    attempts = [req for req in stub.requests if req["model"] == AUX_MARK and BACKLOG_FACT in latest_user(req["messages"])]
    assert len(attempts) >= 2 and len(wire_requests(stub)) == foreground_count
    for attempt in attempts[:2]:
        sources = json.loads(latest_user(attempt["messages"]))["records"]
        assert any("保持通风" in record["text"] for record in sources)
        assert all(record["source"] in {"user", "assistant"} for record in sources)
        assert not any("陶艺课固定在周四晚上七点" in record["text"] or "下周陶艺课改到周五" in record["text"] for record in sources)

    stub.compile_failures[RECOVER_FACT] = 99
    run_turn(agent, db, "queue-failure", RECOVER)
    run_turn(agent, db, "queue-fourth", "以上都已经确认。")
    foreground_count = len(wire_requests(stub))
    assert wait_for(lambda: profile_status(home, check_endpoint=False).get("last_compile", {}).get("state") == "failed", 10)
    failure = profile_status(home, check_endpoint=False)
    assert failure["state"] == "dependency-failed" and failure["last_compile"]["attempts"] == 3
    assert failure["raw_user_turns_after_watermark"] >= 1

    # Restart both the adapter's in-process scheduler and the Node worker. A native agent
    # construction alone must recover the pending queue, with no intervening user request.
    with admitted("restart", session_id=agent.session_id):
        worker = agent.context_compressor._worker()
    worker.shutdown()
    module = sys.modules[agent.context_compressor.__class__.__module__]
    module._WORKERS.pop(Path(worker.config["database"]))
    db.close()
    stub.compile_failures[RECOVER_FACT] = 0
    agent, db = agent_and_db(home, stub, "20261121_120000_cold")
    with sqlite3.connect(database) as conn:
        assert wait_for(lambda: conn.execute("SELECT 1 FROM items WHERE gist = ?", (RECOVER_FACT,)).fetchone(), 10)
    assert len(wire_requests(stub)) == foreground_count
    if hybrid:
        assert wait_for(lambda: profile_status(home, check_endpoint=False)["state"] == "verified", 5)
    db.close()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("host", type=Path)
    parser.add_argument("mode", choices=("active", "shadow"), nargs="?")
    parser.add_argument("--embeddings")
    parser.add_argument("--sqlite-vec")
    args = parser.parse_args()
    host = args.host.resolve(strict=True)
    if bool(args.embeddings) != bool(args.sqlite_vec):
        parser.error("--embeddings and --sqlite-vec go together")
    if args.mode is None:
        optional = ["--embeddings", args.embeddings, "--sqlite-vec", args.sqlite_vec] if args.embeddings else []
        for mode in ("shadow", "active"):
            subprocess.run([sys.executable, "-B", str(Path(__file__).resolve()), str(host), mode, *optional], check=True)
        return
    mode = args.mode
    sys.path.insert(0, str(host))
    with tempfile.TemporaryDirectory(prefix="valisememo-hermes-") as tmp:
        home = Path(tmp)
        os.environ["HERMES_HOME"] = str(home)
        os.environ["VALISE_FIXTURE_KEY"] = "fixture-compiler-key"
        os.environ["HERMES_DISABLE_LAZY_INSTALLS"] = "1"
        os.environ["HERMES_ENABLE_PROJECT_PLUGINS"] = "0"
        os.environ["HERMES_DISABLE_ANALYTICS"] = "1"
        os.chdir(home)
        (home / "plugins").mkdir()
        (home / "plugins" / "valisememo").symlink_to(HERE, target_is_directory=True)
        (home / "memories").mkdir()
        (home / "memories" / "MEMORY.md").write_text("NATIVE FILE MUST NOT APPEAR")
        (home / "memories" / "USER.md").write_text("NATIVE PROFILE MUST NOT APPEAR")
        stub = Stub()
        thread = threading.Thread(target=stub.serve_forever, daemon=True)
        thread.start()
        configuration = {
            "model": {"default": "fixture-chat", "provider": "custom", "base_url": stub.url,
                      "context_length": 131_072, "supports_vision": True},
            "context": {"engine": "valisememo"},
            "timezone": "Europe/Madrid",
            "memory": {"provider": "none", "memory_enabled": False, "user_profile_enabled": False},
            "agent": {"disabled_toolsets": ["memory", "session_search"], "streaming": False},
            "compression": {"protect_first_n": 0, "protect_last_n": 3, "tail_mode": "legacy",
                            "threshold_tokens": 40_000, "in_place": True},
            "valisememo": {
                "mode": mode, "node": shutil.which("node"), "foreground_model_location": "local",
                "telegram": {"chat_id": OWNER, "user_id": OWNER},
                "rollover": {"rollover_max_turns": 4},
                "calendar_read_tool": "fixture_calendar_read",
                "embeddings_url": args.embeddings, "sqlite_vec_path": args.sqlite_vec,
                "compile": {"model": AUX_MARK, "base_url": stub.url, "api_key_env": "VALISE_FIXTURE_KEY",
                            "delay_seconds": 1, "retry_delay_seconds": 0.05},
            },
        }
        (home / "config.yaml").write_text(json.dumps(configuration))
        resolve = socket.getaddrinfo

        def loopback_only(hostname, *args, **kwargs):
            if hostname not in {"127.0.0.1", "localhost", "::1"}:
                raise OSError("Hermes fixture permits loopback requests only")
            return resolve(hostname, *args, **kwargs)

        try:
            with patch("socket.getaddrinfo", side_effect=loopback_only):
                verify(home, stub, mode, bool(args.embeddings))
        finally:
            stub.shutdown()
            stub.server_close()
            thread.join()
    print(f"Installed Hermes {mode} wire and SQLite verification passed")


if __name__ == "__main__":
    main()

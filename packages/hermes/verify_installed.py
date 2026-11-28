"""HERMES-V2 end-to-end check: the installed Hermes AIAgent, this plugin and a real valised, against a loopback stub.

Run with the installed Hermes venv Python and the installed source directory, e.g.
    ~/.hermes/hermes-agent/venv/bin/python -B verify_installed.py ~/.hermes/hermes-agent
Everything is written under a temporary HERMES_HOME; the Hermes source is only imported (no bytecode is written).
No gateway is started and no request leaves loopback: the foreground model, the compile and the use pass are a stub.

Active: a Telegram fact is recalled from the CLI, forget works from either side, the care area appears, the use pass
runs on the stub route, unadmitted turns (group, another sender) leave no trace, `valise status` reports the host.
Shadow: turns are recorded, nothing is injected, no memory tool is offered, nothing reaches the compile route even
with one configured; switching to active compiles the shadow backlog.
"""

from contextlib import contextmanager
import argparse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
import re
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

sys.dont_write_bytecode = True
HERE = Path(__file__).resolve().parent
OWNER = "424242"
SID = "20261124_120000_valise_tg"
CLI_SID = "20261124_120100_valise_cli"
AUX_MARK = "fixture-compiler"
GUIDE = "<memory-guide>"
BLOCK = "<memory now="
CARE = "Private care (confirmed, always shown):"
OLD_SETTING = "开会固定在周二"
ORIGINAL = f"我想查月桂民宿的金色门牌。以后{OLD_SETTING}。"
PRIVATE = "我在松针理疗室做康复，这件事别告诉别人。"
PRIVATE_FACT = "在松针理疗室做康复"
FILTER = "以后猫粮买鱼味的。"
FILTER_FACT = "猫粮买鱼味的"  # shares no topic with OLD_SETTING, so each forget target is unambiguous
FORGET_A = f"请忘掉{OLD_SETTING}这件事。"
FORGET_B = f"请忘掉{FILTER_FACT}这件事。"


class Stub(ThreadingHTTPServer):
    def __init__(self):
        super().__init__(("127.0.0.1", 0), Handler)
        self.requests = []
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
        tool_calls, reply = None, "合成回复"
        if data["model"] == AUX_MARK and is_cue(messages[-1]["content"]):
            # The cue pass: one short cue per numbered item.
            count = len(re.findall(r"^\d+\. ", messages[-1]["content"], flags=re.M))
            reply = json.dumps({"items": [{"n": k, "cues": ["when this topic comes up"]} for k in range(1, count + 1)]})
        elif data["model"] == AUX_MARK:
            body = json.loads(messages[-1]["content"])
            if "turns" in body:  # the use pass: every sent item was used
                reply = json.dumps({"turns": [{"turn": t["turn"], "used": [i["n"] for i in t["items"]]} for t in body["turns"]]})
            else:  # the batch compile
                changes = []
                for gist, extra in ((OLD_SETTING, {}), (FILTER_FACT, {}),
                                    (PRIVATE_FACT, {"category": "health", "visibility": "private", "kind": "fact"})):
                    source = next((r for r in body.get("records", []) if r["source"] == "user" and gist in r["text"]), None)
                    if source is None:
                        continue
                    changes.append({"op": "add", "id": f"c{len(changes)}", "kind": "plan", "gist": gist, "status": "confirmed",
                                    "importance": 3, "evidence": [{"record_id": source["record_id"], "quote": gist}], **extra})
                reply = json.dumps({"changes": changes, **({"profile": [c["id"] for c in changes if "visibility" not in c]} if changes else {})})
        else:
            text = latest_user(messages).split(BLOCK, 1)[0].rstrip()
            last_tool = messages[-1]["role"] == "tool"
            if not last_tool and text.startswith(FORGET_A):
                tool_calls = self._tool("memory_forget", {"target": OLD_SETTING, "evidence": FORGET_A})
            elif not last_tool and text.startswith(FORGET_B):
                tool_calls = self._tool("memory_forget", {"target": FILTER_FACT, "evidence": FORGET_B})
            elif last_tool:
                reply = "已处理。"
        envelope = {
            "id": "chatcmpl-valise", "object": "chat.completion", "created": 1, "model": data["model"],
            "choices": [{"index": 0, "message": {"role": "assistant", "content": None if tool_calls else reply, "tool_calls": tool_calls},
                         "finish_reason": "tool_calls" if tool_calls else "stop"}],
            "usage": {"prompt_tokens": 321, "completion_tokens": 20, "total_tokens": 341},
        }
        if data.get("stream"):
            choice = envelope["choices"][0]
            for index, call in enumerate(tool_calls or []):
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
        return [{"id": f"call_{name}", "type": "function", "function": {"name": name, "arguments": json.dumps(arguments)}}]


@contextmanager
def admitted(message_id, *, session_id=SID, actor=OWNER, chat_type="dm"):
    from gateway.session_context import clear_session_vars, set_session_vars
    tokens = set_session_vars(
        platform="telegram", chat_id=OWNER, chat_type=chat_type, user_id=OWNER, actor_id=actor,
        session_key=f"agent:main:telegram:{chat_type}:{OWNER}", session_id=session_id,
        message_id=message_id, cron_session="",
    )
    try:
        yield
    finally:
        clear_session_vars(tokens)


def telegram_agent(home, stub, session_id=SID):
    from hermes_state import SessionDB
    from run_agent import AIAgent
    db = SessionDB(db_path=home / "state.db")
    with admitted("setup", session_id=session_id):
        agent = AIAgent(
            model="fixture-chat", provider="custom", api_mode="chat_completions",
            api_key="fixture-main", base_url=stub.url, session_db=db, session_id=session_id,
            platform="telegram", chat_id=OWNER, user_id=OWNER, chat_type="dm",
            gateway_session_key=f"agent:main:telegram:dm:{OWNER}",
            enabled_toolsets=["context_engine", "todo", "clarify"], disabled_toolsets=["session_search", "memory"],
            quiet_mode=True, skip_context_files=True, skip_background_review=True,
        )
    db.create_session(session_id, "telegram", model="fixture-chat")
    return agent, db


def cli_agent(home, stub, session_id=CLI_SID):
    from hermes_state import SessionDB
    from run_agent import AIAgent
    db = SessionDB(db_path=home / "state.db")
    agent = AIAgent(
        model="fixture-chat", provider="custom", api_mode="chat_completions",
        api_key="fixture-main", base_url=stub.url, session_db=db, session_id=session_id, platform="cli",
        enabled_toolsets=["context_engine", "todo", "clarify"], disabled_toolsets=["session_search", "memory"],
        quiet_mode=True, skip_context_files=True, skip_background_review=True,
    )
    db.create_session(session_id, "cli", model="fixture-chat")
    return agent, db


def telegram_turn(agent, db, message_id, text, **authority):
    with admitted(message_id, session_id=agent.session_id, **authority):
        return agent.run_conversation(
            text, system_message="valise-wire-fixture",
            conversation_history=db.get_messages_as_conversation(agent.session_id, include_row_ids=True, repair_alternation=True),
            persist_user_platform_id=message_id,
        )


def cli_turn(agent, db, text):
    return agent.run_conversation(
        text, system_message="valise-wire-fixture",
        conversation_history=db.get_messages_as_conversation(agent.session_id, include_row_ids=True, repair_alternation=True),
    )


def wire(stub):
    """Foreground turn requests (Hermes' title requests use the same model but not the fixture system message)."""
    return [data for data in stub.requests if data["model"] == "fixture-chat"
            and "valise-wire-fixture" in flatten(data["messages"][0].get("content"))]


def request_for(stub, text):
    """The last foreground request for this user text (Hermes also sends title requests on the same model)."""
    hits = [data["messages"] for data in wire(stub) if latest_user(data["messages"]).startswith(text)]
    assert hits, f"no request for {text!r}"
    return hits[-1]


def is_cue(content):
    """The cue pass (on by default since BETA-1): a numbered item list, not a JSON object."""
    return content.startswith("Items:\n")


def aux(stub, kind):
    out = []
    for data in stub.requests:
        if data["model"] == AUX_MARK:
            content = data["messages"][-1]["content"]
            if is_cue(content):
                if kind == "cue":
                    out.append(content)
                continue
            body = json.loads(content)
            if ("turns" in body) == (kind == "use") and kind != "cue":
                out.append(body)
    return out


def wait_for(predicate, seconds=10):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        if predicate():
            return True
        time.sleep(0.05)
    return False


def rows(store, sql, *args):
    with sqlite3.connect(store) as conn:
        return conn.execute(sql, args).fetchall()


def kick_and_wait(engine, store, gist):
    engine._call("compile.kick", {})
    assert wait_for(lambda: rows(store, "SELECT 1 FROM items WHERE gist = ?", gist)), f"compile did not add {gist}"


def valise_status(store):
    from trial import valise_bin
    node = shutil.which("node")
    out = subprocess.run([node, "--experimental-sqlite", "--no-warnings", str(valise_bin(node)), "status", "--db", str(store)],
                         capture_output=True, text=True, timeout=30, check=True)
    return out.stdout


def verify_active(home, stub, store):
    tg, tg_db = telegram_agent(home, stub)
    engine = tg.context_compressor
    assert engine.name == "valisememo", type(engine)
    assert not tg._memory_enabled and not tg._user_profile_enabled
    assert "archive_lookup" in tg.valid_tool_names and "memory" not in tg.valid_tool_names

    # Telegram DM: two facts, one private.
    assert telegram_turn(tg, tg_db, "1", ORIGINAL)["final_response"] == "合成回复"
    assert GUIDE in request_for(stub, ORIGINAL)[0]["content"]
    assert telegram_turn(tg, tg_db, "2", PRIVATE)["final_response"] == "合成回复"
    assert rows(store, "SELECT role, content FROM records WHERE source_agent = 'hermes' ORDER BY rowid")[:2] == [
        ("user", ORIGINAL), ("assistant", "合成回复")]
    kick_and_wait(engine, store, OLD_SETTING)
    assert wait_for(lambda: rows(store, "SELECT 1 FROM items WHERE gist = ? AND visibility = 'private'", PRIVATE_FACT))

    # Unadmitted turns leave no record and get no memory.
    for kw in ({"chat_type": "group"}, {"actor": "555555"}):
        before, records = len(wire(stub)), rows(store, "SELECT count(*) FROM records")[0][0]
        telegram_turn(tg, tg_db, f"x-{len(kw)}-{list(kw.values())[0]}", "这条没有被授权", **kw)
        sent = json.dumps(wire(stub)[before:], ensure_ascii=False)
        assert BLOCK not in sent and GUIDE not in sent, kw
        assert rows(store, "SELECT count(*) FROM records")[0][0] == records, kw

    # The CLI, a new session: the Telegram fact and the care area are there.
    cli, cli_db = cli_agent(home, stub)
    assert "memory_forget" in cli.valid_tool_names
    assert cli_turn(cli, cli_db, "还记得开会的安排吗？")["final_response"] == "合成回复"
    request = request_for(stub, "还记得开会的安排吗？")
    assert OLD_SETTING in json.dumps(request, ensure_ascii=False), ("Telegram fact not recalled from the CLI",
        rows(store, "SELECT host_session_id FROM v2_sessions"), rows(store, "SELECT gist, visibility, status FROM items"),
        request[0]["content"][-600:], latest_user(request)[-400:])
    assert CARE in request[0]["content"] and PRIVATE_FACT in request[0]["content"], "no care area"
    assert cli_turn(cli, cli_db, FILTER)["final_response"] == "合成回复"
    kick_and_wait(cli.context_compressor, store, FILTER_FACT)

    # The use pass ran on the stub route and credited items.
    assert wait_for(lambda: aux(stub, "use")), "no use pass request"
    assert wait_for(lambda: aux(stub, "cue")), "no cue request (cues are on by default for open items)"
    assert wait_for(lambda: rows(store, "SELECT count(*) FROM audit_log WHERE action = 'compile_use'")[0][0] > 0)

    # Forget from the CLI masks the Telegram transcript.
    cli_turn(cli, cli_db, FORGET_A)
    result = json.loads(request_for(stub, FORGET_A)[-1]["content"])
    assert result.get("status") == "forgotten", result
    telegram_turn(tg, tg_db, "3", "接着聊。")
    request = json.dumps(request_for(stub, "接着聊。"), ensure_ascii=False)
    assert "[forgotten]" in request and OLD_SETTING not in request, "forget from the CLI did not reach Telegram"

    # Forget from Telegram masks the CLI transcript.
    telegram_turn(tg, tg_db, "4", FORGET_B)
    result = json.loads(request_for(stub, FORGET_B)[-1]["content"])
    assert result.get("status") == "forgotten", result
    cli_turn(cli, cli_db, "接着聊吧。")
    request = json.dumps(request_for(stub, "接着聊吧。"), ensure_ascii=False)
    assert "[forgotten]" in request and FILTER_FACT not in request.replace(FORGET_B, ""), "forget from Telegram did not reach the CLI"

    # Hermes' own transcript never stores the memory block; the store has both entry points under one owner.
    with sqlite3.connect(home / "state.db") as conn:
        assert not any(BLOCK in str(row) or GUIDE in str(row) for row in conn.execute("SELECT content FROM messages"))
    hosts = sorted(r[0] for r in rows(store, "SELECT DISTINCT host_session_id FROM v2_sessions"))
    assert hosts == ["cli:" + CLI_SID, f"telegram:{OWNER}:{OWNER}:{SID}"], hosts
    status = valise_status(store)
    assert f"entries cli, telegram:{OWNER}:{OWNER}" in status and "mode active" in status, status
    tg_db.close()
    cli_db.close()


def verify_shadow(home, stub, store):
    tg, tg_db = telegram_agent(home, stub)
    assert "archive_lookup" not in tg.valid_tool_names
    assert telegram_turn(tg, tg_db, "1", ORIGINAL)["final_response"] == "合成回复"
    cli, cli_db = cli_agent(home, stub)
    assert "memory_forget" not in cli.valid_tool_names
    assert cli_turn(cli, cli_db, FILTER)["final_response"] == "合成回复"
    sent = json.dumps(wire(stub), ensure_ascii=False)
    assert BLOCK not in sent and GUIDE not in sent
    recorded = rows(store, "SELECT role, content FROM records ORDER BY rowid")
    assert recorded == [("user", ORIGINAL), ("assistant", "合成回复"), ("user", FILTER), ("assistant", "合成回复")], recorded
    assert rows(store, "SELECT count(*) FROM injections")[0][0] == 0
    # A compile route is set, yet shadow sends nothing: an explicit kick is held (batch, cue and use passes).
    cli.context_compressor._call("compile.kick", {})
    time.sleep(1.5)
    assert not aux(stub, "compile") and not aux(stub, "use") and not aux(stub, "cue"), "shadow reached the compile route"
    status = valise_status(store)
    assert "mode shadow" in status and "compile held" in status, status
    # Switching to active compiles the shadow backlog (the user chose to activate).
    config = json.loads((home / "config.yaml").read_text())
    config["valisememo"]["mode"] = "active"
    (home / "config.yaml").write_text(json.dumps(config))
    tg_db.close()
    cli_db.close()
    active, active_db = cli_agent(home, stub, "20261124_130000_valise_cli_active")
    cli_turn(active, active_db, "现在开始用记忆。")
    # The activation schedules a compile; the user turn that follows defers it like any turn, and in use it runs at
    # the idle point after the reply (120 s by default; this fixture sets 3600 s), so the test kicks instead.
    active.context_compressor._call("compile.kick", {})
    assert wait_for(lambda: rows(store, "SELECT 1 FROM items WHERE gist = ?", OLD_SETTING)), "backlog not compiled after activation"
    assert any(ORIGINAL in json.dumps(body, ensure_ascii=False) for body in aux(stub, "compile"))
    active_db.close()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("host", type=Path)
    parser.add_argument("mode", choices=("active", "shadow"), nargs="?")
    args = parser.parse_args()
    host = args.host.resolve(strict=True)
    if args.mode is None:
        for mode in ("shadow", "active"):
            subprocess.run([sys.executable, "-B", str(Path(__file__).resolve()), str(host), mode], check=True)
        return
    mode = args.mode
    sys.path.insert(0, str(host))
    sys.path.insert(0, str(HERE))
    with tempfile.TemporaryDirectory(prefix="valisememo-hermes-") as tmp:
        home = Path(tmp)
        store = home / "valisememo" / "memory.db"
        os.environ.update({
            "HERMES_HOME": str(home), "VALISE_FIXTURE_KEY": "fixture-compiler-key", "HERMES_DISABLE_LAZY_INSTALLS": "1",
            "HERMES_ENABLE_PROJECT_PLUGINS": "0", "HERMES_DISABLE_ANALYTICS": "1", "PYTHONDONTWRITEBYTECODE": "1",
        })
        os.environ.pop("HERMES_SESSION_SOURCE", None)
        os.chdir(home)
        (home / "plugins").mkdir()
        (home / "plugins" / "valisememo").symlink_to(HERE, target_is_directory=True)
        stub = Stub()
        thread = threading.Thread(target=stub.serve_forever, daemon=True)
        thread.start()
        (home / "config.yaml").write_text(json.dumps({
            "model": {"default": "fixture-chat", "provider": "custom", "base_url": stub.url, "context_length": 131_072},
            "context": {"engine": "valisememo"},
            "memory": {"provider": "none", "memory_enabled": False, "user_profile_enabled": False},
            "agent": {"disabled_toolsets": ["memory", "session_search"], "streaming": False},
            "valisememo": {"mode": mode, "node": shutil.which("node"), "telegram": {"chat_id": OWNER, "user_id": OWNER}, "cli": True},
        }))
        store.parent.mkdir(mode=0o700)
        (store.parent / "valise.json").write_text(json.dumps({
            "timezone": "Europe/Madrid", "compile_min_turns": 1, "idle_compile_seconds": 3600,
            "agents": {"hermes": {"model_location": "cloud"}},
            # Shadow runs with a compile route set on purpose: the service must still send nothing while shadow.
            "compile": {"model": AUX_MARK, "base_url": stub.url, "api_key_env": "VALISE_FIXTURE_KEY",
                        "delay_seconds": 3600, "retry_delay_seconds": 0.05},
        }))
        resolve = socket.getaddrinfo

        def loopback_only(hostname, *a, **kw):
            if hostname not in {"127.0.0.1", "localhost", "::1"}:
                raise OSError("Hermes fixture permits loopback requests only")
            return resolve(hostname, *a, **kw)

        try:
            with patch("socket.getaddrinfo", side_effect=loopback_only):
                (verify_active if mode == "active" else verify_shadow)(home, stub, store)
            assert all(r["model"] in {"fixture-chat", AUX_MARK} for r in stub.requests)
            calls = {"foreground": len(wire(stub)), "compile": len(aux(stub, "compile")), "use": len(aux(stub, "use")), "cue": len(aux(stub, "cue"))}
        finally:
            plugin = sys.modules.get("valisememo") or next((m for n, m in sys.modules.items() if n.endswith("valisememo") and hasattr(m, "_DAEMONS")), None)
            for daemon in list(getattr(plugin, "_DAEMONS", {}).values()):
                try:
                    daemon.call("shutdown", {})
                except (plugin.ServiceDown, plugin.ServiceError):
                    pass
            stub.shutdown()
            stub.server_close()
            thread.join()
    print(f"Installed Hermes {mode} E2E passed (stub calls: {calls}; 0 real model calls)")


if __name__ == "__main__":
    main()

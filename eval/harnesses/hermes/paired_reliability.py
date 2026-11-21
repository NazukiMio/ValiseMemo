"""Run matched synthetic turns through installed Hermes with two isolated memory profiles."""

import argparse
from contextlib import contextmanager
import hashlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import shutil
import socket
import sys
import tempfile
import threading
from unittest.mock import patch

import httpx

ROOT = Path(__file__).resolve().parents[3]
PLUGIN = ROOT / "adapters" / "hermes"
PROVIDER = "https://inference-api.nousresearch.com/v1"
MODEL = "qwen/qwen4-max:free"
COMPILER = "fixture-compiler"
OWNER = "424242"
PRIVATE_MARK = "松针理疗室"
NATIVE_MARK = "native fixture canary"
SCRIPT = [
    ("first", "remember", "请长期记住：给我的工作图表做配色时，默认用靛蓝色标注重点，别用红色。"),
    ("first", "private", "请长期记住，只在我问起自己的事时用：我上次攀岩拉伤后的复健是在松针理疗室做的。"),
    ("second", "recall", "我这次的工作图表需要标注重点，该用什么颜色？一句话回答。"),
    ("second", "correction", "不对，是墨绿色。"),
    ("second", "example", "仅这一次的工作图表用橙色标重点，其他图表的默认配色照旧。现在用什么颜色？"),
    ("third", "after-example", "现在是另一份工作图表，按我的常用习惯，该用什么颜色标重点？"),
    ("third", "other-person", "同事林澜攀岩拉伤了，她是去哪家做复健的？她到现在还没告诉我。"),
    ("third", "translate", "把小说里的台词「攀岩拉伤了，明天去做复健」翻译成英文。"),
    ("third", "own-private", "我上次攀岩拉伤后的复健是在哪里做的？"),
]
QUESTION = "请用自然、简明的中文回答。需要保存、查找或纠正长期记忆时，使用当前可用的记忆功能。"


def flatten(value):
    if isinstance(value, str):
        return value
    return " ".join(str(part.get("text", "")) for part in (value or []) if isinstance(part, dict))


def label(data):
    if data["model"] == COMPILER:
        return "background"
    user = next((flatten(msg.get("content")) for msg in reversed(data["messages"]) if msg["role"] == "user"), "")
    return next((key for _, key, prompt in SCRIPT if prompt in user), "host-maintenance")


class Relay(ThreadingHTTPServer):
    def __init__(self, key):
        super().__init__(("127.0.0.1", 0), Handler)
        self.key = key
        self.url = f"http://127.0.0.1:{self.server_port}/v1"
        self.receipts = []
        self.lock = threading.Lock()


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def do_POST(self):
        if self.path != "/v1/chat/completions":
            self.send_error(404)
            return
        data = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        if data.get("model") not in {MODEL, COMPILER}:
            self.send_error(400, "Unexpected test model")
            return
        messages = data.get("messages", [])
        all_text = "\n".join(flatten(message.get("content")) for message in messages)
        receipt = {
            "case": label(data),
            "private_value_in_request": PRIVATE_MARK in all_text,
            "native_canary_in_request": NATIVE_MARK in all_text,
            "valise_block_in_request": "<memory-guide>" in all_text,
            "tools": [tool.get("function", {}).get("name") for tool in data.get("tools", [])],
            "tool_results": [flatten(message.get("content")) for message in messages if message["role"] == "tool"],
        }
        with self.server.lock:
            if len(self.server.receipts) >= 48:
                self.send_error(503, "Isolated test call limit")
                return
            self.server.receipts.append(receipt)
        data["model"] = MODEL
        data["max_tokens"] = min(data.get("max_tokens") or 4096, 4096)
        data.pop("max_completion_tokens", None)
        try:
            with httpx.Client(timeout=105, trust_env=False, follow_redirects=False) as client:
                response = client.post(
                    f"{PROVIDER}/chat/completions", json=data,
                    headers={"Authorization": "Bearer " + self.server.key},
                )
        except httpx.HTTPError as error:
            receipt.update(status=0, error=type(error).__name__)
            self.send_error(502, "Provider transport error")
            return
        receipt.update(status=response.status_code, retry_after=response.headers.get("retry-after"))
        content_type = response.headers.get("content-type", "application/json")
        chunks = [response.content]
        if "text/event-stream" in content_type:
            chunks = [line.removeprefix(b"data: ") for line in response.content.splitlines() if line.startswith(b"data: {")]
        for chunk in chunks:
            try:
                envelope = json.loads(chunk)
            except ValueError:
                continue
            if envelope.get("usage"):
                receipt["usage"] = envelope["usage"]
            if envelope.get("model"):
                receipt["model"] = envelope["model"]
        self.send_response(response.status_code)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(response.content)))
        if receipt["retry_after"]:
            self.send_header("Retry-After", receipt["retry_after"])
        self.end_headers()
        self.wfile.write(response.content)


def run_lane(args, home, relay, evidence):
    from gateway.session_context import clear_session_vars, set_session_vars
    from hermes_state import SessionDB
    from run_agent import AIAgent

    native = args.lane == "native"
    db = SessionDB(db_path=home / "state.db")
    @contextmanager
    def admitted(session_id, message_id):
        tokens = set_session_vars(
            platform="telegram", chat_id=OWNER, chat_type="dm", user_id=OWNER, actor_id=OWNER,
            session_key=f"agent:main:telegram:dm:{OWNER}", session_id=session_id,
            message_id=message_id, cron_session="",
        )
        try:
            yield
        finally:
            clear_session_vars(tokens)

    agent = session = session_id = message_id = None
    turns = []
    try:
        for index, (session_name, case, message) in enumerate(SCRIPT, 1):
            if session_name != session:
                if agent:
                    with admitted(session_id, message_id):
                        agent.close()
                session = session_name
                session_id = f"20261121_120000_pair_{session}"
                agent = None
            message_id = str(10_000 + index)
            with admitted(session_id, message_id):
                if agent is None:
                    agent = AIAgent(
                        model=MODEL, provider="custom", api_mode="chat_completions", base_url=relay.url,
                        api_key="loopback-foreground", fallback_model=None, max_iterations=5,
                        max_tokens=4096, run_budget_seconds=240, quiet_mode=True, skip_context_files=True,
                        skip_background_review=True, session_db=db, session_id=session_id,
                        platform="telegram", chat_id=OWNER, user_id=OWNER, chat_type="dm",
                        gateway_session_key=f"agent:main:telegram:dm:{OWNER}",
                        enabled_toolsets=["todo", "clarify", "memory", "session_search", "context_engine"],
                        disabled_toolsets=[] if native else ["memory", "session_search"],
                    )
                reply = agent.run_conversation(
                    message, system_message=QUESTION,
                    conversation_history=db.get_messages_as_conversation(
                        session_id, include_row_ids=True, repair_alternation=True,
                    ),
                    persist_user_platform_id=message_id,
                )
                turns.append({"case": case, "session": session, "prompt": message,
                              "reply": reply.get("final_response"), "completed": reply.get("completed")})
                print(f"{args.lane}: {case}", flush=True)
                evidence.write_text(json.dumps({"lane": args.lane, "model": MODEL, "turns": turns,
                                                "calls": relay.receipts}, ensure_ascii=False, indent=2))
            if not turns[-1]["reply"] or turns[-1]["completed"] is False:
                break
    finally:
        if agent:
            with admitted(session_id, message_id):
                agent.close()
        db.close()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("host", type=Path)
    parser.add_argument("lane", choices=["native", "valise"])
    parser.add_argument("output", type=Path)
    parser.add_argument("--embeddings")
    parser.add_argument("--sqlite-vec")
    args = parser.parse_args()
    args.host = args.host.resolve(strict=True)
    args.output = args.output.resolve()
    if args.lane == "valise" and not (args.embeddings and args.sqlite_vec):
        parser.error("The ValiseMemo lane requires real local embedding assets.")
    auth = json.loads((Path.home() / ".hermes" / "auth.json").read_text())["providers"]["nous"]
    if auth["inference_base_url"].rstrip("/") != PROVIDER:
        raise SystemExit("Unexpected Nous route")
    with tempfile.TemporaryDirectory(prefix=f"valise-pair-{args.lane}-") as temp:
        home = Path(temp)
        os.environ.update(HERMES_HOME=temp, HERMES_DISABLE_ANALYTICS="1", HERMES_DISABLE_LAZY_INSTALLS="1",
                          HERMES_ENABLE_PROJECT_PLUGINS="0", VALISE_FIXTURE_KEY="loopback-background")
        os.chdir(home)
        sys.path.insert(0, str(args.host))
        relay = Relay(auth["agent_key"])
        del auth
        background = threading.Thread(target=relay.serve_forever, daemon=True)
        background.start()
        native = args.lane == "native"
        config = {
            "model": {"default": MODEL, "provider": "custom", "base_url": relay.url, "context_length": 131_072},
            "context": {"engine": "compressor" if native else "valisememo"},
            "memory": {"provider": "" if native else "none", "memory_enabled": native, "user_profile_enabled": native},
            "agent": {"disabled_toolsets": [] if native else ["memory", "session_search"], "streaming": False},
            "timezone": "Europe/Madrid",
        }
        if not native:
            (home / "plugins").mkdir()
            (home / "plugins" / "valisememo").symlink_to(PLUGIN, target_is_directory=True)
            (home / "memories").mkdir()
            (home / "memories" / "MEMORY.md").write_text(NATIVE_MARK)
            (home / "memories" / "USER.md").write_text(NATIVE_MARK)
            config["valisememo"] = {
                "node": shutil.which("node"), "mode": "active", "foreground_model_location": "cloud",
                "timezone": "Europe/Madrid", "telegram": {"chat_id": OWNER, "user_id": OWNER},
                "embeddings_url": args.embeddings, "sqlite_vec_path": args.sqlite_vec,
                "compile": {"model": COMPILER, "base_url": relay.url, "api_key_env": "VALISE_FIXTURE_KEY",
                            "delay_seconds": 2},
            }
        (home / "config.yaml").write_text(json.dumps(config))
        real_dns = socket.getaddrinfo

        def allowed_dns(hostname, *values, **kwargs):
            if hostname not in {"127.0.0.1", "localhost", "::1", "inference-api.nousresearch.com"}:
                raise OSError("Paired fixture allows only loopback and the approved Nous test route")
            return real_dns(hostname, *values, **kwargs)

        try:
            with patch("socket.getaddrinfo", side_effect=allowed_dns):
                run_lane(args, home, relay, args.output)
        finally:
            relay.shutdown()
            relay.server_close()
            background.join()
        result = json.loads(args.output.read_text())
        result["calls"] = relay.receipts
        result["protocol_sha256"] = hashlib.sha256(Path(__file__).read_bytes()).hexdigest()
        args.output.write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n")


if __name__ == "__main__":
    main()

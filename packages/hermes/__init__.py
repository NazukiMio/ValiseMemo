"""ValiseMemo's Hermes ContextEngine on the v2 daemon (HERMES-V2). The host still owns transcript and compaction.

Entry points: one Telegram DM (exact chat and sender ids) and the Hermes CLI, both bound to one owner store.
Every memory step is a call to `valised` over its Unix socket: one JSON object per line.
"""

from __future__ import annotations

from copy import deepcopy
from dataclasses import dataclass, field
import json
import logging
import os
from pathlib import Path
import re
import secrets
import socket
import subprocess
import threading
import time
from types import SimpleNamespace

from agent.context_compressor import ContextCompressor
from agent.delegation_context import is_delegated_child_process_context
from agent.message_metadata import (
    ABSORBED_MESSAGE_UIDS, INFLIGHT_TASK_RESTATEMENT,
    message_uid_or_none, typed_ask_text, withheld_prompt_text,
)
from gateway.session_context import _bound_session_value, bound_session_key
from hermes_cli.config import load_config_readonly
from hermes_constants import get_hermes_home

from .tools import TOOL_SCHEMAS

logger = logging.getLogger(__name__)
PLUGIN_NAME = "valisememo"
AGENT = "hermes"
PLUGIN_DIR = Path(__file__).resolve().parent
_RECEIPT = "valisememo_receipt"
_MEMORY_ACTIONS = (
    "Apply user-supported corrections and temporary overrides from the current memory block. "
    "When a short correction replaces the one default you just used, use memory_correct in long_term mode "
    "unless this user's current words set a time or task limit. Conditions must be exact words in the current "
    "user message; an earlier task or assumption supplies no condition. "
    "When the user explicitly asks to remember something for later, use memory_remember with their exact words "
    "unless the current memory block already confirms the write. Acknowledge a saved memory only after a "
    "remembered receipt or the current memory action confirms success. "
    "Confirm a private save briefly without repeating the private value. Do not search or apply the user's "
    "private memory to questions about other people, translations, editing, or quoted material. "
    "Use memory_forget for an explicit forget request. Follow its impact confirmation before deleting source text. "
    "A [forgotten] marker in the supplied history stands for information the user withdrew. Do not reconstruct it. "
    "Use schedule for specific dates, recurring arrangements and single-date changes. If a calendar tool is "
    "available, look up the relevant date with it and reconcile against the locally confirmed change. "
    "Mention stale calendar entries when the locally confirmed time differs. Edit an existing calendar only "
    "when the user explicitly authorizes the calendar edit and exactly one event matches. "
    "Use ValiseMemo for personal facts, preferences, people, boundaries, private care, and continuity; use "
    "skill_manage for reusable multi-step workflows, procedures, and troubleshooting playbooks rather than "
    "duplicating them in memory."
)
_ENV_NAME = re.compile(r"[A-Za-z_][A-Za-z0-9_]*")


def _bound(name):
    return _bound_session_value("HERMES_SESSION_" + name)


def _text(content):
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return "\n".join(
            part["text"] for part in content if isinstance(part, dict)
            and part.get("type") in {"text", "input_text", "output_text"}
            and isinstance(part.get("text"), str)
        )
    return ""


def _mask_history(messages, spans):
    if not spans:
        return messages
    def replace(text):
        for span in spans:
            text = text.replace(span, "[forgotten]").replace(json.dumps(span, ensure_ascii=True)[1:-1], "[forgotten]")
        return text
    def mask(message):
        content = message.get("content")
        if isinstance(content, str):
            content = replace(content)
        elif isinstance(content, list):
            content = [
                {**part, "text": replace(part["text"])} if isinstance(part, dict) and isinstance(part.get("text"), str) else part
                for part in content
            ]
        masked = {**message, "content": content}
        if message.get("tool_calls"):
            masked["tool_calls"] = [
                {**call, "function": {**call["function"], "arguments": replace(call["function"]["arguments"])}}
                if isinstance(call.get("function"), dict) and isinstance(call["function"].get("arguments"), str) else call
                for call in message["tool_calls"]
            ]
        return masked
    return [mask(message) if message.get("role") in {"user", "assistant", "tool"} else message for message in messages]


def _platform_id(message):
    value = message.get("platform_message_id") or message.get("message_id")
    return str(value) if value else None


def _synthetic(message):
    metadata = message.get("display_metadata") or {}
    return (
        message.get("_compressed_summary") or message.get("observed")
        or metadata.get(INFLIGHT_TASK_RESTATEMENT)
        or withheld_prompt_text(message) is not None
        or message.get("display_kind") == "failed_turn"
        or (message.get("role") == "user" and message.get("display_kind"))
        or message.get("data_use") or metadata.get("data_use")
    )


# ---- transport: valised over its Unix socket ----

class ServiceDown(Exception):
    """The daemon could not be reached or started in time."""


class ServiceError(Exception):
    def __init__(self, name, message):
        super().__init__(message)
        self.name = name


_WARNED = set()
_SPAWNED = []


def _warn_once(key, message, *args):
    if key not in _WARNED:
        _WARNED.add(key)
        logger.warning(message, *args)


class _Daemon:
    """One store's daemon. `service-info` runs once; each call opens a short socket connection."""

    def __init__(self, store, node, env):
        self.store = store
        self.node = node
        self.env = env
        self.lock = threading.Lock()
        self.info = None
        self.checked = False

    def _service_info(self):
        if self.info is None:
            out = subprocess.run(
                [self.node, "--experimental-sqlite", "--no-warnings", str(PLUGIN_DIR / "service-info.mjs"), "--store", self.store],
                capture_output=True, text=True, timeout=15, env=self.env, check=True,
            )
            self.info = json.loads(out.stdout)
        return self.info

    def _connect(self, path, timeout):
        sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        sock.settimeout(timeout)
        try:
            sock.connect(path)
        except OSError:
            sock.close()
            return None
        return sock

    def _exchange(self, sock, method, params):
        sock.sendall((json.dumps({"id": 1, "method": method, "params": params}, ensure_ascii=False) + "\n").encode("utf-8"))
        buf = b""
        while not buf.endswith(b"\n"):
            chunk = sock.recv(65536)
            if not chunk:
                raise ServiceDown("daemon closed the connection")
            buf += chunk
        reply = json.loads(buf.decode("utf-8"))
        if "error" in reply:
            error = reply["error"] or {}
            raise ServiceError(str(error.get("name") or "Error"), str(error.get("message") or ""))
        return reply.get("result")

    def _spawn(self):
        info = self._service_info()
        log = Path(info["log"])
        log.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        with open(log, "a", encoding="utf-8") as out:
            os.chmod(log, 0o600)
            # Detached: the daemon outlives this host process. The handle is kept so it is never reaped as garbage.
            _SPAWNED.append(subprocess.Popen(
                [self.node, "--experimental-sqlite", "--no-warnings", info["daemon_entry"], "--store", self.store],
                stdin=subprocess.DEVNULL, stdout=out, stderr=out, env=self.env, start_new_session=True, close_fds=True,
            ))

    def _open(self, timeout):
        info = self._service_info()
        deadline = time.monotonic() + max(timeout, 3)
        sock = self._connect(info["socket"], timeout)
        spawned = False
        while sock is None:
            if not spawned:
                self._spawn()
                spawned = True
            if time.monotonic() > deadline:
                raise ServiceDown("daemon did not start in time")
            time.sleep(0.05)
            sock = self._connect(info["socket"], timeout)
        return sock

    def _check_build(self, timeout):
        # A daemon running other service code (an upgrade) is stopped once and started again.
        sock = self._open(timeout)
        try:
            hello = self._exchange(sock, "hello", {})
        finally:
            sock.close()
        if hello.get("build") == self.info["build"]:
            return
        sock = self._open(timeout)
        try:
            self._exchange(sock, "shutdown", {})
        finally:
            sock.close()
        deadline = time.monotonic() + 3
        while time.monotonic() < deadline and (probe := self._connect(self.info["socket"], 0.2)) is not None:
            probe.close()
            time.sleep(0.05)

    def call(self, method, params, timeout=5.0):
        try:
            with self.lock:
                if not self.checked:
                    self._check_build(timeout)
                    self.checked = True
            sock = self._open(timeout)
            try:
                return self._exchange(sock, method, params)
            finally:
                sock.close()
        except ServiceError:
            raise
        except (OSError, ValueError, subprocess.SubprocessError) as error:
            self.checked = False
            raise ServiceDown(type(error).__name__) from error


_DAEMONS = {}
_DAEMONS_LOCK = threading.Lock()


def _store_path(config):
    store = config.get("store")
    if isinstance(store, str) and store.strip():
        return str(Path(store).expanduser().resolve())
    return str((get_hermes_home() / "valisememo" / "memory.db").resolve())


def _daemon_env(store, node):
    """A small environment for the daemon: no host secrets except the compile key named in valise.json."""
    env = {"PATH": os.pathsep.join(dict.fromkeys([str(Path(node).parent), os.defpath])), "HOME": os.environ.get("HOME", "")}
    for name in ("TMPDIR", "LANG"):
        if os.environ.get(name):
            env[name] = os.environ[name]
    try:
        service = json.loads((Path(store).parent / "valise.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        service = {}
    key_name = ((service.get("compile") or {}) if isinstance(service, dict) else {}).get("api_key_env")
    if isinstance(key_name, str) and _ENV_NAME.fullmatch(key_name):
        value = os.environ.get(key_name, "")
        if not value:
            try:
                from agent.secret_scope import UnscopedSecretError, get_secret_str
                try:
                    value = get_secret_str(key_name)
                except UnscopedSecretError:
                    value = ""
            except ImportError:
                value = ""
        if value and value.strip():
            env[key_name] = value.strip()
    return env


def _daemon(config):
    store = _store_path(config)
    node = config.get("node") or "node"
    from shutil import which
    node = which(str(node))
    if not node:
        _warn_once("node", "ValiseMemo is off: node was not found")
        return None
    with _DAEMONS_LOCK:
        daemon = _DAEMONS.get(store)
        if daemon is None:
            Path(store).parent.mkdir(parents=True, exist_ok=True, mode=0o700)
            daemon = _DAEMONS[store] = _Daemon(store, node, _daemon_env(store, node))
        return daemon


def _entries(config):
    """Every bound entry point: the Telegram DM (exact numeric ids) and, when enabled, the CLI."""
    out = []
    owner = config.get("telegram") or {}
    chat, user = str(owner.get("chat_id") or ""), str(owner.get("user_id") or "")
    if chat.isdecimal() and user.isdecimal():
        out.append(f"telegram:{chat}:{user}")
    if config.get("cli") is True:
        out.append("cli")
    return sorted(out)


@dataclass
class _Gate:
    entry: str
    message_id: str  # the bound platform message id (Telegram) or "" (CLI: the message uid is used)


def _occasion(gate):
    """AG-3: `dm` for the CLI and for a Telegram chat Hermes declares private; `shared` otherwise (fail-closed).
    Today the gate admits only those two entry points, so `shared` is not reached; it guards any wider gate later."""
    if gate.entry == "cli":
        return "dm"
    return "dm" if gate.entry.startswith("telegram:") and _bound("CHAT_TYPE") == "dm" else "shared"


@dataclass
class _ActiveTurn:
    uid: str
    host_id: str
    gate: _Gate
    handle: str
    injected: bool = False
    captured: set = field(default_factory=set)
    receipts: dict = field(default_factory=dict)
    temporary: list = field(default_factory=list)


class ValiseMemoContextEngine(ContextCompressor):
    name = PLUGIN_NAME

    def __init__(self):
        config = load_config_readonly()
        self._host_config = config
        self._valise_config = config.get("valisememo") or {}
        self._valise_runtime_ready = False
        self._valise_root = ""
        self._valise_turn = None

    def update_model(self, model, context_length, base_url="", api_key="", provider="", api_mode="", max_tokens=None):
        if not self._valise_runtime_ready:
            from agent.agent_init import _compressor_max_tokens, _parse_compression_config
            from agent.prepared_compaction import PreparedCompaction

            model_config = self._host_config.get("model") or {}
            model_config = model_config if isinstance(model_config, dict) else {}
            runtime = SimpleNamespace(
                model=model, provider=provider, api_mode=api_mode, base_url=base_url,
                max_tokens=max_tokens or model_config.get("max_tokens"),
            )
            settings = _parse_compression_config(runtime, self._host_config)
            super().__init__(
                model=model, threshold_percent=settings.threshold, protect_first_n=settings.protect_first,
                protect_last_n=settings.protect_last, summary_target_ratio=settings.target_ratio,
                base_url=base_url, api_key=api_key, config_context_length=context_length, provider=provider,
                api_mode=api_mode, abort_on_summary_failure=settings.abort_on_summary_failure,
                max_tokens=_compressor_max_tokens(runtime), model_thresholds=settings.model_thresholds,
                threshold_tokens_cap=settings.threshold_tokens, proactive_prune_tokens=settings.proactive_prune_tokens,
                proactive_prune_min_result_chars=settings.proactive_prune_min_chars,
                proactive_prune_min_reclaim_tokens=settings.proactive_prune_min_reclaim,
                min_tail_user_messages=settings.min_tail_users, tail_mode=settings.tail_mode,
                custom_providers=self._host_config.get("custom_providers"),
            )
            if settings.prepare_ahead:
                self.prepared_compaction = PreparedCompaction()
            self._valise_runtime_ready = True
        super().update_model(model, context_length, base_url, api_key, provider, api_mode, max_tokens)

    # ---- gating ----

    def _mode(self):
        mode = self._valise_config.get("mode")
        return mode if mode in {"active", "shadow"} else None

    _INTERNAL_CONTEXTS = frozenset({
        "cron", "flush", "subagent", "curator", "background_review", "refine_review", "side_question",
    })

    def _is_internal_fork(self):
        if getattr(self, "_persist_disabled", False):
            return True
        if str(getattr(self, "_turn_origin", "") or "").strip().lower() in self._INTERNAL_CONTEXTS:
            return True
        if threading.current_thread().name in {"bg-review", "bg-review-cancel"}:
            return True
        if os.environ.get("HERMES_AGENT_CONTEXT", "").strip().lower() in self._INTERNAL_CONTEXTS:
            return True
        if str(_bound_session_value("HERMES_AGENT_CONTEXT") or "").strip().lower() in self._INTERNAL_CONTEXTS:
            return True
        return False

    def _gate(self, session_id=None, *, offering_tools=False):
        """The entry point of this turn, or None: only the bound Telegram DM and the interactive CLI pass.

        Hermes builds the tool list when the agent is created, before the CLI writes its session row, so offering the
        tools accepts a missing row. Every tool call still needs the full gate and an admitted turn.
        """
        config = self._valise_config
        session = session_id or getattr(self, "_session_id", "")
        if not self._mode() or not session or is_delegated_child_process_context() or self._is_internal_fork():
            return None
        if _bound_session_value("HERMES_CRON_SESSION"):
            return None
        if bound_session_key():
            owner = config.get("telegram") or {}
            chat, user = str(owner.get("chat_id") or ""), str(owner.get("user_id") or "")
            if (
                not chat.isdecimal() or not user.isdecimal() or _bound("ID") != session
                or _bound("PLATFORM") != "telegram" or _bound("CHAT_TYPE") != "dm" or _bound("THREAD_ID") != ""
                or not _bound("MESSAGE_ID") or _bound("CHAT_ID") != chat
                or _bound("USER_ID") != user or _bound("ACTOR_ID") != user
            ):
                return None
            return _Gate(f"telegram:{chat}:{user}", str(_bound("MESSAGE_ID")))
        # No gateway binding: only an interactive CLI session (stable Hermes behaviour: the CLI creates its session
        # row with source HERMES_SESSION_SOURCE or "cli"; integrations, kanban and tools set another source).
        if config.get("cli") is not True or os.environ.get("HERMES_SESSION_SOURCE", "cli") != "cli":
            return None
        db = getattr(self, "_session_db", None)
        try:
            row = db.get_session(session) if db is not None else None
        except Exception as error:
            logger.warning("ValiseMemo session lookup unavailable (%s)", type(error).__name__)
            row = None
        if (not row and not offering_tools) or (row and row.get("source") != "cli"):
            return None
        return _Gate("cli", "")

    def _host_session(self, gate):
        return f"{gate.entry}:{self._valise_root or self._session_id}"

    def _call(self, method, params, timeout=5.0):
        daemon = _daemon(self._valise_config)
        if daemon is None:
            raise ServiceDown("node")
        return daemon.call(method, params, timeout)

    def _open(self, gate, *, suppress_care=False):
        params = {
            "agent": AGENT, "host_session_id": self._host_session(gate), "entry": gate.entry,
            "entries": _entries(self._valise_config), "mode": self._mode(),
        }
        if suppress_care:
            params["suppress_care"] = True
        result = self._call("session.open", params)
        return result["session_id"], result.get("context") or ""

    def _fail(self, where, error):
        if isinstance(error, ServiceError) and error.name in {"EntryMismatch", "EntryNotBound"}:
            _warn_once("entries", "ValiseMemo is off for this entry (%s): run `valise hermes bind` to rebind the store", error.name)
        elif isinstance(error, ServiceDown):
            _warn_once("down", "ValiseMemo memory is unavailable: the memory service is not reachable (%s)", error)
        else:
            logger.warning("ValiseMemo %s unavailable (%s)", where, type(error).__name__)

    # ---- session lifecycle ----

    def bind_session_state(self, session_db=None, session_id=""):
        if session_id != getattr(self, "_session_id", ""):
            self._valise_turn = None
            self._valise_root = ""
        super().bind_session_state(session_db, session_id)

    def on_session_start(self, session_id, **kwargs):
        previous = self._valise_root or kwargs.get("old_session_id")
        active = self._valise_turn
        super().on_session_start(session_id, **kwargs)
        if kwargs.get("boundary_reason") == "compression":
            # Hermes compaction starts a child session; memory keeps the root, so it stays one host session.
            self._valise_root = previous or session_id
            self._valise_turn = active
        if not self._valise_root:
            self._valise_root = session_id
            lineage = getattr(self._session_db, "_resume_lineage_ids", None)
            if callable(lineage):
                self._valise_root = next(iter(lineage(session_id)), session_id)

    def on_session_reset(self):
        super().on_session_reset()
        self._valise_turn = None

    # ---- turns ----

    @staticmethod
    def _canonical_user(incoming, platform):
        # Only the row that carries the bound platform message id is this turn's message. A row merged by conversation
        # repair may hold several messages under an older id; it is skipped rather than split (HERMES-V2 no longer
        # reads Hermes' private SessionDB helpers, which are not stable API).
        return incoming if _platform_id(incoming) == platform else None

    def _user_turn(self, gate, incoming, budget):
        if gate.message_id:
            incoming = self._canonical_user(incoming, gate.message_id)
        uid = incoming and message_uid_or_none(incoming)
        if not uid or _synthetic(incoming):
            return None
        host_id = f"{gate.entry}:{gate.message_id or uid}"
        handle, _ = self._open(gate)
        result = self._call("turn.user", {
            "session_id": handle, "text": typed_ask_text(incoming) or _text(incoming.get("content")),
            "host_message_id": host_id, "capture_only": self._mode() == "shadow",
            "occasion": _occasion(gate),
            "context_tokens": max(0, int(getattr(self, "last_prompt_tokens", 0) or 0)),
            "context_window": max(0, int(budget or 0)),
        }, timeout=10.0)
        active = self._valise_turn
        if not active or active.host_id != host_id:
            active = self._valise_turn = _ActiveTurn(uid, host_id, gate, handle)
        return active, result

    def select_context(self, request_messages, *, conversation_messages=None, incoming_message=None, budget_tokens=0):
        gate = self._gate()
        if not gate or not conversation_messages or not incoming_message or incoming_message.get("role") != "user":
            return None
        identity = message_uid_or_none(incoming_message)
        index = next((i for i, message in enumerate(conversation_messages)
                      if identity and message_uid_or_none(message) == identity), None)
        request_index = None if index is None else len(request_messages) - (len(conversation_messages) - index)
        if request_index is None or request_index < 0 or request_messages[request_index].get("role") != "user":
            return None
        try:
            turn = self._user_turn(gate, conversation_messages[index], budget_tokens)
            if not turn or self._mode() != "active":
                return None
            active, result = turn
            # The profile of the logical session this turn landed in (a rollover freezes a new one).
            _, profile = self._open(gate, suppress_care=bool(result.get("suppress_care")))
            masks = self._call("history.masks", {"session_id": active.handle})
        except Exception as error:
            self._fail("request memory", error)
            return None
        block = result.get("context") or ""
        active.injected = bool(result.get("injection_id"))
        if not block and not profile:
            return None
        if active.temporary and block:
            temporary = "\n".join(f"- {entry}" for entry in active.temporary)
            block = block.replace("</memory>", f"<temporary-override>\n{temporary}\n</temporary-override>\n</memory>")
        selected = list(request_messages)
        erased = set(masks.get("erased") or [])
        erased_texts = [_text(message.get("content")) for message in conversation_messages[:index]
                        if self._host_id(gate, message) in erased]
        spans = sorted({span for span in [*(masks.get("spans") or []), *erased_texts] if span}, key=len, reverse=True)
        selected[:request_index] = _mask_history(selected[:request_index], spans)
        for i in range(request_index + 1, len(selected)):
            message = selected[i]
            if message.get("role") == "tool" and isinstance(message.get("content"), str):
                try:
                    receipt = json.loads(message["content"])
                except ValueError:
                    continue
                if isinstance(receipt, dict) and receipt.get(_RECEIPT) in active.receipts:
                    selected[i] = {**message, "content": active.receipts[receipt[_RECEIPT]]}
        if block:
            target = selected[request_index]
            content = target.get("content")
            content = [*content, {"type": "text", "text": block}] if isinstance(content, list) else f"{_text(content)}\n\n{block}"
            selected[request_index] = {**target, "content": content}
        system = "\n\n".join(part for part in (profile, _MEMORY_ACTIONS) if part)
        if selected[0].get("role") == "system" and isinstance(selected[0].get("content"), str):
            selected[0] = {**selected[0], "content": selected[0]["content"] + "\n\n" + system}
        else:
            selected.insert(0, {"role": "system", "content": system})
        return selected

    @staticmethod
    def _host_id(gate, message):
        if message.get("role") == "user" and gate.message_id:
            platform = _platform_id(message)
            return f"{gate.entry}:{platform}" if platform else None
        uid = message_uid_or_none(message)
        return f"{gate.entry}:{uid}" if uid else None

    def _capture_after(self, messages):
        """Records the reply and tool results that followed the active user message (new rows only)."""
        active = self._valise_turn
        if not active:
            return
        index = next((i for i, message in enumerate(messages)
                      if message.get("role") == "user" and (
                          message_uid_or_none(message) == active.uid
                          or active.uid in (message.get(ABSORBED_MESSAGE_UIDS) or ())
                          or (active.gate.message_id and _platform_id(message) == active.gate.message_id)
                      )), None)
        if index is None:
            return
        end = next((i for i in range(index + 1, len(messages)) if messages[i].get("role") == "user"), len(messages))
        texts, events, ids = [], [], []
        for message in messages[index + 1:end]:
            uid = message_uid_or_none(message)
            role = message.get("role")
            if not uid or uid in active.captured or role not in {"assistant", "tool"} or _synthetic(message):
                continue
            ids.append(uid)
            if role == "assistant":
                text = _text(message.get("content"))
                if text.strip():
                    texts.append(text)
            else:
                name = str(message.get("tool_name") or "unknown").strip().split(" ")[0] or "unknown"
                output = "Memory tool result provided for the current request." if name in TOOL_SCHEMAS else _text(message.get("content"))
                events.append({"name": name, "output": output[:4000]})
        if not ids:
            return
        self._call("turn.assistant", {
            "session_id": active.handle, "text": "\n\n".join(texts), "tool_events": events,
            "host_message_ids": [f"{active.gate.entry}:{uid}" for uid in ids],
        })
        active.captured.update(ids)

    def _observe(self, messages, *, compaction=False, close=False):
        gate = self._gate()
        if not gate:
            return
        try:
            self._capture_after(messages)
            if compaction:
                self._call("compile.kick", {})
            if close:
                handle, _ = self._open(gate)
                self._call("session.close", {"session_id": handle, "reason": "host_end"})
        except Exception as error:
            self._fail("transcript capture", error)
        if not compaction:
            self._valise_turn = None

    def on_turn_complete(self, messages, usage=None, **kwargs):
        self._observe(messages)

    def on_session_end(self, session_id, messages):
        if self._session_id == session_id:
            self._observe(messages, close=True)
        super().on_session_end(session_id, messages)

    def compress(self, messages, current_tokens=None, focus_topic=None, force=False, memory_context=""):
        self._observe(messages, compaction=True)
        return super().compress(messages, current_tokens=current_tokens, focus_topic=focus_topic,
                                force=force, memory_context=memory_context)

    def prune_tool_results_only(self, messages, current_tokens=None):
        if self.would_proactively_prune(current_tokens):
            self._observe(messages, compaction=True)
        return super().prune_tool_results_only(messages, current_tokens=current_tokens)

    def _micro_compact(self, messages, *, turn_session_id=None):
        self._observe(messages, compaction=True)
        return super()._micro_compact(messages, turn_session_id=turn_session_id)

    # ---- tools ----

    def get_tool_schemas(self):
        if self._mode() == "active" and self._gate(offering_tools=True):
            return deepcopy(list(TOOL_SCHEMAS.values()))
        return []

    def _calendar_observation(self, messages):
        tool_name = self._valise_config.get("calendar_read_tool")
        if not isinstance(tool_name, str) or tool_name in TOOL_SCHEMAS or not messages:
            return None
        for message in reversed(messages):
            if message.get("role") == "user":
                return None
            if message.get("role") != "tool" or message.get("tool_name") != tool_name:
                continue
            content = message.get("content")
            if not isinstance(content, str) or not message.get("tool_call_id") or len(content) > 64_000:
                return None
            try:
                observation = json.loads(content)
            except ValueError:
                return None
            if isinstance(observation, dict) and isinstance(observation.get("events"), list) and len(observation["events"]) <= 200:
                return {"events": observation["events"], "complete": observation.get("complete") is True}
            return None
        return None

    def handle_tool_call(self, name, args, **kwargs):
        active = self._valise_turn
        gate = self._gate()
        if (not gate or not active or not active.injected or self._mode() != "active" or name not in TOOL_SCHEMAS
                or gate.entry != active.gate.entry or gate.message_id != active.gate.message_id):
            return json.dumps({"status": "denied"})
        try:
            result = self._call("turn.control", {
                "session_id": active.handle, "name": name, "args": args,
                "calendar": self._calendar_observation(kwargs.get("messages")) if name == "schedule" else None,
                "occasion": _occasion(active.gate),
            }, timeout=10.0)
        except Exception as error:
            self._fail("control", error)
            return json.dumps({"status": "unavailable"})
        if isinstance(result, dict) and result.get("status") == "forgotten":
            active.receipts.clear()
            active.temporary.clear()
        if isinstance(result, dict) and result.get("status") == "temporary":
            directive = result["directive"]
            note = directive["text"]
            if directive.get("condition"):
                note += " | if: " + directive["condition"]
            # Encode angle brackets in user text before putting it inside the tagged block.
            active.temporary.append(" ".join(note.split()).replace("<", "&lt;"))
        receipt = secrets.token_hex(12)
        active.receipts[receipt] = json.dumps(result, ensure_ascii=False)
        return json.dumps({_RECEIPT: receipt})


def register(ctx):
    ctx.register_context_engine(ValiseMemoContextEngine())

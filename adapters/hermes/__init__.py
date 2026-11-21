"""ValiseMemo's Hermes ContextEngine. The host still owns transcript and compaction."""

from __future__ import annotations

import atexit
from copy import deepcopy
from dataclasses import dataclass, field
import json
import logging
import os
from pathlib import Path
import re
import secrets
import select
import shutil
import subprocess
import threading
from types import SimpleNamespace
from urllib.parse import urlsplit

from agent.context_compressor import ContextCompressor
from agent.delegation_context import is_delegated_child_process_context
from agent.message_metadata import (
    ABSORBED_MESSAGE_UIDS, INFLIGHT_TASK_RESTATEMENT, TOOL_CALL_UID, TOOL_CALL_UIDS,
    message_uid_or_none, typed_ask_text, withheld_prompt_text,
)
from gateway.session_context import _bound_session_value, bound_session_key
from hermes_cli.config import load_config_readonly
from hermes_constants import get_hermes_home
from hermes_time import get_timezone

from .tools import TOOL_SCHEMAS

logger = logging.getLogger(__name__)
PLUGIN_NAME = "valisememo"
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
    "when the user explicitly authorizes the calendar edit and exactly one event matches."
)


def _bound(field):
    return _bound_session_value("HERMES_SESSION_" + field)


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
    )


def _project(message, *, current=False):
    uid = message_uid_or_none(message)
    role = message.get("role")
    if not uid or role not in {"user", "assistant", "tool"} or _synthetic(message):
        return None
    if role == "user" and (not _platform_id(message) or (not current and message.get(ABSORBED_MESSAGE_UIDS))):
        # A merged historical row cannot prove the original text of each constituent.
        return None
    if message.get("data_use") or (message.get("display_metadata") or {}).get("data_use"):
        return None
    text = (typed_ask_text(message) or _text(message.get("content"))) if role == "user" else _text(message.get("content"))
    result = {"uid": uid, "role": role, "text": text, "ts": int(message.get("timestamp") or 0)}
    if role == "user":
        result["platformId"] = _platform_id(message)
    elif role == "assistant":
        call_uids = message.get(TOOL_CALL_UIDS) or {}
        calls = []
        for call in message.get("tool_calls") or []:
            function = call.get("function") or {}
            calls.append({
                "name": function.get("name"), "arguments": function.get("arguments"),
                "uid": call_uids.get(call.get("id")),
            })
        result["toolCalls"] = calls
    elif role == "tool":
        result["toolName"] = str(message.get("tool_name") or "unknown").strip().split(" ")[0] or "unknown"
        result["toolOccurrence"] = message.get(TOOL_CALL_UID)
        if result["toolName"] in TOOL_SCHEMAS:
            result["text"] = "Memory tool result provided for the current request."
    return result


class _Worker:
    def __init__(self, node, config, compile_route):
        self.node = node
        self.config = config
        self.compile_route = compile_route
        self.lock = threading.RLock()
        self.process = None
        self.counter = 0
        self.schedule_lock = threading.Lock()
        self.timer = None
        self.running = False
        self.reschedule = False
        self.force_batch = False
        self.timer_serial = 0
        self.retry_attempt = 0
        self.started = False
        self.stopped = False

    def _exchange(self, op, params):
        process = self.process
        self.counter += 1
        sequence = self.counter
        process.stdin.write(json.dumps({"id": sequence, "op": op, "input": params}) + "\n")
        process.stdin.flush()
        if not select.select([process.stdout], [], [], 20)[0]:
            raise TimeoutError("Local memory worker did not respond")
        line = process.stdout.readline()
        if not line:
            raise BrokenPipeError("Local memory worker closed")
        output = json.loads(line)
        if output.get("id") != sequence:
            raise RuntimeError("Local memory worker response did not match")
        if "error" in output:
            raise _WorkerError(output["error"])
        return output["result"]

    def call(self, op, **params):
        with self.lock:
            try:
                if self.process is None or self.process.poll() is not None:
                    self.close()
                    entry = Path(__file__).resolve().with_name("worker.ts")
                    self.process = subprocess.Popen(
                        [self.node, "--experimental-sqlite", "--no-warnings", str(entry)],
                        stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                        text=True, encoding="utf-8", env={"PATH": os.defpath},
                    )
                    self._exchange("init", self.config)
                return self._exchange(op, params)
            except (OSError, ValueError, RuntimeError):
                self.close()
                raise

    def close(self):
        with self.lock:
            process, self.process = self.process, None
            if process is not None:
                if process.stdin:
                    process.stdin.close()
                try:
                    process.wait(timeout=1)
                except subprocess.TimeoutExpired:
                    process.kill()
                    process.wait(timeout=1)
                if process.stdout:
                    process.stdout.close()

    def shutdown(self):
        with self.schedule_lock:
            self.stopped = True
            if self.timer is not None:
                self.timer.cancel()
                self.timer = None
        self.close()

    def _arm(self, delay):
        if self.timer is not None:
            self.timer.cancel()
        self.timer_serial += 1
        self.timer = threading.Timer(delay, self._compile, args=(self.timer_serial,))
        self.timer.daemon = True
        self.timer.start()

    def startup(self):
        with self.schedule_lock:
            if self.started or self.stopped:
                return
            self.started = True
        self.schedule(force=True)

    def schedule(self, *, force=False):
        if not self.compile_route:
            return
        with self.schedule_lock:
            if self.stopped:
                return
            self.force_batch |= force
            if self.running:
                self.reschedule = True
                return
            if self.timer is None or not self.retry_attempt:
                self._arm(self.compile_route["delay"])

    def defer(self):
        with self.schedule_lock:
            if self.timer is not None and not self.retry_attempt:
                self.timer_serial += 1
                self.timer.cancel()
                self.timer = None

    def _compile(self, serial):
        with self.schedule_lock:
            if self.stopped or serial != self.timer_serial:
                return
            self.running = True
            self.timer = None
            force, self.force_batch = self.force_batch, False
            attempt = self.retry_attempt + 1
        advance = False
        error = None
        try:
            request = self.call("prepare", force=force)
            advance = bool(request and request.get("advance"))
            if request and not advance:
                self._record_compile_state("running", attempt)
                self.call("apply", reply=_compile_json(self.compile_route, request))
                advance = True
            if not request:
                self._record_compile_state("idle", 0)
        except Exception as exc:
            error = type(exc).__name__
            if isinstance(exc, _WorkerError):
                error = str(exc) if str(exc).isidentifier() else error
        finally:
            retry = bool(error and attempt < self.compile_route["attempts"])
            if error:
                state = "retrying" if retry else "failed"
                self._record_compile_state(state, attempt, error)
                logger.warning("ValiseMemo batch %s after attempt %d (%s)", state, attempt, error)
            with self.schedule_lock:
                self.running = False
                reschedule, self.reschedule = self.reschedule, False
                self.retry_attempt = attempt if retry else 0
                if not self.stopped and retry:
                    self.force_batch |= force
                    self._arm(min(60, self.compile_route["retry_delay"] * 2 ** (attempt - 1)))
                elif not self.stopped and not error and (advance or reschedule):
                    self.force_batch |= advance
                    self._arm(self.compile_route["delay"] if reschedule else 0)

    def _record_compile_state(self, state, attempts, error=None):
        try:
            self.call("compile_state", state=state, attempts=attempts, error=error)
        except Exception:
            logger.debug("ValiseMemo could not persist compile readiness")


class _WorkerError(Exception):
    pass


def _compile_json(route, request):
    import httpx
    from openai import OpenAI

    # Use Hermes' installed provider SDK with a pinned route for this one call.
    # No default provider, automatic retries, proxies or redirects can receive batch text.
    with httpx.Client(trust_env=False, follow_redirects=False, timeout=route["timeout"]) as http:
        with OpenAI(
            api_key=route["key"], base_url=route["base_url"], max_retries=0, http_client=http,
        ) as client:
            response = client.chat.completions.create(
                model=route["model"], reasoning_effort="high",
                response_format={"type": "json_object"},
                messages=[
                    {"role": "system", "content": request["system"]},
                    {"role": "user", "content": request["user"]},
                ],
            )
            choice = response.choices[0]
            if choice.finish_reason != "stop" or not choice.message.content:
                raise ValueError("Incomplete batch response")
            return json.loads(choice.message.content)


def _compile_route(config):
    from agent.secret_scope import UnscopedSecretError, get_secret_str

    route = config.get("compile") or {}
    parsed = urlsplit(str(route.get("base_url") or ""))
    if parsed.username or parsed.password or parsed.query or parsed.fragment:
        return None
    loopback = parsed.hostname in {"127.0.0.1", "::1", "localhost"}
    if not parsed.hostname or not (parsed.scheme == "https" or (loopback and parsed.scheme == "http")):
        return None
    model = route.get("model")
    key_name = route.get("api_key_env")
    if isinstance(key_name, str) and re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", key_name):
        try:
            api_key = get_secret_str(key_name).strip()
        except UnscopedSecretError:
            return None
    else:
        api_key = ""
    if not isinstance(model, str) or not model.strip() or not api_key:
        return None
    return {
        "base_url": route["base_url"], "model": model, "key": api_key,
        "location": "local" if loopback else "cloud",
        "timeout": max(1, min(600, float(route.get("timeout_seconds", 120)))),
        "delay": max(0, float(route.get("delay_seconds", 30))),
        "attempts": max(1, min(6, int(route.get("retry_attempts", 3)))),
        "retry_delay": max(0.05, min(60, float(route.get("retry_delay_seconds", 5)))),
    }


_WORKERS = {}
_WORKERS_LOCK = threading.Lock()


def _shared_worker(config, *, existing_only=False):
    home = get_hermes_home().resolve()
    owner = config.get("telegram") or {}
    chat = str(owner.get("chat_id") or "")
    user = str(owner.get("user_id") or "")
    mode = config.get("mode")
    if mode not in {"active", "shadow"} or not chat.isdecimal() or not user.isdecimal():
        return None
    database_name = config.get("database", "valisememo.sqlite")
    if not isinstance(database_name, str) or not database_name or Path(database_name).name != database_name:
        return None
    database = home / database_name
    if database.is_symlink() or not database.suffix == ".sqlite":
        return None
    if existing_only and not database.is_file():
        return None
    node = shutil.which(str(config.get("node", "node")))
    if not node:
        return None
    route = _compile_route(config) if mode == "active" else None
    worker_config = {
        "database": str(database), "owner": f"telegram:{chat}:{user}", "mode": mode,
        "embeddingsUrl": config.get("embeddings_url"), "sqliteVecPath": config.get("sqlite_vec_path"),
        "compileLocation": route["location"] if route else "cloud",
        "compileEnabled": bool(route),
        "compileMinTurns": max(1, int(config.get("compile_min_turns", 2))),
        "modelLocation": "local" if config.get("foreground_model_location") == "local" else "cloud",
        "timezone": getattr(get_timezone(), "key", None) or config.get("timezone"),
        "rollover": config.get("rollover"),
    }
    with _WORKERS_LOCK:
        worker = _WORKERS.get(database)
        if not worker:
            worker = _Worker(node, worker_config, route)
            _WORKERS[database] = worker
            atexit.register(worker.shutdown)
        if worker.config != worker_config or worker.compile_route != route:
            # A configuration change requires a fresh host process.
            return None
        return worker


@dataclass
class _ActiveTurn:
    uid: str
    platform_id: str
    injection: str | None = None
    closed_session: bool = False
    sent: bool = False
    sent_profile: tuple = ()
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
        self._valise_route = None
        self._valise_turn = None
        self._valise_lexical_logged = False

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

    def _worker(self, *, session_id=None):
        config = self._valise_config
        owner = config.get("telegram") or {}
        route = bound_session_key()
        session = session_id or getattr(self, "_session_id", "")
        if not route or not session or _bound("ID") != session or is_delegated_child_process_context():
            return None
        if (
            _bound("PLATFORM") != "telegram" or _bound("CHAT_TYPE") != "dm"
            or _bound("THREAD_ID") != "" or _bound_session_value("HERMES_CRON_SESSION") != ""
            or not _bound("MESSAGE_ID")
            or _bound("CHAT_ID") != str(owner.get("chat_id") or "")
            or _bound("USER_ID") != str(owner.get("user_id") or "")
            or _bound("ACTOR_ID") != str(owner.get("user_id") or "")
        ):
            return None
        if self._valise_route is not None and route != self._valise_route:
            return None
        self._valise_route = route
        return _shared_worker(config)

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
            self._valise_root = previous or session_id
            self._valise_turn = active
        if not self._valise_root:
            self._valise_root = session_id
            lineage = getattr(self._session_db, "_resume_lineage_ids", None)
            if callable(lineage):
                self._valise_root = next(iter(lineage(session_id)), session_id)
        if kwargs.get("boundary_reason") != "compression":
            worker = _shared_worker(self._valise_config, existing_only=True)
            if worker:
                worker.startup()

    def on_session_reset(self):
        super().on_session_reset()
        self._valise_turn = None

    def _canonical_user(self, incoming, platform):
        # During conversation repair the survivor owns the older uid. Read the actual
        # incoming row by its durable platform id, rather than splitting merged text.
        if self._session_db is not None and (
            incoming.get(ABSORBED_MESSAGE_UIDS) or _platform_id(incoming) == platform
        ):
            db = self._session_db
            db.flush_for_read()
            row = db._read_one(
                """SELECT * FROM messages WHERE session_id = ? AND platform_message_id = ?
                   AND role = 'user' ORDER BY id DESC LIMIT 1""", (self._session_id, platform),
            )
            if row:
                return db._row_to_message_dict(row, warn_context="valisememo", summary_flag=True)
        return incoming if _platform_id(incoming) == platform else None

    def _model_location(self, worker):
        loopback = urlsplit(self.base_url).hostname in {"127.0.0.1", "::1", "localhost"}
        return "local" if loopback and worker.config["modelLocation"] == "local" else "cloud"

    def _prepare_turn(self, worker, messages, index, budget):
        if index is None:
            return None
        platform = str(_bound("MESSAGE_ID"))
        incoming = self._canonical_user(messages[index], platform)
        current = _project(incoming, current=True) if incoming else None
        if not current:
            return None
        location = self._model_location(worker)
        active = self._valise_turn
        if active and active.uid == current["uid"]:
            return worker.call("context", anchor=active.uid, platformId=active.platform_id, modelLocation=location)
        worker.defer()
        self._recover_history(worker, messages[:index])
        result = worker.call(
            "turn", host=self._valise_root or self._session_id, current=current,
            contextTokens=max(0, self.last_prompt_tokens), contextWindow=budget,
            modelLocation=location,
        )
        self._valise_turn = _ActiveTurn(
            current["uid"], platform,
            closed_session=bool(result and result.get("batchRecommended")),
        )
        if result and result.get("lexicalOnly") and not self._valise_lexical_logged:
            logger.warning("ValiseMemo is using lexical recall. Local embeddings or sqlite-vec are unavailable.")
            self._valise_lexical_logged = True
        return result

    def _recover_history(self, worker, messages):
        """Recover only tails of turns already admitted by the direct-route gate."""
        turns = []
        for index, message in enumerate(messages):
            if message.get("role") != "user":
                continue
            uid, platform = message_uid_or_none(message), _platform_id(message)
            if uid and platform and not _synthetic(message):
                turns.append((index, {"uid": uid, "platformId": platform}))
            else:
                turns.append((index, None))
        recoverable = {}
        for offset, (index, anchor) in enumerate(turns):
            if not anchor:
                continue
            stop = turns[offset + 1][0] if offset + 1 < len(turns) else len(messages)
            tail = {uid: message for message in messages[index + 1:stop]
                    if (uid := message_uid_or_none(message)) and not _synthetic(message)}
            if tail:
                recoverable[anchor["uid"]] = ({**anchor, "tailUids": list(tail)}, tail)
        if not recoverable:
            return
        anchors = [data[0] for data in recoverable.values()]
        for uid, missing in worker.call("missing", anchors=anchors):
            anchor, messages_by_id = recoverable[uid]
            tail = [row for uid in missing if (row := _project(messages_by_id[uid]))]
            if tail:
                worker.call("capture", host=self._valise_root or self._session_id, messages=tail,
                            anchor=uid, platformId=anchor["platformId"])

    def select_context(self, request_messages, *, conversation_messages=None, incoming_message=None, budget_tokens=0):
        worker = self._worker()
        if not worker or not conversation_messages or not incoming_message or incoming_message.get("role") != "user":
            return None
        identity = message_uid_or_none(incoming_message)
        index = next((i for i, message in enumerate(conversation_messages)
                      if identity and message_uid_or_none(message) == identity), None)
        request_index = None if index is None else len(request_messages) - (len(conversation_messages) - index)
        if request_index is None or request_index < 0 or request_messages[request_index].get("role") != "user":
            return None
        try:
            result = self._prepare_turn(worker, conversation_messages, index, budget_tokens)
            masks = worker.call("history_masks", host=self._valise_root or self._session_id) if result else None
        except Exception as error:
            logger.warning("ValiseMemo request memory unavailable (%s)", type(error).__name__)
            self._valise_turn = None
            return None
        if not result or not result["block"]:
            return None
        active = self._valise_turn
        profile_items = tuple(result["profileItems"])
        if result["injection"] and (not active.sent or active.sent_profile != profile_items):
            try:
                worker.call("sent", anchor=active.uid, platformId=active.platform_id, profileItems=profile_items)
            except Exception:
                return None
            active.sent = True
            active.sent_profile = profile_items
        block = result["block"]
        if active.temporary:
            temporary = "\n".join(f"- {entry}" for entry in active.temporary)
            block = block.replace("</memory>", f"<temporary-override>\n{temporary}\n</temporary-override>\n</memory>")
        selected = list(request_messages)
        erased = set(masks["erased"])
        erased_texts = [_text(message.get("content")) for message in conversation_messages[:index]
                        if message_uid_or_none(message) in erased]
        spans = sorted({span for span in [*masks["spans"], *erased_texts] if span}, key=len, reverse=True)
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
        target = selected[request_index]
        content = target.get("content")
        content = [*content, {"type": "text", "text": block}] if isinstance(content, list) else f"{_text(content)}\n\n{block}"
        selected[request_index] = {**target, "content": content}
        system = result["profile"] + "\n\n" + _MEMORY_ACTIONS
        if selected[0].get("role") == "system" and isinstance(selected[0].get("content"), str):
            selected[0] = {**selected[0], "content": selected[0]["content"] + "\n\n" + system}
        else:
            selected.insert(0, {"role": "system", "content": system})
        active.injection = result["injection"]
        return selected

    def _capture_after(self, worker, messages):
        active = self._valise_turn
        if not active or _bound("MESSAGE_ID") != active.platform_id:
            return
        index = next((i for i, message in enumerate(messages)
                      if message.get("role") == "user" and (
                          message_uid_or_none(message) == active.uid
                          or active.uid in (message.get(ABSORBED_MESSAGE_UIDS) or ())
                          or _platform_id(message) == active.platform_id
                      )), None)
        if index is None:
            return
        end = next((i for i in range(index + 1, len(messages)) if messages[i].get("role") == "user"), len(messages))
        projected = [row for message in messages[index + 1:end] if (row := _project(message))]
        worker.call("capture", host=self._valise_root or self._session_id, messages=projected,
                    anchor=active.uid, platformId=active.platform_id)

    def _observe(self, messages, *, before_compression=False, real_boundary=False, delivered=False):
        worker = self._worker()
        if not worker:
            return
        try:
            if before_compression and self._valise_turn is None:
                platform = str(_bound("MESSAGE_ID"))
                index = next((i for i in range(len(messages) - 1, -1, -1)
                              if messages[i].get("role") == "user" and _platform_id(messages[i]) == platform), None)
                if index is None:
                    self._recover_history(worker, messages)
                else:
                    self._prepare_turn(worker, messages, index, self.context_length)
            self._capture_after(worker, messages)
            active = self._valise_turn
            if delivered and active and active.sent and _bound("MESSAGE_ID") == active.platform_id:
                worker.call("delivered", anchor=active.uid, platformId=active.platform_id)
        except Exception as error:
            logger.warning("ValiseMemo transcript capture unavailable (%s)", type(error).__name__)
        if not before_compression:
            active = self._valise_turn
            self._valise_turn = None
            worker.schedule(force=real_boundary or bool(active and active.closed_session))

    def on_turn_complete(self, messages, usage=None, **kwargs):
        self._observe(messages, delivered=bool(usage) and not kwargs.get("failed") and not kwargs.get("interrupted"))

    def on_session_end(self, session_id, messages):
        if self._session_id == session_id:
            self._observe(messages, real_boundary=True)
        super().on_session_end(session_id, messages)

    def compress(self, messages, current_tokens=None, focus_topic=None, force=False, memory_context=""):
        self._observe(messages, before_compression=True)
        return super().compress(messages, current_tokens=current_tokens, focus_topic=focus_topic,
                                force=force, memory_context=memory_context)

    def prune_tool_results_only(self, messages, current_tokens=None):
        if self.would_proactively_prune(current_tokens):
            self._observe(messages, before_compression=True)
        return super().prune_tool_results_only(messages, current_tokens=current_tokens)

    def _micro_compact(self, messages, *, turn_session_id=None):
        self._observe(messages, before_compression=True)
        return super()._micro_compact(messages, turn_session_id=turn_session_id)

    def get_tool_schemas(self):
        if self._valise_config.get("mode") == "active" and self._worker():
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
        worker = self._worker()
        if not worker or not active or not active.injection or _bound("MESSAGE_ID") != active.platform_id or name not in TOOL_SCHEMAS:
            return json.dumps({"status": "denied"})
        location = self._model_location(worker)
        try:
            result = worker.call(
                "control", anchor=active.uid, platformId=active.platform_id, name=name,
                args=args, modelLocation=location,
                calendar=self._calendar_observation(kwargs.get("messages")) if name == "schedule" else None,
            )
        except Exception as error:
            logger.warning("ValiseMemo control unavailable (%s)", type(error).__name__)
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

"""Minimal stand-ins for the Hermes modules the plugin imports, so the plugin runs under stdlib unittest.

Only the surface the plugin touches is modelled. The real host is exercised by verify_installed.py.
"""

import sys
import types

STATE = {"config": {}, "home": None, "bound": {}, "child": False, "secrets": {}}


def _module(name, **attrs):
    module = types.ModuleType(name)
    module.__dict__.update(attrs)
    sys.modules[name] = module
    return module


class ContextCompressor:
    def __init__(self, *args, **kwargs):
        pass

    def update_model(self, *args, **kwargs):
        pass

    def bind_session_state(self, session_db=None, session_id=""):
        self._session_db = session_db
        self._session_id = session_id

    def on_session_start(self, session_id, **kwargs):
        self._session_id = session_id

    def on_session_reset(self):
        pass

    def on_session_end(self, session_id, messages):
        pass

    def compress(self, messages, **kwargs):
        return messages

    def would_proactively_prune(self, tokens):
        return True

    def prune_tool_results_only(self, messages, current_tokens=None):
        return messages

    def _micro_compact(self, messages, *, turn_session_id=None):
        return messages


class UnscopedSecretError(Exception):
    pass


def _secret(name):
    if name not in STATE["secrets"]:
        raise UnscopedSecretError(name)
    return STATE["secrets"][name]


def install():
    from pathlib import Path
    _module("agent")
    _module("agent.context_compressor", ContextCompressor=ContextCompressor)
    _module("agent.delegation_context", is_delegated_child_process_context=lambda: STATE["child"])
    _module(
        "agent.message_metadata",
        ABSORBED_MESSAGE_UIDS="absorbed_message_uids", INFLIGHT_TASK_RESTATEMENT="inflight_task_restatement",
        message_uid_or_none=lambda message: message.get("message_uid"),
        typed_ask_text=lambda message: None, withheld_prompt_text=lambda message: None,
    )
    _module("agent.secret_scope", UnscopedSecretError=UnscopedSecretError, get_secret_str=_secret)
    _module("gateway")
    _module(
        "gateway.session_context",
        _bound_session_value=lambda name: STATE["bound"].get(name, ""),
        bound_session_key=lambda: STATE["bound"].get("KEY", ""),
    )
    _module("hermes_cli")
    _module("hermes_cli.config", load_config_readonly=lambda: STATE["config"])
    _module("hermes_constants", get_hermes_home=lambda: Path(STATE["home"]))


def telegram(session, message_id, *, chat="111", user="222", actor=None, chat_type="dm", thread="", cron=""):
    """Binds the gateway context the way Hermes does for one inbound Telegram message."""
    STATE["bound"] = {
        "KEY": f"agent:main:telegram:{chat_type}:{chat}", "HERMES_SESSION_ID": session,
        "HERMES_SESSION_PLATFORM": "telegram", "HERMES_SESSION_CHAT_TYPE": chat_type, "HERMES_SESSION_CHAT_ID": chat,
        "HERMES_SESSION_USER_ID": user, "HERMES_SESSION_ACTOR_ID": actor or user, "HERMES_SESSION_THREAD_ID": thread,
        "HERMES_SESSION_MESSAGE_ID": str(message_id), "HERMES_CRON_SESSION": cron,
    }


def cli():
    """The interactive CLI binds no gateway context."""
    STATE["bound"] = {}


class SessionDB:
    """Hermes' session DB: only `get_session` (the CLI row's source) is read for gating."""

    def __init__(self, sources):
        self.sources = sources

    def get_session(self, session_id):
        source = self.sources.get(session_id)
        return {"id": session_id, "source": source} if source else None

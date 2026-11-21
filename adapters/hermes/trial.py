"""Prepare, inspect, or verify an isolated Hermes trial."""

from __future__ import annotations

import argparse
from contextlib import closing
from http.client import HTTPConnection, HTTPException
import json
import os
from pathlib import Path
import re
import shutil
import sqlite3
import subprocess
import sys
from urllib.parse import urlsplit

HERE = Path(__file__).resolve().parent
TEMPLATE = HERE / "profile-overlay.yaml"


def initialize_profile(profile):
    if profile.is_symlink() or (profile.exists() and (not profile.is_dir() or any(profile.iterdir()))):
        raise ValueError("Choose an empty trial profile directory")
    profile.mkdir(mode=0o700, parents=True, exist_ok=True)
    plugins = profile / "plugins"
    plugins.mkdir(mode=0o700)
    (plugins / "valisememo").symlink_to(HERE, target_is_directory=True)
    with open(profile / "config.yaml", "x", encoding="utf-8", opener=_owner_file) as output:
        output.write(TEMPLATE.read_text(encoding="utf-8"))
    return profile / "config.yaml"


def _owner_file(path, flags):
    return os.open(path, flags, 0o600)


def _loopback_embedding(value):
    try:
        parsed = urlsplit(value)
        if (
            parsed.scheme != "http" or parsed.hostname not in {"127.0.0.1", "::1"}
            or parsed.path != "/v1/embeddings" or parsed.username or parsed.password
            or parsed.fragment or parsed.query
        ):
            return None
        return parsed.hostname, parsed.port or 80
    except (TypeError, ValueError):
        return None


def _node_available(path):
    node = shutil.which(str(path or "node"))
    if not node:
        return False
    try:
        answer = subprocess.run([node, "--version"], capture_output=True, text=True, timeout=3, check=True)
    except (OSError, subprocess.SubprocessError):
        return False
    version = re.fullmatch(r"v(\d+)\.\d+\.\d+(?:[-+][^\s]+)?", answer.stdout.strip())
    return node if version and int(version.group(1)) >= 24 else None


def _vector_available(node, path):
    program = """import {DatabaseSync} from 'node:sqlite';
const db = new DatabaseSync(':memory:', {allowExtension: true});
db.loadExtension(process.argv[1]);
if (db.prepare('SELECT vec_version() AS version').get().version !== 'v0.1.9') process.exit(1);
db.exec('CREATE VIRTUAL TABLE vectors USING vec0(embedding float[1024] distance_metric=cosine)');
db.close();"""
    try:
        subprocess.run(
            [node, "--no-warnings", "--input-type=module", "-e", program, path],
            capture_output=True, timeout=3, check=True,
        )
        return True
    except (OSError, subprocess.SubprocessError):
        return False


def _embedding_available(endpoint):
    model = "Qwen3-Embedding-0.6B"
    try:
        with closing(HTTPConnection(*endpoint, timeout=2)) as conn:
            conn.request("POST", "/v1/embeddings", json.dumps({
                "model": model, "input": ["ValiseMemo readiness check."], "encoding_format": "float",
            }), {"Content-Type": "application/json"})
            response = conn.getresponse()
            if response.status != 200:
                return False
            payload = json.loads(response.read(1_000_000))
            return payload.get("model") == model and len(payload["data"][0]["embedding"]) == 1024
    except (OSError, HTTPException, TypeError, ValueError, KeyError, IndexError):
        return False


def _compile_key_available(profile, name):
    from dotenv import dotenv_values

    if not isinstance(name, str) or not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", name):
        return False
    env_file = profile / ".env"
    values = dotenv_values(env_file, encoding="utf-8-sig") if env_file.is_file() and not env_file.is_symlink() else {}
    value = values.get(name, os.environ.get(name))
    return bool(value and value.strip() and value.isascii())


def _snapshot(database, expected_owner):
    with closing(sqlite3.connect(database.as_uri() + "?mode=ro", uri=True, timeout=0.5)) as conn:
        flags = dict(conn.execute("SELECT name, value FROM flags WHERE name IN (?, ?, ?, ?, ?)", (
            "hermes_owner", "hermes_compile_state", "hermes_recall_state",
            "hermes_verified_cross_session", "compiled_through_rowid",
        )))
        if flags.get("hermes_owner") != expected_owner:
            raise ValueError("The database does not belong to this trial's configured owner")
        captured = conn.execute("SELECT count(*) FROM records WHERE source = 'user'").fetchone()[0]
        watermark = int(flags.get("compiled_through_rowid", "0"))
        pending = conn.execute("SELECT count(*) FROM records WHERE source = 'user' AND rowid > ?", (watermark,)).fetchone()[0]
        state = json.loads(flags.get("hermes_compile_state", "{}"))
        if not isinstance(state, dict):
            raise ValueError("Invalid compile state")
        return {
            "captured_user_turns": captured, "raw_user_turns_after_watermark": pending,
            "compiled_through_rowid": watermark, "last_compile": state, "last_recall": flags.get("hermes_recall_state"),
            "cross_session_verified": flags.get("hermes_verified_cross_session") == "1",
        }


def profile_status(profile, *, check_endpoint=True):
    import yaml

    problems = []
    try:
        config = yaml.safe_load((profile / "config.yaml").read_text(encoding="utf-8")) or {}
    except (OSError, yaml.YAMLError):
        return {"state": "dependency-failed", "dependencies": ["profile config.yaml is unavailable or invalid"]}
    settings = config.get("valisememo") if isinstance(config, dict) else None
    if not isinstance(settings, dict):
        return {"state": "dependency-failed", "dependencies": ["valisememo profile settings are missing"]}

    mode = settings.get("mode")
    telegram = settings.get("telegram") or {}
    if not isinstance(telegram, dict):
        telegram = {}
    chat, sender = str(telegram.get("chat_id") or ""), str(telegram.get("user_id") or "")
    if not re.fullmatch(r"[0-9]+", chat) or not re.fullmatch(r"[0-9]+", sender):
        problems.append("the Telegram direct chat and sender IDs are missing or invalid")
    if mode not in {"shadow", "active"}:
        problems.append("trial mode must be shadow or active")
    context = config.get("context") or {}
    plugins = config.get("plugins") or {}
    if not isinstance(context, dict) or context.get("engine") != "valisememo" or not (profile / "plugins" / "valisememo" / "__init__.py").is_file():
        problems.append("the ValiseMemo context engine is not configured or linked")
    if not isinstance(plugins, dict) or plugins.get("isolation", "in_process") != "in_process":
        problems.append("the installed context engine needs in-process plugin execution")
    node = _node_available(settings.get("node"))
    if not node:
        problems.append("Node 24 or newer is unavailable")

    name = settings.get("database", "valisememo.sqlite")
    facts = {"captured_user_turns": 0, "raw_user_turns_after_watermark": 0, "cross_session_verified": False}
    if not isinstance(name, str) or Path(name).name != name or Path(name).suffix != ".sqlite":
        problems.append("the ValiseMemo database must be a local .sqlite filename")
    else:
        database = profile / name
        if database.is_symlink():
            problems.append("the ValiseMemo database must be a regular profile file")
        elif database.exists():
            try:
                facts = _snapshot(database, f"telegram:{chat}:{sender}")
            except (OSError, ValueError, sqlite3.Error):
                problems.append("the ValiseMemo database is unavailable, invalid, or belongs to another owner")

    if mode == "active":
        compile_route = settings.get("compile")
        if not isinstance(compile_route, dict) or not all(compile_route.get(key) for key in ("base_url", "model", "api_key_env")):
            problems.append("an explicit high-reasoning compile route is missing")
        elif not _compile_key_available(profile, compile_route["api_key_env"]):
            problems.append("the compile credential is absent from the shell and the trial profile's .env")
        vector = settings.get("sqlite_vec_path")
        if not isinstance(vector, str) or not Path(vector).is_absolute() or not Path(vector).is_file():
            problems.append("the sqlite-vec extension is unavailable")
        elif node and not _vector_available(node, vector):
            problems.append("Node could not load the pinned sqlite-vec extension")
        endpoint = _loopback_embedding(settings.get("embeddings_url"))
        if endpoint is None:
            problems.append("the local embedding endpoint is missing or invalid")
        elif check_endpoint and not _embedding_available(endpoint):
            problems.append("the local embedding endpoint did not return the pinned demo embedding")
        compile_state = facts.get("last_compile", {}).get("state")
        if compile_state == "failed":
            problems.append("the last compile exhausted its retries")
        if compile_state == "disabled" and compile_route:
            problems.append("the host could not enable the configured compile route")
        if facts.get("last_recall") == "lexical" and not problems:
            problems.append("the last request fell back to lexical recall")

    state = "dependency-failed" if problems else (
        "collecting" if mode == "shadow" else "verified" if facts["cross_session_verified"] else "waiting"
    )
    return {"state": state, "mode": mode, "dependencies": problems, **facts}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("init", help="create a new isolated trial profile").add_argument("profile", type=Path)
    commands.add_parser("status", help="inspect a trial profile without modifying it").add_argument("profile", type=Path)
    verify = commands.add_parser("verify", help="test the installed host with temporary synthetic profiles")
    verify.add_argument("host", type=Path)
    verify.add_argument("--embeddings")
    verify.add_argument("--sqlite-vec")
    args = parser.parse_args()
    if args.command == "verify":
        if bool(args.embeddings) != bool(args.sqlite_vec):
            parser.error("--embeddings and --sqlite-vec go together")
        command = [sys.executable, "-B", str(HERE / "verify_installed.py"), str(args.host.resolve(strict=True))]
        if args.embeddings:
            command += ["--embeddings", args.embeddings, "--sqlite-vec", args.sqlite_vec]
        return subprocess.run(command, check=False).returncode
    profile = args.profile.absolute()
    if args.command == "init":
        try:
            print(initialize_profile(profile))
        except (OSError, ValueError) as error:
            parser.error(str(error))
        return 0
    result = profile_status(profile)
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 1 if result["state"] == "dependency-failed" else 0


if __name__ == "__main__":
    raise SystemExit(main())

"""Prepare, inspect, or verify an isolated Hermes trial (HERMES-V2: thin wrappers over the `valise` command).

  init <profile>      same as `valise hermes init --profile-dir <profile>`
  status <profile>    same as `valise status --db <profile>/valisememo/memory.db` (or --store <path>)
  verify <host>       run verify_installed.py against the installed Hermes source with throwaway profiles
"""

from __future__ import annotations

import argparse
from pathlib import Path
import shutil
import subprocess
import sys
from urllib.parse import unquote, urlsplit

HERE = Path(__file__).resolve().parent


def valise_bin(node="node"):
    """The `valise` entry of the @valisememo/core this plugin resolves (no PATH install needed)."""
    out = subprocess.run(
        [node, "--input-type=module", "-e", "process.stdout.write(import.meta.resolve('@valisememo/core/paths'))"],
        cwd=HERE, capture_output=True, text=True, timeout=15, check=True,
    )
    paths = Path(unquote(urlsplit(out.stdout.strip()).path))
    return paths.parents[2] / "bin" / "valise.mjs"


def valise(args, node="node"):
    node = shutil.which(node) or node
    return subprocess.run([node, "--experimental-sqlite", "--no-warnings", str(valise_bin(node)), *args], check=False).returncode


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("init", help="create a new isolated trial profile").add_argument("profile", type=Path)
    status = commands.add_parser("status", help="show the trial store's state (read-only)")
    status.add_argument("profile", type=Path)
    status.add_argument("--store", type=Path, help="the store path, when config.yaml sets valisememo.store")
    verify = commands.add_parser("verify", help="test the installed host with temporary synthetic profiles")
    verify.add_argument("host", type=Path)
    args = parser.parse_args()
    if args.command == "verify":
        command = [sys.executable, "-B", str(HERE / "verify_installed.py"), str(args.host.resolve(strict=True))]
        return subprocess.run(command, check=False).returncode
    profile = args.profile.absolute()
    if args.command == "init":
        return valise(["hermes", "init", "--profile-dir", str(profile)])
    store = args.store.absolute() if args.store else profile / "valisememo" / "memory.db"
    if not store.is_file():
        print(f"no store yet at {store}: it is created on the first admitted turn", file=sys.stderr)
        return 1
    return valise(["status", "--db", str(store)])


if __name__ == "__main__":
    raise SystemExit(main())

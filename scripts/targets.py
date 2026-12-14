#!/usr/bin/env python3
"""Validate abort-targets.toml and answer the workflow's questions about it. Standard library only.

  targets.py validate                     check the file and the pinned binary
  targets.py resolve <network> <program>  print program_id/multisig/vault_index as KEY=VALUE lines
  targets.py list <network>               print "name program_id multisig vault_index" per target
  targets.py check-buffer <vault>         read `solana account --output json` on stdin; exit 0 only
                                          if it is a loader-v3 buffer holding exactly the abort
                                          binary with <vault> as its authority
  targets.py authority                    read `solana program show --output json` on stdin; print
                                          the upgrade authority ("none" if immutable)

The config path defaults to abort-targets.toml next to this script's parent; override with
ABORT_TARGETS.
"""

from __future__ import annotations

import base64
import hashlib
import json
import os
import re
import sys
import tomllib
from pathlib import Path

NETWORKS = ("devnet", "mainnet")
NAME_RE = re.compile(r"^[a-z0-9][a-z0-9_-]*$")
LOADER_V3 = "BPFLoaderUpgradeab1e11111111111111111111111"
BUFFER_HEADER = 37  # u32 tag (1 = Buffer) + Option<Pubkey>
B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"


class ConfigError(Exception):
    pass


def b58decode(s: str) -> bytes:
    n = 0
    for ch in s:
        i = B58.find(ch)
        if i < 0:
            raise ValueError(f"invalid base58 character {ch!r}")
        n = n * 58 + i
    raw = n.to_bytes((n.bit_length() + 7) // 8, "big") if n else b""
    return b"\0" * (len(s) - len(s.lstrip("1"))) + raw


def b58encode(b: bytes) -> str:
    n = int.from_bytes(b, "big")
    out = ""
    while n:
        n, r = divmod(n, 58)
        out = B58[r] + out
    return "1" * (len(b) - len(b.lstrip(b"\0"))) + out


def pubkey(value: object, where: str) -> str:
    if not isinstance(value, str):
        raise ConfigError(f"{where}: expected a base58 pubkey string")
    try:
        raw = b58decode(value)
    except ValueError as e:
        raise ConfigError(f"{where}: {e}") from None
    if len(raw) != 32 or b58encode(raw) != value:
        raise ConfigError(f"{where}: not a valid 32-byte base58 pubkey")
    return value


def default_path() -> Path:
    return Path(os.environ.get("ABORT_TARGETS") or Path(__file__).resolve().parent.parent / "abort-targets.toml")


def load(path: Path) -> dict:
    """Return {"binary": bytes, "sha256": str, "targets": {network: {name: target}}}."""
    try:
        root = tomllib.loads(path.read_text())
    except tomllib.TOMLDecodeError as e:
        raise ConfigError(f"{path}: {e}") from None
    unknown = set(root) - {"binary", "programs"}
    if unknown:
        raise ConfigError(f"unknown top-level key(s): {', '.join(sorted(unknown))}")

    binary_table = root.get("binary")
    if not isinstance(binary_table, dict) or set(binary_table) != {"path", "sha256"}:
        raise ConfigError("[binary] must have exactly path and sha256")
    binary_path = (path.parent / binary_table["path"]).resolve()
    binary = binary_path.read_bytes()
    pinned = str(binary_table["sha256"]).lower()
    actual = hashlib.sha256(binary).hexdigest()
    if actual != pinned:
        raise ConfigError(f"{binary_path} has sha256 {actual}, config pins {pinned}")

    programs = root.get("programs", {})
    if not isinstance(programs, dict):
        raise ConfigError("[programs] must be a table")
    targets: dict[str, dict[str, dict]] = {n: {} for n in NETWORKS}
    seen: dict[tuple[str, str], str] = {}
    for name, per_network in programs.items():
        where = f"[programs.{name}]"
        if not NAME_RE.match(name):
            raise ConfigError(f"{where}: name must match {NAME_RE.pattern}")
        if not isinstance(per_network, dict) or not per_network:
            raise ConfigError(f"{where}: expected devnet and/or mainnet entries")
        for network, entry in per_network.items():
            w = f"{where}.{network}"
            if network not in NETWORKS:
                raise ConfigError(f"{w}: network must be one of {', '.join(NETWORKS)}")
            if not isinstance(entry, dict) or set(entry) != {"program_id", "multisig", "vault_index"}:
                raise ConfigError(f"{w}: needs exactly program_id, multisig and vault_index")
            vault_index = entry["vault_index"]
            if not isinstance(vault_index, int) or isinstance(vault_index, bool) or not 0 <= vault_index <= 255:
                raise ConfigError(f"{w}.vault_index: expected an integer 0-255")
            program_id = pubkey(entry["program_id"], f"{w}.program_id")
            key = (network, program_id)
            if key in seen:
                raise ConfigError(f"{w}: program {program_id} is also listed as {seen[key]}")
            seen[key] = name
            targets[network][name] = {
                "program_id": program_id,
                "multisig": pubkey(entry["multisig"], f"{w}.multisig"),
                "vault_index": vault_index,
            }
    return {"binary": binary, "sha256": actual, "targets": targets}


def check_buffer(account_json: str, vault: str, binary: bytes) -> list[str]:
    """Problems with a buffer account, given `solana account --output json`; empty if good."""
    account = json.loads(account_json).get("account", {})
    problems = []
    if account.get("owner") != LOADER_V3:
        problems.append(f"owner is {account.get('owner')}, expected {LOADER_V3}")
    data_field = account.get("data")
    if not (isinstance(data_field, list) and len(data_field) == 2 and data_field[1] == "base64"):
        return problems + ["account data is not base64-encoded"]
    data = base64.b64decode(data_field[0])
    if len(data) != BUFFER_HEADER + len(binary):
        problems.append(f"data is {len(data)} bytes, expected {BUFFER_HEADER + len(binary)}")
    if data[:4] != (1).to_bytes(4, "little"):
        problems.append("not a loader-v3 Buffer account")
    if data[4:5] != b"\x01" or b58encode(data[5:37]) != vault:
        authority = b58encode(data[5:37]) if data[4:5] == b"\x01" else "none"
        problems.append(f"authority is {authority}, expected the vault {vault}")
    if data[BUFFER_HEADER:] != binary:
        problems.append("contents differ from the pinned abort binary")
    return problems


def main(argv: list[str]) -> int:
    if not argv:
        print(__doc__, file=sys.stderr)
        return 2
    command, args = argv[0], argv[1:]
    try:
        config = load(default_path())
        if command == "validate" and not args:
            counts = ", ".join(f"{n}: {len(config['targets'][n])}" for n in NETWORKS)
            print(f"ok: binary sha256 {config['sha256']}; targets {counts}")
        elif command == "resolve" and len(args) == 2:
            network, name = args
            if network not in NETWORKS:
                raise ConfigError(f"network must be one of {', '.join(NETWORKS)}")
            target = config["targets"][network].get(name)
            if target is None:
                listed = ", ".join(sorted(config["targets"][network])) or "none"
                raise ConfigError(f'program "{name}" is not listed on {network} (listed: {listed})')
            for key, value in target.items():
                print(f"{key}={value}")
        elif command == "list" and len(args) == 1:
            if args[0] not in NETWORKS:
                raise ConfigError(f"network must be one of {', '.join(NETWORKS)}")
            for name, t in sorted(config["targets"][args[0]].items()):
                print(name, t["program_id"], t["multisig"], t["vault_index"])
        elif command == "check-buffer" and len(args) == 1:
            problems = check_buffer(sys.stdin.read(), pubkey(args[0], "vault"), config["binary"])
            for p in problems:
                print(f"buffer: {p}", file=sys.stderr)
            if problems:
                return 1
            print("ok: buffer holds the abort binary, authority is the vault")
        elif command == "authority" and not args:
            info = json.loads(sys.stdin.read())
            print(info.get("authority") or "none")
        else:
            print(__doc__, file=sys.stderr)
            return 2
    except (ConfigError, OSError, json.JSONDecodeError) as e:
        print(f"error: {e}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))

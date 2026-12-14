"""Tests for targets.py. Run: python3 -m unittest discover -s scripts"""

import base64
import json
import os
import secrets
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import targets  # noqa: E402

REPO = Path(__file__).resolve().parent.parent
BINARY = REPO / "deploy" / "sbpf-asm-abort.so"
SHA = "7df0cd2fe4383dcaf90d7a773cee2d1f64cd708a07248ab8979512e1d3c21754"
SCRIPT = Path(__file__).resolve().parent / "targets.py"


def key() -> str:
    return targets.b58encode(secrets.token_bytes(32))


def write_config(body: str, sha: str = SHA) -> Path:
    path = Path(tempfile.mkdtemp()) / "targets.toml"
    path.write_text(f'[binary]\npath = "{BINARY}"\nsha256 = "{sha}"\n{body}')
    return path


def run(args, config: Path, stdin: str = "") -> subprocess.CompletedProcess:
    env = {**os.environ, "ABORT_TARGETS": str(config)}
    return subprocess.run([sys.executable, str(SCRIPT), *args], input=stdin, capture_output=True, text=True, env=env)


class Base58(unittest.TestCase):
    def test_known_vectors(self):
        self.assertEqual(targets.b58encode(bytes(32)), "11111111111111111111111111111111")
        self.assertEqual(
            targets.b58decode("BPFLoaderUpgradeab1e11111111111111111111111").hex(),
            "02a8f6914e88a1b0e210153ef763ae2b00c2b93d16c124d2c0537a1004800000",
        )

    def test_round_trip(self):
        for _ in range(50):
            raw = secrets.token_bytes(32)
            self.assertEqual(targets.b58decode(targets.b58encode(raw)), raw)


class Config(unittest.TestCase):
    def test_committed_config_loads(self):
        config = targets.load(REPO / "abort-targets.toml")
        self.assertEqual(config["sha256"], SHA)
        self.assertEqual(len(config["binary"]), 136)

    def test_parses_and_resolves(self):
        pid, ms = key(), key()
        path = write_config(
            f'[programs.foo]\ndevnet = {{ program_id = "{pid}", multisig = "{ms}", vault_index = 0 }}\n'
            f'mainnet = {{ program_id = "{key()}", multisig = "{key()}", vault_index = 2 }}\n'
        )
        out = run(["resolve", "devnet", "foo"], path)
        self.assertEqual(out.returncode, 0, out.stderr)
        self.assertEqual(out.stdout, f"program_id={pid}\nmultisig={ms}\nvault_index=0\n")
        listed = run(["list", "mainnet"], path)
        self.assertTrue(listed.stdout.startswith("foo ") and listed.stdout.strip().endswith(" 2"))

    def test_resolve_unknown_program(self):
        out = run(["resolve", "mainnet", "nope"], write_config(""))
        self.assertEqual(out.returncode, 1)
        self.assertIn('"nope" is not listed on mainnet', out.stderr)

    def test_rejects_mistakes(self):
        dup = key()
        entry = lambda **kw: "{ " + ", ".join(f'{k} = {json.dumps(v)}' for k, v in kw.items()) + " }"  # noqa: E731
        good = dict(program_id=key(), multisig=key(), vault_index=0)
        cases = [
            (f"[programs.a]\nmainnet = {entry(program_id=key(), multisig=key())}", "exactly program_id"),
            (f"[programs.a]\nmainnet = {entry(**{**good, 'program_id': 'notbase58!'})}", "invalid base58"),
            (f"[programs.a]\nmainnet = {entry(**{**good, 'multisig': '1111'})}", "32-byte"),
            (f"[programs.a]\nmainnet = {entry(**{**good, 'vault_index': 256})}", "0-255"),
            (f"[programs.a]\nmainnet = {entry(**{**good, 'vault_index': True})}", "0-255"),
            (f"[programs.a]\ntestnet = {entry(**good)}", "network must be one of"),
            (f"[programs.Bad]\nmainnet = {entry(**good)}", "name must match"),
            (f"[programs.a]\nmainnet = {entry(**good, extra=1)}", "exactly program_id"),
            ('[networks.mainnet]\nrpc_url = "https://example.com"\n', "unknown top-level"),
            (
                f"[programs.a]\nmainnet = {entry(**{**good, 'program_id': dup})}\n"
                f"[programs.b]\nmainnet = {entry(**{**good, 'program_id': dup})}",
                "also listed",
            ),
        ]
        for body, message in cases:
            with self.subTest(body=body):
                with self.assertRaises(targets.ConfigError) as ctx:
                    targets.load(write_config(body))
                self.assertIn(message, str(ctx.exception))

    def test_rejects_binary_mismatch(self):
        with self.assertRaisesRegex(targets.ConfigError, "config pins"):
            targets.load(write_config("", sha="0" * 64))


class Buffer(unittest.TestCase):
    binary = BINARY.read_bytes()

    def account(self, data: bytes, owner: str = targets.LOADER_V3) -> str:
        return json.dumps({"account": {"owner": owner, "data": [base64.b64encode(data).decode(), "base64"]}})

    def buffer(self, authority: str | None, content: bytes | None = None) -> bytes:
        head = (1).to_bytes(4, "little")
        head += b"\x01" + targets.b58decode(authority) if authority else b"\x00" + bytes(32)
        return head + (self.binary if content is None else content)

    def test_good_buffer(self):
        vault = key()
        self.assertEqual(targets.check_buffer(self.account(self.buffer(vault)), vault, self.binary), [])

    def test_bad_buffers(self):
        vault = key()
        tampered = bytearray(self.binary)
        tampered[0x7C] ^= 1
        cases = [
            (self.account(self.buffer(key())), "authority is"),
            (self.account(self.buffer(None)), "authority is none"),
            (self.account(self.buffer(vault, bytes(tampered))), "contents differ"),
            (self.account(self.buffer(vault, self.binary + b"\0")), "data is 174 bytes"),
            (self.account(self.buffer(vault), owner=targets.b58encode(bytes(32))), "owner is"),
            (self.account((3).to_bytes(4, "little") + self.buffer(vault)[4:]), "not a loader-v3 Buffer"),
        ]
        for account, message in cases:
            with self.subTest(message=message):
                problems = targets.check_buffer(account, vault, self.binary)
                self.assertTrue(any(message in p for p in problems), problems)

    def test_cli_exit_codes(self):
        vault = key()
        config = write_config("")
        self.assertEqual(run(["check-buffer", vault], config, self.account(self.buffer(vault))).returncode, 0)
        self.assertEqual(run(["check-buffer", vault], config, self.account(self.buffer(key()))).returncode, 1)


if __name__ == "__main__":
    unittest.main()

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Keypair, PublicKey, Transaction } from "@solana/web3.js";
import * as squads from "@sqds/multisig";
import bs58 from "bs58";
import {
  BUFFER_HEADER_LEN,
  ConfigError,
  LOADER_V3,
  MEMO_PROGRAM,
  bindingMemo,
  isAborted,
  parseBindingMemo,
  loadConfig,
  parseBuffer,
  parseProgramData,
  payloadTransaction,
  programDataAddress,
  rpcUrl,
  stagingInstructions,
  upgradeIx,
  vaultPda,
} from "../src/lib.ts";

const REPO = resolve(import.meta.dirname, "../..");
const BINARY = join(REPO, "deploy/sbpf-asm-abort.so");
const SHA = "7df0cd2fe4383dcaf90d7a773cee2d1f64cd708a07248ab8979512e1d3c21754";

function writeConfig(body: string): string {
  const dir = mkdtempSync(join(tmpdir(), "abort-stager-"));
  const path = join(dir, "targets.toml");
  writeFileSync(path, `[binary]\npath = "${BINARY}"\nsha256 = "${SHA}"\n\n${body}`);
  return path;
}

const k = () => Keypair.generate().publicKey.toBase58();

test("vault PDA matches the Squads SDK", () => {
  for (let i = 0; i < 5; i++) {
    const ms = Keypair.generate().publicKey;
    for (const index of [0, 1, 255]) {
      const [expected] = squads.getVaultPda({ multisigPda: ms, index });
      assert.ok(vaultPda(ms, index).equals(expected));
    }
  }
  assert.equal(squads.PROGRAM_ID.toBase58(), "SQDS4ep65T869zMMBKyuUq6aD6EgTu8psMjkvj52pCf");
});

test("committed targets file loads", () => {
  const config = loadConfig(join(REPO, "abort-targets.toml"));
  assert.equal(config.binary.length, 136);
  assert.ok(config.networks.has("mainnet") && config.networks.has("devnet"));
});

test("config parses both networks and derives the vault", () => {
  const ms = k();
  const program = k();
  const config = loadConfig(
    writeConfig(`
[networks.devnet]
[networks.mainnet]

[programs.foo]
devnet = { program_id = "${program}", multisig = "${ms}", vault_index = 0 }
mainnet = { program_id = "${k()}", multisig = "${k()}", vault_index = 2 }
`),
  );
  assert.equal(config.targets.length, 2);
  const devnet = config.targets.find((t) => t.network === "devnet")!;
  assert.ok(devnet.authority.equals(vaultPda(new PublicKey(ms), 0)));
  assert.equal(config.targets.find((t) => t.network === "mainnet")!.vaultIndex, 2);
});

test("config rejects mistakes", () => {
  const net = `[networks.mainnet]\n`;
  const cases: [string, RegExp][] = [
    [`${net}[programs.a]\nmainnet = { program_id = "${k()}", multisig = "${k()}" }`, /vault_index/],
    [`${net}[programs.a]\nmainnet = { program_id = "notbase58!", multisig = "${k()}", vault_index = 0 }`, /base58/],
    [`${net}[programs.a]\nmainnet = { program_id = "${k()}", multisig = "${k()}", vault_index = 0, vualt = 1 }`, /unknown key/],
    [`${net}[programs.a]\ndevnet = { program_id = "${k()}", multisig = "${k()}", vault_index = 0 }`, /not defined/],
    [`[networks.mainnet]\nallow_plain_authority = true\n`, /not permitted on mainnet/],
    [`${net}[programs.a]\nmainnet = { program_id = "${k()}", upgrade_authority = "${k()}" }`, /allow_plain_authority/],
    [`[networks.mainnet]\nrpc_url = "https://example.com"\n`, /unknown key/],
    [`${net}[programs.Bad]\nmainnet = { program_id = "${k()}", multisig = "${k()}", vault_index = 0 }`, /name must match/],
  ];
  const dup = k();
  cases.push([
    `${net}[programs.a]\nmainnet = { program_id = "${dup}", multisig = "${k()}", vault_index = 0 }\n[programs.b]\nmainnet = { program_id = "${dup}", multisig = "${k()}", vault_index = 0 }`,
    /also listed/,
  ]);
  for (const [body, pattern] of cases) {
    assert.throws(() => loadConfig(writeConfig(body)), (e: unknown) => e instanceof ConfigError && pattern.test(e.message), body);
  }
});

test("config rejects a binary that does not match the pin", () => {
  const dir = mkdtempSync(join(tmpdir(), "abort-stager-"));
  const path = join(dir, "targets.toml");
  writeFileSync(path, `[binary]\npath = "${BINARY}"\nsha256 = "${"0".repeat(64)}"\n[networks.devnet]\n`);
  assert.throws(() => loadConfig(path), /config pins/);
});

test("staging instructions encode loader-v3 layouts", () => {
  const stager = Keypair.generate().publicKey;
  const buffer = Keypair.generate().publicKey;
  const vault = Keypair.generate().publicKey;
  const binary = Buffer.alloc(136, 7);
  const programId = Keypair.generate().publicKey;
  const ixs = stagingInstructions({ stager, buffer, vault, programId, binary, rentLamports: 1, priorityFeeMicroLamports: 1 });
  const [, , create, init, write, setAuth, memo] = ixs;

  // SystemProgram::CreateAccount: tag 0, lamports u64, space u64, owner.
  assert.equal(create.data.readUInt32LE(0), 0);
  assert.equal(create.data.readBigUInt64LE(12), BigInt(BUFFER_HEADER_LEN + 136));
  assert.ok(new PublicKey(create.data.subarray(20, 52)).equals(LOADER_V3));

  assert.deepEqual([...init.data], [0, 0, 0, 0]);
  assert.deepEqual(init.keys.map((x) => [x.pubkey.toBase58(), x.isSigner, x.isWritable]), [
    [buffer.toBase58(), false, true],
    [stager.toBase58(), false, false],
  ]);

  assert.equal(write.data.readUInt32LE(0), 1);
  assert.equal(write.data.readUInt32LE(4), 0);
  assert.equal(write.data.readBigUInt64LE(8), 136n);
  assert.ok(write.data.subarray(16).equals(binary));
  assert.equal(write.keys[1].isSigner, true);

  assert.deepEqual([...setAuth.data], [4, 0, 0, 0]);
  assert.ok(setAuth.keys[2].pubkey.equals(vault));

  assert.ok(memo.programId.equals(MEMO_PROGRAM));
  assert.equal(memo.keys.length, 0);
  assert.ok(parseBindingMemo(memo.data.toString("utf8"))!.equals(programId));

  const tx = new Transaction({ feePayer: stager, recentBlockhash: bs58.encode(Buffer.alloc(32, 1)) }).add(...ixs);
  const size = tx.serializeMessage().length + 1 + 64 * 2;
  assert.ok(size < 1232, `staging tx is ${size} bytes`);
});

test("upgrade instruction and payload match squads-program-action's shape", () => {
  const program = Keypair.generate().publicKey;
  const buffer = Keypair.generate().publicKey;
  const vault = Keypair.generate().publicKey;
  const ix = upgradeIx(program, buffer, vault);
  assert.deepEqual([...ix.data], [3, 0, 0, 0]);
  assert.deepEqual(
    ix.keys.map((x) => [x.pubkey.toBase58(), x.isWritable, x.isSigner]),
    [
      [programDataAddress(program).toBase58(), true, false],
      [program.toBase58(), true, false],
      [buffer.toBase58(), true, false],
      [vault.toBase58(), true, false],
      ["SysvarRent111111111111111111111111111111111", false, false],
      ["SysvarC1ock11111111111111111111111111111111", false, false],
      [vault.toBase58(), false, true],
    ],
  );
  const blockhash = bs58.encode(Buffer.alloc(32, 9));
  const tx = Transaction.from(bs58.decode(payloadTransaction(ix, vault, blockhash)));
  assert.ok(tx.feePayer!.equals(vault));
  assert.equal(tx.instructions.length, 1);
  assert.ok(tx.instructions[0].programId.equals(LOADER_V3));
});

test("account parsers and abort detection", () => {
  const auth = Keypair.generate().publicKey;
  const payload = Buffer.alloc(136, 5);
  const buffer = Buffer.concat([Buffer.from([1, 0, 0, 0, 1]), auth.toBuffer(), payload]);
  const parsed = parseBuffer(buffer)!;
  assert.ok(parsed.authority!.equals(auth));
  assert.ok(Buffer.from(parsed.payload).equals(payload));
  assert.equal(parseBuffer(Buffer.concat([Buffer.from([3, 0, 0, 0]), Buffer.alloc(40)])), null);

  const slot = Buffer.alloc(8);
  slot.writeBigUInt64LE(42n);
  const elf = Buffer.concat([payload, Buffer.alloc(64)]);
  const pd = parseProgramData(Buffer.concat([Buffer.from([3, 0, 0, 0]), slot, Buffer.from([1]), auth.toBuffer(), elf]))!;
  assert.equal(pd.slot, 42n);
  assert.ok(pd.authority!.equals(auth));
  assert.equal(isAborted(pd.elf, payload), true);
  assert.equal(isAborted(Buffer.concat([payload, Buffer.from([0, 1])]), payload), false);
  assert.equal(isAborted(payload.subarray(0, 100), payload), false);
});

test("binding memo round-trips and rejects junk", () => {
  const program = Keypair.generate().publicKey;
  assert.ok(parseBindingMemo(bindingMemo(program))!.equals(program));
  assert.equal(parseBindingMemo("hello"), null);
  assert.equal(parseBindingMemo("sbpf-abort:v1:not-a-key!"), null);
});

test("RPC endpoints come from the environment, never the config", () => {
  assert.throws(() => rpcUrl("devnet", {}), /RPC_URL_DEVNET is not set/);
  assert.equal(rpcUrl("devnet", { RPC_URL_DEVNET: "https://a.example" }), "https://a.example");
  assert.equal(
    rpcUrl("mainnet", { RPC_URL_MAINNET: "https://rpc.example/?api-key={API_KEY}", RPC_API_KEY_MAINNET: "k/1" }),
    "https://rpc.example/?api-key=k%2F1",
  );
  assert.equal(rpcUrl("my-net", { RPC_URL_MY_NET: "https://b.example" }), "https://b.example");
  assert.throws(() => rpcUrl("mainnet", { RPC_URL_MAINNET: "https://rpc.example/{API_KEY}" }), /RPC_API_KEY_MAINNET is not set/);
  assert.throws(
    () => rpcUrl("mainnet", { RPC_URL_MAINNET: "https://rpc.example", RPC_API_KEY_MAINNET: "k" }),
    /no \{API_KEY\} placeholder/,
  );
});

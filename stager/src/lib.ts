// Core logic for staging emergency-abort buffers and building Squads upgrade payloads.
//
// Model (see RUNBOOK.md):
//   - A hot "stager" key creates loader-v3 buffers holding the abort binary and hands their
//     authority to the program's Squads vault in the same transaction. Squads cannot do this
//     itself: InitializeBuffer/Write are rejected under CPI.
//   - Each buffer is created at a fresh random keypair address that is discarded after use.
//     A consumed buffer address can therefore never be refilled, so an approved proposal is
//     bound to the bytes that were in the buffer when it was approved.
//   - Buffers are tracked on chain (getProgramAccounts filtered by size + authority). A memo in
//     the staging transaction binds each buffer to one program; only buffers whose creation
//     transaction was paid by the configured stager count. There is no state file.

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import bs58 from "bs58";
import { parse as parseToml } from "smol-toml";
import {
  ComputeBudgetProgram,
  Connection,
  Keypair,
  PublicKey,
  SystemProgram,
  SYSVAR_CLOCK_PUBKEY,
  SYSVAR_RENT_PUBKEY,
  Transaction,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
  sendAndConfirmTransaction,
  type Finality,
} from "@solana/web3.js";

export const LOADER_V3 = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
export const SQUADS_V4 = new PublicKey("SQDS4ep65T869zMMBKyuUq6aD6EgTu8psMjkvj52pCf");
export const MEMO_PROGRAM = new PublicKey("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");

/** Memo in the staging transaction that binds a buffer to one program. */
const BINDING_PREFIX = "sbpf-abort:v1:";
export function bindingMemo(programId: PublicKey): string {
  return `${BINDING_PREFIX}${programId.toBase58()}`;
}
export function parseBindingMemo(text: string): PublicKey | null {
  if (!text.startsWith(BINDING_PREFIX)) return null;
  try {
    return new PublicKey(text.slice(BINDING_PREFIX.length));
  } catch {
    return null;
  }
}

/** u32 enum tag + Option<Pubkey> (1 + 32). */
export const BUFFER_HEADER_LEN = 37;
/** u32 enum tag + u64 slot + Option<Pubkey> (1 + 32). */
export const PROGRAMDATA_HEADER_LEN = 45;

const IX_INITIALIZE_BUFFER = 0;
const IX_WRITE = 1;
const IX_UPGRADE = 3;
const IX_SET_AUTHORITY = 4;

const STATE_BUFFER = 1;
const STATE_PROGRAM = 2;
const STATE_PROGRAMDATA = 3;

// ---------------------------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------------------------

export interface NetworkConfig {
  name: string;
  /** Expected stager pubkey; null until configured. */
  stager: PublicKey | null;
  minStagerBalanceSol: number;
  /** Testing only: allow targets that name a plain upgrade authority instead of a multisig. */
  allowPlainAuthority: boolean;
}

export interface Target {
  /** Program name, the TOML table key. */
  name: string;
  network: string;
  programId: PublicKey;
  multisig: PublicKey | null;
  vaultIndex: number | null;
  /** Expected upgrade authority: the Squads vault PDA, or the plain authority in test configs. */
  authority: PublicKey;
}

export interface Config {
  path: string;
  binaryPath: string;
  binarySha256: string;
  binary: Buffer;
  networks: Map<string, NetworkConfig>;
  targets: Target[];
}

export class ConfigError extends Error {}

function expectTable(value: unknown, where: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value) || value instanceof Date) {
    throw new ConfigError(`${where}: expected a table`);
  }
  return value as Record<string, unknown>;
}

function rejectUnknownKeys(table: Record<string, unknown>, allowed: string[], where: string) {
  for (const key of Object.keys(table)) {
    if (!allowed.includes(key)) {
      throw new ConfigError(`${where}: unknown key "${key}" (allowed: ${allowed.join(", ")})`);
    }
  }
}

function expectString(value: unknown, where: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new ConfigError(`${where}: expected a non-empty string`);
  }
  return value;
}

export function parsePubkey(value: unknown, where: string): PublicKey {
  const text = expectString(value, where);
  let decoded: Uint8Array;
  try {
    decoded = bs58.decode(text);
  } catch {
    throw new ConfigError(`${where}: "${text}" is not valid base58`);
  }
  if (decoded.length !== 32) {
    throw new ConfigError(`${where}: "${text}" decodes to ${decoded.length} bytes, expected 32`);
  }
  return new PublicKey(decoded);
}

export function vaultPda(multisig: PublicKey, index: number): PublicKey {
  if (!Number.isInteger(index) || index < 0 || index > 255) {
    throw new ConfigError(`vault index ${index} out of range 0..255`);
  }
  return PublicKey.findProgramAddressSync(
    [Buffer.from("multisig"), multisig.toBuffer(), Buffer.from("vault"), Buffer.from([index])],
    SQUADS_V4,
  )[0];
}

export function programDataAddress(programId: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync([programId.toBuffer()], LOADER_V3)[0];
}

export function sha256Hex(data: Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

/**
 * RPC endpoints are never committed: they come from the environment (Doppler in CI), because they
 * usually carry a provider API key. RPC_URL_<NETWORK> is required. If RPC_API_KEY_<NETWORK> is
 * set, the URL must contain the placeholder {API_KEY}, which is replaced by the key, so the key
 * can be stored and rotated on its own.
 */
export function rpcUrl(networkName: string, env: NodeJS.ProcessEnv = process.env): string {
  const suffix = networkName.toUpperCase().replace(/-/g, "_");
  const url = env[`RPC_URL_${suffix}`];
  if (!url) {
    throw new ConfigError(`RPC_URL_${suffix} is not set: the RPC endpoint for ${networkName} comes from the environment (Doppler)`);
  }
  const key = env[`RPC_API_KEY_${suffix}`];
  if (!key) {
    if (url.includes("{API_KEY}")) {
      throw new ConfigError(`RPC_URL_${suffix} contains {API_KEY} but RPC_API_KEY_${suffix} is not set`);
    }
    return url;
  }
  if (!url.includes("{API_KEY}")) {
    throw new ConfigError(`RPC_API_KEY_${suffix} is set but RPC_URL_${suffix} has no {API_KEY} placeholder`);
  }
  return url.replaceAll("{API_KEY}", encodeURIComponent(key));
}

export function loadConfig(path: string): Config {
  const absPath = resolve(path);
  const root = expectTable(parseToml(readFileSync(absPath, "utf8")), absPath);
  rejectUnknownKeys(root, ["binary", "networks", "programs"], "top level");

  const binaryTable = expectTable(root.binary, "[binary]");
  rejectUnknownKeys(binaryTable, ["path", "sha256"], "[binary]");
  const binaryPath = resolve(dirname(absPath), expectString(binaryTable.path, "binary.path"));
  const binarySha256 = expectString(binaryTable.sha256, "binary.sha256").toLowerCase();
  const binary = readFileSync(binaryPath);
  const actual = sha256Hex(binary);
  if (actual !== binarySha256) {
    throw new ConfigError(`binary ${binaryPath} has sha256 ${actual}, config pins ${binarySha256}`);
  }

  const networks = new Map<string, NetworkConfig>();
  for (const [name, raw] of Object.entries(expectTable(root.networks, "[networks]"))) {
    const where = `[networks.${name}]`;
    const table = expectTable(raw, where);
    rejectUnknownKeys(
      table,
      ["stager", "min_stager_balance_sol", "allow_plain_authority"],
      where,
    );
    const allowPlainAuthority = table.allow_plain_authority === true;
    if (allowPlainAuthority && name === "mainnet") {
      throw new ConfigError(`${where}: allow_plain_authority is not permitted on mainnet`);
    }
    const minBalance = table.min_stager_balance_sol ?? 0.05;
    if (typeof minBalance !== "number" || minBalance < 0) {
      throw new ConfigError(`${where}.min_stager_balance_sol: expected a non-negative number`);
    }
    networks.set(name, {
      name,
      stager:
        table.stager === undefined || table.stager === ""
          ? null
          : parsePubkey(table.stager, `${where}.stager`),
      minStagerBalanceSol: minBalance,
      allowPlainAuthority,
    });
  }

  const targets: Target[] = [];
  const programsTable = root.programs === undefined ? {} : expectTable(root.programs, "[programs]");
  for (const [name, rawProgram] of Object.entries(programsTable)) {
    if (!/^[a-z0-9][a-z0-9_-]*$/.test(name)) {
      throw new ConfigError(`[programs.${name}]: name must match ^[a-z0-9][a-z0-9_-]*$`);
    }
    const programTable = expectTable(rawProgram, `[programs.${name}]`);
    for (const [networkName, rawTarget] of Object.entries(programTable)) {
      const where = `[programs.${name}.${networkName}]`;
      const network = networks.get(networkName);
      if (!network) {
        throw new ConfigError(`${where}: network "${networkName}" is not defined under [networks]`);
      }
      const table = expectTable(rawTarget, where);
      rejectUnknownKeys(table, ["program_id", "multisig", "vault_index", "upgrade_authority"], where);
      const programId = parsePubkey(table.program_id, `${where}.program_id`);

      let multisig: PublicKey | null = null;
      let vaultIndex: number | null = null;
      let authority: PublicKey;
      if (table.upgrade_authority !== undefined) {
        if (!network.allowPlainAuthority) {
          throw new ConfigError(
            `${where}: upgrade_authority is only allowed on networks with allow_plain_authority = true`,
          );
        }
        if (table.multisig !== undefined || table.vault_index !== undefined) {
          throw new ConfigError(`${where}: use either upgrade_authority or multisig + vault_index`);
        }
        authority = parsePubkey(table.upgrade_authority, `${where}.upgrade_authority`);
      } else {
        multisig = parsePubkey(table.multisig, `${where}.multisig`);
        if (typeof table.vault_index !== "number" || !Number.isInteger(table.vault_index)) {
          throw new ConfigError(`${where}.vault_index: required integer (usually 0)`);
        }
        vaultIndex = table.vault_index;
        authority = vaultPda(multisig, vaultIndex);
      }

      const duplicate = targets.find(
        (t) => t.network === networkName && t.programId.equals(programId),
      );
      if (duplicate) {
        throw new ConfigError(
          `${where}: program ${programId.toBase58()} is also listed as ${duplicate.name}`,
        );
      }
      targets.push({ name, network: networkName, programId, multisig, vaultIndex, authority });
    }
  }

  targets.sort((a, b) => a.network.localeCompare(b.network) || a.name.localeCompare(b.name));
  return { path: absPath, binaryPath, binarySha256, binary, networks, targets };
}

// ---------------------------------------------------------------------------------------------
// Account parsing
// ---------------------------------------------------------------------------------------------

export function readOptionalPubkey(data: Uint8Array, offset: number): PublicKey | null {
  if (data[offset] === 0) return null;
  if (data[offset] !== 1) throw new Error(`invalid Option tag ${data[offset]} at ${offset}`);
  return new PublicKey(data.subarray(offset + 1, offset + 33));
}

function readU32(data: Uint8Array, offset: number): number {
  return Buffer.from(data.buffer, data.byteOffset, data.byteLength).readUInt32LE(offset);
}

export interface ParsedBuffer {
  authority: PublicKey | null;
  payload: Uint8Array;
}

export function parseBuffer(data: Uint8Array): ParsedBuffer | null {
  if (data.length < BUFFER_HEADER_LEN || readU32(data, 0) !== STATE_BUFFER) return null;
  return { authority: readOptionalPubkey(data, 4), payload: data.subarray(BUFFER_HEADER_LEN) };
}

export interface ParsedProgramData {
  slot: bigint;
  authority: PublicKey | null;
  elf: Uint8Array;
}

export function parseProgramData(data: Uint8Array): ParsedProgramData | null {
  if (data.length < PROGRAMDATA_HEADER_LEN || readU32(data, 0) !== STATE_PROGRAMDATA) return null;
  const buf = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  return {
    slot: buf.readBigUInt64LE(4),
    authority: readOptionalPubkey(data, 12),
    elf: data.subarray(PROGRAMDATA_HEADER_LEN),
  };
}

/** True when programdata holds exactly the abort binary followed by zero padding. */
export function isAborted(elf: Uint8Array, binary: Uint8Array): boolean {
  if (elf.length < binary.length) return false;
  if (!Buffer.from(elf.subarray(0, binary.length)).equals(Buffer.from(binary))) return false;
  for (let i = binary.length; i < elf.length; i++) if (elf[i] !== 0) return false;
  return true;
}

// ---------------------------------------------------------------------------------------------
// Instructions
// ---------------------------------------------------------------------------------------------

function u32(value: number): Buffer {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(value);
  return b;
}

export function initializeBufferIx(buffer: PublicKey, authority: PublicKey): TransactionInstruction {
  return new TransactionInstruction({
    programId: LOADER_V3,
    keys: [
      { pubkey: buffer, isSigner: false, isWritable: true },
      { pubkey: authority, isSigner: false, isWritable: false },
    ],
    data: u32(IX_INITIALIZE_BUFFER),
  });
}

export function writeIx(
  buffer: PublicKey,
  authority: PublicKey,
  offset: number,
  bytes: Uint8Array,
): TransactionInstruction {
  const len = Buffer.alloc(8);
  len.writeBigUInt64LE(BigInt(bytes.length));
  return new TransactionInstruction({
    programId: LOADER_V3,
    keys: [
      { pubkey: buffer, isSigner: false, isWritable: true },
      { pubkey: authority, isSigner: true, isWritable: false },
    ],
    data: Buffer.concat([u32(IX_WRITE), u32(offset), len, Buffer.from(bytes)]),
  });
}

export function setBufferAuthorityIx(
  buffer: PublicKey,
  currentAuthority: PublicKey,
  newAuthority: PublicKey,
): TransactionInstruction {
  return new TransactionInstruction({
    programId: LOADER_V3,
    keys: [
      { pubkey: buffer, isSigner: false, isWritable: true },
      { pubkey: currentAuthority, isSigner: true, isWritable: false },
      { pubkey: newAuthority, isSigner: false, isWritable: false },
    ],
    data: u32(IX_SET_AUTHORITY),
  });
}

/** Loader-v3 Upgrade. Spill defaults to the authority (the vault) so rent stays in the multisig. */
export function upgradeIx(
  programId: PublicKey,
  buffer: PublicKey,
  authority: PublicKey,
  spill: PublicKey = authority,
): TransactionInstruction {
  return new TransactionInstruction({
    programId: LOADER_V3,
    keys: [
      { pubkey: programDataAddress(programId), isSigner: false, isWritable: true },
      { pubkey: programId, isSigner: false, isWritable: true },
      { pubkey: buffer, isSigner: false, isWritable: true },
      { pubkey: spill, isSigner: false, isWritable: true },
      { pubkey: SYSVAR_RENT_PUBKEY, isSigner: false, isWritable: false },
      { pubkey: SYSVAR_CLOCK_PUBKEY, isSigner: false, isWritable: false },
      { pubkey: authority, isSigner: true, isWritable: false },
    ],
    data: u32(IX_UPGRADE),
  });
}

/**
 * The single staging transaction. It must stay atomic: InitializeBuffer takes no signer, so a
 * buffer left uninitialised between transactions could be initialised by anyone.
 */
export function stagingInstructions(params: {
  stager: PublicKey;
  buffer: PublicKey;
  vault: PublicKey;
  programId: PublicKey;
  binary: Uint8Array;
  rentLamports: number;
  priorityFeeMicroLamports: number;
}): TransactionInstruction[] {
  const { stager, buffer, vault, binary } = params;
  return [
    ComputeBudgetProgram.setComputeUnitLimit({ units: 60_000 }),
    ComputeBudgetProgram.setComputeUnitPrice({ microLamports: params.priorityFeeMicroLamports }),
    SystemProgram.createAccount({
      fromPubkey: stager,
      newAccountPubkey: buffer,
      lamports: params.rentLamports,
      space: BUFFER_HEADER_LEN + binary.length,
      programId: LOADER_V3,
    }),
    initializeBufferIx(buffer, stager),
    writeIx(buffer, stager, 0, binary),
    setBufferAuthorityIx(buffer, stager, vault),
    new TransactionInstruction({
      programId: MEMO_PROGRAM,
      keys: [],
      data: Buffer.from(bindingMemo(params.programId), "utf8"),
    }),
  ];
}

// ---------------------------------------------------------------------------------------------
// Chain inspection
// ---------------------------------------------------------------------------------------------

export type Provenance =
  | { kind: "stager"; boundTo: PublicKey }
  | { kind: "foreign"; reason: string }
  | { kind: "unknown"; reason: string };

export interface FoundBuffer {
  address: PublicKey;
  authority: PublicKey;
  contentOk: boolean;
  payloadSha256: string;
  /** Only resolved for buffers with the right content. */
  provenance: Provenance | null;
}

/**
 * Who created a buffer and for which program. Only a buffer whose oldest successful transaction
 * was paid by the configured stager and carries the binding memo is trusted: anyone else could
 * keep the keypair of a buffer they made and refill its address after an upgrade consumes it.
 */
export async function bufferProvenance(
  connection: Connection,
  address: PublicKey,
  stager: PublicKey | null,
  commitment: Finality,
): Promise<Provenance> {
  if (!stager) return { kind: "unknown", reason: "no stager configured" };
  const signatures = await connection.getSignaturesForAddress(address, { limit: 100 }, commitment);
  if (signatures.length === 0) return { kind: "unknown", reason: "no transaction history yet" };
  if (signatures.length === 100) return { kind: "unknown", reason: "transaction history too long" };
  const oldest = [...signatures].reverse().find((s) => s.err === null);
  if (!oldest) return { kind: "unknown", reason: "no successful transaction in history" };
  const tx = await connection.getTransaction(oldest.signature, {
    commitment,
    maxSupportedTransactionVersion: 0,
  });
  if (!tx) return { kind: "unknown", reason: `creation transaction ${oldest.signature} unavailable` };
  const message = tx.transaction.message;
  const keys = message.staticAccountKeys;
  if (!keys[0].equals(stager)) {
    return { kind: "foreign", reason: `created by ${keys[0].toBase58()}, not the stager` };
  }
  for (const ix of message.compiledInstructions) {
    if (!keys[ix.programIdIndex]?.equals(MEMO_PROGRAM)) continue;
    const boundTo = parseBindingMemo(Buffer.from(ix.data).toString("utf8"));
    if (boundTo) return { kind: "stager", boundTo };
  }
  return { kind: "foreign", reason: "stager transaction without binding memo" };
}

/**
 * All loader-v3 buffers of exactly the abort size whose authority is `authority`.
 * Normal release buffers for the same vault have a different size and are not returned.
 */
export async function findAbortSizedBuffers(
  connection: Connection,
  authority: PublicKey,
  binary: Uint8Array,
  stager: PublicKey | null,
  commitment: Finality,
): Promise<FoundBuffer[]> {
  const accounts = await connection.getProgramAccounts(LOADER_V3, {
    commitment,
    filters: [
      { dataSize: BUFFER_HEADER_LEN + binary.length },
      { memcmp: { offset: 0, bytes: bs58.encode(Buffer.from([STATE_BUFFER, 0, 0, 0, 1])) } },
      { memcmp: { offset: 5, bytes: authority.toBase58() } },
    ],
  });
  const expected = Buffer.from(binary);
  const found: FoundBuffer[] = [];
  for (const { pubkey, account } of accounts) {
    const parsed = parseBuffer(account.data);
    const contentOk =
      parsed !== null &&
      parsed.authority !== null &&
      parsed.authority.equals(authority) &&
      Buffer.from(parsed.payload).equals(expected);
    found.push({
      address: pubkey,
      authority,
      contentOk,
      payloadSha256: parsed ? sha256Hex(parsed.payload) : "unparseable",
      provenance: contentOk ? await bufferProvenance(connection, pubkey, stager, commitment) : null,
    });
  }
  return found.sort((a, b) => a.address.toBase58().localeCompare(b.address.toBase58()));
}

export type Status = "ok" | "needs_buffer" | "aborted" | "fail";

export interface TargetReport {
  target: Target;
  status: Status;
  problems: string[];
  warnings: string[];
  buffer: PublicKey | null;
  simulation: string;
}

export interface NetworkReport {
  network: NetworkConfig;
  targets: TargetReport[];
  networkProblems: string[];
  networkWarnings: string[];
}

async function simulateUpgrade(
  connection: Connection,
  feePayer: PublicKey,
  ix: TransactionInstruction,
): Promise<string> {
  const { blockhash } = await connection.getLatestBlockhash("confirmed");
  const message = new TransactionMessage({
    payerKey: feePayer,
    recentBlockhash: blockhash,
    instructions: [ix],
  }).compileToLegacyMessage();
  const result = await connection.simulateTransaction(new VersionedTransaction(message), {
    sigVerify: false,
    replaceRecentBlockhash: true,
    commitment: "confirmed",
  });
  if (result.value.err) {
    const logs = (result.value.logs ?? []).slice(-4).join(" | ");
    return `failed: ${JSON.stringify(result.value.err)} ${logs}`;
  }
  return "ok";
}

/**
 * Inspect every target of one network. Read-only. Each program uses a buffer bound to it by the
 * stager's memo; buffers bound to nothing, to another program, or created by someone else are
 * never assigned.
 */
export async function inspectNetwork(
  config: Config,
  network: NetworkConfig,
  options: { commitment?: Finality; simulate?: boolean; onlyProgram?: string } = {},
): Promise<NetworkReport> {
  const commitment = options.commitment ?? "confirmed";
  const connection = new Connection(rpcUrl(network.name), commitment);
  const allTargets = config.targets.filter((t) => t.network === network.name);
  const reports: TargetReport[] = [];
  const networkProblems: string[] = [];
  const networkWarnings: string[] = [];
  if (allTargets.length === 0) return { network, targets: [], networkProblems, networkWarnings };

  let stagerFunded = false;
  if (network.stager) {
    const lamports = await connection.getBalance(network.stager, commitment);
    stagerFunded = lamports > 0;
    if (lamports < network.minStagerBalanceSol * 1e9) {
      networkProblems.push(
        `stager ${network.stager.toBase58()} balance ${lamports / 1e9} SOL is below ${network.minStagerBalanceSol} SOL`,
      );
    }
  } else {
    networkProblems.push(`[networks.${network.name}].stager is not set`);
  }

  // Static checks per target.
  for (const target of allTargets) {
    const report: TargetReport = {
      target,
      status: "ok",
      problems: [],
      warnings: [],
      buffer: null,
      simulation: "skipped",
    };
    reports.push(report);

    if (target.multisig) {
      const ms = await connection.getAccountInfo(target.multisig, commitment);
      if (!ms) report.problems.push(`multisig ${target.multisig.toBase58()} does not exist`);
      else if (!ms.owner.equals(SQUADS_V4)) {
        report.problems.push(
          `multisig ${target.multisig.toBase58()} is owned by ${ms.owner.toBase58()}, not Squads v4`,
        );
      }
    }

    const program = await connection.getAccountInfo(target.programId, commitment);
    if (!program) {
      report.problems.push("program account does not exist");
      continue;
    }
    if (!program.owner.equals(LOADER_V3)) {
      report.problems.push(`program is owned by ${program.owner.toBase58()}, not loader-v3`);
      continue;
    }
    const expectedPd = programDataAddress(target.programId);
    if (
      program.data.length < 36 ||
      readU32(program.data, 0) !== STATE_PROGRAM ||
      !new PublicKey(program.data.subarray(4, 36)).equals(expectedPd)
    ) {
      report.problems.push("program account is not a loader-v3 Program pointing at its programdata");
      continue;
    }
    const pdAccount = await connection.getAccountInfo(expectedPd, commitment);
    const pd = pdAccount ? parseProgramData(pdAccount.data) : null;
    if (!pd) {
      report.problems.push("programdata missing or closed");
      continue;
    }
    if (!pd.authority) {
      report.problems.push("program is immutable (no upgrade authority)");
      continue;
    }
    if (!pd.authority.equals(target.authority)) {
      report.problems.push(
        `upgrade authority is ${pd.authority.toBase58()}, expected vault ${target.authority.toBase58()}`,
      );
      continue;
    }
    if (isAborted(pd.elf, config.binary)) {
      report.status = "aborted";
      report.warnings.push("program currently runs the abort binary; re-stage after recovery");
    }
  }

  // Buffers, per authority, bound to programs by the staging memo.
  const authorities = new Map<string, PublicKey>();
  for (const t of allTargets) authorities.set(t.authority.toBase58(), t.authority);
  for (const authority of authorities.values()) {
    const found = await findAbortSizedBuffers(
      connection,
      authority,
      config.binary,
      network.stager,
      commitment,
    );
    const used = new Set<string>();
    for (const r of reports.filter((r) => r.target.authority.equals(authority))) {
      const mine = found.filter(
        (b) =>
          b.contentOk &&
          b.provenance?.kind === "stager" &&
          b.provenance.boundTo.equals(r.target.programId),
      );
      if (mine.length > 0) {
        r.buffer = mine[0].address;
        used.add(mine[0].address.toBase58());
      }
      if (mine.length > 1) {
        r.warnings.push(`${mine.length - 1} spare buffer(s) bound to this program`);
        mine.slice(1).forEach((b) => used.add(b.address.toBase58()));
      }
    }
    for (const b of found) {
      if (used.has(b.address.toBase58())) continue;
      const who = `buffer ${b.address.toBase58()} (authority ${authority.toBase58()})`;
      if (!b.contentOk) {
        networkWarnings.push(
          `${who} has abort size but different content (sha256 ${b.payloadSha256}); never used, close it through the vault`,
        );
      } else if (b.provenance?.kind === "stager") {
        networkWarnings.push(
          `${who} is bound to ${b.provenance.boundTo.toBase58()}, which is not a target for this vault; unused`,
        );
      } else {
        networkWarnings.push(
          `${who} has the abort binary but is not trusted (${b.provenance?.reason}); unused`,
        );
      }
    }
  }

  for (const r of reports) {
    if (r.problems.length > 0) r.status = "fail";
    else if (r.status === "ok" && !r.buffer) r.status = "needs_buffer";
  }

  if (options.simulate !== false) {
    for (const r of reports) {
      if (r.status !== "ok" || !r.buffer) continue;
      if (options.onlyProgram && r.target.name !== options.onlyProgram) continue;
      if (!network.stager || !stagerFunded) {
        r.status = "fail";
        r.problems.push("upgrade not simulated: the stager must be configured and funded to pay for simulation");
        continue;
      }
      r.simulation = await simulateUpgrade(
        connection,
        network.stager,
        upgradeIx(r.target.programId, r.buffer, r.target.authority),
      );
      if (r.simulation !== "ok") {
        r.status = "fail";
        r.problems.push(`upgrade simulation ${r.simulation}`);
      }
    }
  }

  return {
    network,
    targets: options.onlyProgram
      ? reports.filter((r) => r.target.name === options.onlyProgram)
      : reports,
    networkProblems,
    networkWarnings,
  };
}

// ---------------------------------------------------------------------------------------------
// Staging
// ---------------------------------------------------------------------------------------------

export async function stageBuffer(params: {
  connection: Connection;
  stager: Keypair;
  vault: PublicKey;
  programId: PublicKey;
  binary: Uint8Array;
  priorityFeeMicroLamports: number;
}): Promise<{ buffer: PublicKey; signature: string }> {
  const { connection, stager, vault, binary } = params;
  // Fresh keypair; the secret is dropped when this function returns, so the address can never
  // be recreated after the buffer is consumed.
  const bufferKeypair = Keypair.generate();
  const rentLamports = await connection.getMinimumBalanceForRentExemption(
    BUFFER_HEADER_LEN + binary.length,
  );
  const tx = new Transaction().add(
    ...stagingInstructions({
      stager: stager.publicKey,
      buffer: bufferKeypair.publicKey,
      vault,
      programId: params.programId,
      binary,
      rentLamports,
      priorityFeeMicroLamports: params.priorityFeeMicroLamports,
    }),
  );
  const signature = await sendAndConfirmTransaction(connection, tx, [stager, bufferKeypair], {
    commitment: "confirmed",
  });
  return { buffer: bufferKeypair.publicKey, signature };
}

// ---------------------------------------------------------------------------------------------
// Payload
// ---------------------------------------------------------------------------------------------

/**
 * Same shape squads-program-action exports: an unsigned legacy transaction, fee payer = vault,
 * containing the Upgrade instruction, base58-encoded, for the Squads transaction builder import.
 */
export function payloadTransaction(ix: TransactionInstruction, vault: PublicKey, blockhash: string): string {
  const tx = new Transaction();
  tx.feePayer = vault;
  tx.recentBlockhash = blockhash;
  tx.add(ix);
  return bs58.encode(tx.serialize({ requireAllSignatures: false, verifySignatures: false }));
}

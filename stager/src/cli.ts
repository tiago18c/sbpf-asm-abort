#!/usr/bin/env node
// abort-stager: stage emergency-abort buffers and print Squads upgrade payloads.
//
//   check    read-only health check of every target (exit 1 if anything needs attention)
//   stage    check, then create missing buffers with the stager key, then check again
//   payload  print the Squads transaction-builder payload for one program

import { appendFileSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { Connection, Keypair, type Finality } from "@solana/web3.js";
import {
  ConfigError,
  inspectNetwork,
  loadConfig,
  payloadTransaction,
  programDataAddress,
  rpcUrl,
  stageBuffer,
  upgradeIx,
  type Config,
  type NetworkConfig,
  type NetworkReport,
} from "./lib.ts";

const USAGE = `usage: abort-stager <check|stage|payload> [options]

options:
  --config <path>        targets file (default: <repo>/abort-targets.toml)
  --network <name>       network to act on; repeatable; default: every network in the file
  --program <name>       limit to one program (required for payload)
  --keypair <path>       stager keypair file for stage (or env STAGER_KEYPAIR as a JSON byte array)
  --priority-fee <n>     staging priority fee in micro-lamports per CU (default 100000)
  --commitment <c>       confirmed (default) or finalized
  --no-simulate          skip upgrade simulation in check
  --summary <path>       append a markdown summary (e.g. $GITHUB_STEP_SUMMARY)
  --json                 payload: print JSON instead of markdown

environment (per network, e.g. RPC_URL_DEVNET; injected from Doppler in CI):
  RPC_URL_<NETWORK>      RPC endpoint (required; never committed)
  RPC_API_KEY_<NETWORK>  optional; replaces {API_KEY} in RPC_URL_<NETWORK>
`;

function fail(message: string): never {
  console.error(`error: ${message}`);
  process.exit(2);
}

function loadStagerKeypair(path: string | undefined): Keypair {
  const raw = path ? readFileSync(path, "utf8") : process.env.STAGER_KEYPAIR;
  if (!raw) fail("stage needs --keypair <path> or STAGER_KEYPAIR");
  let bytes: number[];
  try {
    bytes = JSON.parse(raw);
  } catch {
    fail("stager keypair must be a JSON byte array");
  }
  return Keypair.fromSecretKey(Uint8Array.from(bytes));
}

function selectNetworks(config: Config, names: string[] | undefined): NetworkConfig[] {
  if (!names || names.length === 0) return [...config.networks.values()];
  return names.map((n) => config.networks.get(n) ?? fail(`network "${n}" is not in ${config.path}`));
}

function hasProblems(report: NetworkReport): boolean {
  return (
    report.networkProblems.length > 0 ||
    report.targets.some((t) => t.status === "fail" || t.status === "needs_buffer")
  );
}

function printReport(report: NetworkReport) {
  console.log(`\n== ${report.network.name}`);
  for (const p of report.networkProblems) console.log(`  PROBLEM ${p}`);
  for (const w of report.networkWarnings) console.log(`  warning ${w}`);
  if (report.targets.length === 0) console.log("  (no targets)");
  for (const t of report.targets) {
    console.log(
      `  ${t.status.toUpperCase().padEnd(12)} ${t.target.name.padEnd(24)} program=${t.target.programId.toBase58()} buffer=${t.buffer?.toBase58() ?? "-"} sim=${t.simulation}`,
    );
    for (const p of t.problems) console.log(`      problem: ${p}`);
    for (const w of t.warnings) console.log(`      warning: ${w}`);
  }
}

function markdownReport(report: NetworkReport): string {
  const lines = [`### ${report.network.name}`, ""];
  for (const p of report.networkProblems) lines.push(`- :x: ${p}`);
  for (const w of report.networkWarnings) lines.push(`- :warning: ${w}`);
  if (report.targets.length === 0) {
    lines.push("_No targets._", "");
    return lines.join("\n");
  }
  lines.push(
    "",
    "| Program | Status | Program ID | Vault | Abort buffer | Simulation |",
    "|---|---|---|---|---|---|",
  );
  for (const t of report.targets) {
    const notes = [...t.problems, ...t.warnings].join("; ");
    lines.push(
      `| ${t.target.name} | ${t.status}${notes ? ` (${notes})` : ""} | \`${t.target.programId.toBase58()}\` | \`${t.target.authority.toBase58()}\` | ${t.buffer ? `\`${t.buffer.toBase58()}\`` : "-"} | ${t.simulation} |`,
    );
  }
  lines.push("");
  return lines.join("\n");
}

async function waitForBuffers(
  config: Config,
  network: NetworkConfig,
  commitment: Finality,
  onlyProgram: string | undefined,
): Promise<NetworkReport> {
  // getProgramAccounts can lag a confirmed write by a few seconds.
  let report = await inspectNetwork(config, network, { commitment, onlyProgram });
  for (let i = 0; i < 20 && report.targets.some((t) => t.status === "needs_buffer"); i++) {
    await new Promise((r) => setTimeout(r, 3000));
    report = await inspectNetwork(config, network, { commitment, onlyProgram });
  }
  return report;
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      config: { type: "string" },
      network: { type: "string", multiple: true },
      program: { type: "string" },
      keypair: { type: "string" },
      "priority-fee": { type: "string", default: "100000" },
      commitment: { type: "string", default: "confirmed" },
      "no-simulate": { type: "boolean", default: false },
      summary: { type: "string" },
      json: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
  });
  const command = positionals[0];
  if (values.help || !command) {
    console.log(USAGE);
    process.exit(command ? 0 : 2);
  }
  if (!["confirmed", "finalized"].includes(values.commitment!)) {
    fail("--commitment must be confirmed or finalized");
  }
  const commitment = values.commitment as Finality;
  const configPath = values.config ?? resolve(import.meta.dirname, "../../abort-targets.toml");

  let config: Config;
  try {
    config = loadConfig(configPath);
  } catch (e) {
    if (e instanceof ConfigError) fail(`config: ${e.message}`);
    throw e;
  }
  if (values.program && !config.targets.some((t) => t.name === values.program)) {
    fail(`program "${values.program}" is not in ${config.path}`);
  }
  const networks = selectNetworks(config, values.network).filter(
    (n) => !values.program || config.targets.some((t) => t.name === values.program && t.network === n.name),
  );
  if (values.program && networks.length === 0) {
    fail(`program "${values.program}" is not listed on the selected network(s)`);
  }
  const summary: string[] = [];
  let exitCode = 0;

  if (command === "check") {
    for (const network of networks) {
      const report = await inspectNetwork(config, network, {
        commitment,
        simulate: !values["no-simulate"],
        onlyProgram: values.program,
      });
      printReport(report);
      summary.push(markdownReport(report));
      if (hasProblems(report)) exitCode = 1;
    }
  } else if (command === "stage") {
    const stager = loadStagerKeypair(values.keypair);
    const priorityFee = Number(values["priority-fee"]);
    if (!Number.isFinite(priorityFee) || priorityFee < 0) fail("--priority-fee must be a number");

    for (const network of networks) {
      if (!config.targets.some((t) => t.network === network.name)) {
        console.log(`\n== ${network.name}: no targets, nothing to stage`);
        summary.push(`### ${network.name}\n\n_No targets._\n`);
        continue;
      }
      if (!network.stager) fail(`[networks.${network.name}].stager is not set`);
      if (!stager.publicKey.equals(network.stager)) {
        fail(
          `keypair ${stager.publicKey.toBase58()} is not the configured stager ${network.stager.toBase58()} for ${network.name}`,
        );
      }
      const connection = new Connection(rpcUrl(network.name), "confirmed");
      // Always confirmed here, so a buffer staged moments ago is not staged twice.
      const before = await inspectNetwork(config, network, {
        commitment: "confirmed",
        simulate: false,
        onlyProgram: values.program,
      });
      const staged: string[] = [];
      for (const r of before.targets.filter((t) => t.status === "needs_buffer")) {
        const { buffer, signature } = await stageBuffer({
          connection,
          stager,
          vault: r.target.authority,
          programId: r.target.programId,
          binary: config.binary,
          priorityFeeMicroLamports: priorityFee,
        });
        const line = `staged buffer ${buffer.toBase58()} for ${r.target.name} (vault ${r.target.authority.toBase58()}, tx ${signature})`;
        console.log(`[${network.name}] ${line}`);
        staged.push(line);
      }

      const after = staged.length > 0
        ? await waitForBuffers(config, network, commitment, values.program)
        : await inspectNetwork(config, network, { commitment, onlyProgram: values.program });
      printReport(after);
      summary.push(markdownReport(after));
      if (staged.length > 0) summary.push(staged.map((s) => `- ${s}`).join("\n") + "\n");
      if (hasProblems(after)) exitCode = 1;
    }
  } else if (command === "payload") {
    if (!values.program) fail("payload needs --program <name>");
    if (networks.length !== 1) fail("payload needs exactly one --network that lists the program");
    const network = networks[0];
    const report = await inspectNetwork(config, network, {
      commitment,
      onlyProgram: values.program,
    });
    const t = report.targets[0];
    if (t.status !== "ok" || !t.buffer) {
      printReport(report);
      fail(
        `no usable payload for ${values.program} on ${network.name} (status ${t.status}); run stage first if it needs a buffer`,
      );
    }
    const connection = new Connection(rpcUrl(network.name), commitment);
    const { blockhash } = await connection.getLatestBlockhash(commitment);
    const ix = upgradeIx(t.target.programId, t.buffer, t.target.authority);
    const base58 = payloadTransaction(ix, t.target.authority, blockhash);
    const info = {
      network: network.name,
      program: t.target.name,
      programId: t.target.programId.toBase58(),
      programData: programDataAddress(t.target.programId).toBase58(),
      multisig: t.target.multisig?.toBase58() ?? null,
      vaultIndex: t.target.vaultIndex,
      vault: t.target.authority.toBase58(),
      buffer: t.buffer.toBase58(),
      binarySha256: config.binarySha256,
      binaryLength: config.binary.length,
      simulation: t.simulation,
      transactionBase58: base58,
    };
    if (values.json) {
      console.log(JSON.stringify(info, null, 2));
    } else {
      // Never print the configured RPC URL: it may carry an API key.
      const url = network.name === "mainnet" ? "mainnet-beta" : network.name === "devnet" ? "devnet" : "<rpc-url>";
      const md = [
        `## Emergency abort: ${info.program} (${info.network})`,
        "",
        `- Program: \`${info.programId}\``,
        `- Multisig: \`${info.multisig ?? "-"}\` (vault index ${info.vaultIndex ?? "-"})`,
        `- Vault (upgrade authority, signer, spill): \`${info.vault}\``,
        `- Abort buffer: \`${info.buffer}\``,
        `- Expected buffer content: ${info.binaryLength} bytes, sha256 \`${info.binarySha256}\``,
        `- Upgrade simulation: ${info.simulation}`,
        "",
        "### Squads transaction builder import (base58)",
        "",
        "```",
        base58,
        "```",
        "",
        "### Or enter the instruction manually",
        "",
        `Program \`${ix.programId.toBase58()}\`, data (hex) \`${ix.data.toString("hex")}\``,
        "",
        "| # | Account | Writable | Signer |",
        "|---|---|---|---|",
        ...ix.keys.map(
          (k, i) => `| ${i} | \`${k.pubkey.toBase58()}\` | ${k.isWritable ? "yes" : "no"} | ${k.isSigner ? "yes" : "no"} |`,
        ),
        "",
        "### Every approver verifies before approving",
        "",
        "```sh",
        `solana account ${info.buffer} -u ${url} --commitment finalized   # owner BPFLoaderUpgradeab1e11111111111111111111111, length ${info.binaryLength + 37}`,
        `solana program dump ${info.buffer} abort.so -u ${url} --commitment finalized && wc -c abort.so && sha256sum abort.so`,
        `solana program show ${info.programId} -u ${url}   # Authority must be ${info.vault}`,
        "```",
        "",
        "Compare the instruction Squads shows (program, buffer, vault) with this page, and the hash with the one",
        "published in the README at a tagged release, not only with this output.",
        "",
      ].join("\n");
      console.log(md);
      summary.push(md);
    }
  } else {
    fail(`unknown command "${command}"\n${USAGE}`);
  }

  if (values.summary && summary.length > 0) {
    appendFileSync(values.summary, `## Emergency abort: ${command}\n\n${summary.join("\n")}\n`);
  }
  process.exit(exitCode);
}

main().catch((e) => {
  if (e instanceof ConfigError) fail(e.message);
  console.error(e instanceof Error ? (e.stack ?? e.message) : e);
  process.exit(2);
});

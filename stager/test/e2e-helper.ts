// Test-only helpers for e2e.sh.
//   exec-payload <rpc> <signer.json> <base58>   sign the payload with a stand-in vault keypair and send it
//   invoke <rpc> <payer.json> <program-id>      call the program; prints "ok" or the error
import { readFileSync } from "node:fs";
import { Connection, Keypair, PublicKey, Transaction, TransactionInstruction } from "@solana/web3.js";
import bs58 from "bs58";

const [command, rpc, keyPath, arg] = process.argv.slice(2);
const connection = new Connection(rpc, "confirmed");
const signer = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(keyPath, "utf8"))));

if (command === "exec-payload") {
  const tx = Transaction.from(bs58.decode(arg));
  tx.recentBlockhash = (await connection.getLatestBlockhash()).blockhash;
  tx.sign(signer);
  const sig = await connection.sendRawTransaction(tx.serialize());
  await connection.confirmTransaction(sig, "confirmed");
  const status = await connection.getSignatureStatus(sig);
  console.log(status.value?.err ? `err ${JSON.stringify(status.value.err)}` : "ok");
} else if (command === "invoke") {
  const tx = new Transaction().add(
    new TransactionInstruction({ programId: new PublicKey(arg), keys: [], data: Buffer.alloc(0) }),
  );
  tx.feePayer = signer.publicKey;
  tx.recentBlockhash = (await connection.getLatestBlockhash()).blockhash;
  tx.sign(signer);
  const sim = await connection.simulateTransaction(tx);
  console.log(sim.value.err ? `err ${JSON.stringify(sim.value.err)}` : "ok");
} else {
  console.error("unknown command");
  process.exit(2);
}

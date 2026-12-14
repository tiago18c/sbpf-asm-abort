# Emergency abort runbook

Replace a loader-v3 program governed by a Squads v4 multisig with the 136-byte abort binary
(`mov64 r0, 1; exit`), so every instruction to it fails with custom error `0x1` until a fix is
deployed. Program accounts and state are untouched, and the upgrade authority stays with the vault.

Abort binary: `deploy/sbpf-asm-abort.so`, 136 bytes,
sha256 `7df0cd2fe4383dcaf90d7a773cee2d1f64cd708a07248ab8979512e1d3c21754`.

## How it works

Squads executes proposals through CPI, and the runtime refuses loader-v3 `InitializeBuffer` and
`Write` under CPI (it only allows `Upgrade`, `SetAuthority`, `SetAuthorityChecked` and `Close`). So a
proposal cannot create its own buffer. Instead:

1. **Staging (ahead of time, automated).** The `Abort stage` workflow runs daily, on changes and on
   demand, and keeps one abort buffer per protected program. Each buffer is created in a single
   transaction paid by the stager key: create the account, initialise it, write the 136 bytes, hand
   its authority to the program's vault, and a memo `sbpf-abort:v1:<program id>` that binds the buffer
   to that program. The buffer lives at a fresh random address whose keypair is discarded.
2. **Incident (minutes).** A Squads proposal containing one loader-v3 `Upgrade` instruction:
   program, buffer, vault as authority and spill.

Buffers are tracked on chain only, with no state file. The tool lists loader-v3 accounts of exactly
173 bytes (37-byte header + 136) whose authority is the vault, and uses a buffer for a program only if:

- its content is exactly the abort binary;
- its oldest successful transaction was paid by the configured stager;
- that transaction's memo names the program.

Anything else under the vault (wrong content, created by someone else, bound to a program that is not
a target) is reported as a warning and never used.

Why this matters: after an upgrade consumes a buffer, nobody can recreate an account at a discarded
random address. A buffer someone else created could be recreated by them, so it is never trusted.
An approved but unexecuted proposal can therefore only deploy the bytes that were in the buffer when
it was approved. The stager key can create buffers but can never upgrade anything.

## Incident steps

1. Build the payload (no signing keys needed; any machine with Node 24 and the repo). The RPC
   endpoint comes from the environment, never from the repo: use the one in Doppler, or the public
   endpoint if Doppler is unreachable.
   ```sh
   cd stager && npm ci --ignore-scripts
   export RPC_URL_MAINNET="$(doppler secrets get RPC_URL --plain -c prd_github)"
   export RPC_API_KEY_MAINNET="$(doppler secrets get RPC_API_KEY --plain -c prd_github)"  # if set
   # or, as a fallback: export RPC_URL_MAINNET=https://api.mainnet-beta.solana.com
   node src/cli.ts payload --network mainnet --program <name>
   ```
   It checks the target live, simulates the upgrade (fee paid by the stager's account in simulation
   only, so the stager must be funded), and prints the base58 transaction, the instruction in readable
   form, and the verification commands. If it reports `needs_buffer`, run the `Abort stage` workflow
   with that program, or stage directly with the stager key:
   `node src/cli.ts stage --network mainnet --program <name> --keypair <stager.json>`.
2. In Squads, open the transaction builder and import the base58 transaction (or add the
   instruction manually from the table). Create the proposal.
3. **Every approver, before approving:**
   - Compare what Squads shows (program, buffer, vault) with the payload output.
   - Run the commands from the payload output, at `finalized` commitment: the buffer is owned by
     `BPFLoaderUpgradeab1e11111111111111111111111`, is 173 bytes, and `solana program dump` gives 136
     bytes with the sha256 above. Take the hash from this file at a tagged release, not from the tool.
   - `solana program show <program>` shows the vault as authority.
4. Approve and execute. The program fails from the next slot.
5. Reject or cancel every other open abort proposal for that program.

## Recovery

1. Deploy the fix as a normal upgrade: write a buffer, set its authority to the vault, and propose
   `Upgrade`. The programdata account keeps its original size, so no extension is needed unless the
   fix is larger than the original program.
2. Run the `Abort stage` workflow (or wait for the daily run) to stage a new abort buffer for the
   program. While a program runs the abort binary it is reported as `aborted` and gets no buffer.

## Adding a program

Add it to `abort-targets.toml` in a PR, with `program_id`, `multisig` and `vault_index` for each
network. The workflow stages its buffer once the PR is merged. Checks it runs daily per program:

- the multisig exists and is owned by Squads v4;
- the program is loader-v3, upgradeable, and its upgrade authority is the derived vault;
- a trusted buffer is bound to it, and a simulated `Upgrade` succeeds under the live feature set;
- the stager is configured and its balance is above `min_stager_balance_sol`.

Problems fail the job and trigger the alert. Foreign or spare buffers are warnings only, so nobody
can make the job fail by creating buffers under a vault.

## Setup

- Generate a stager keypair per network. Put its public key in `abort-targets.toml` (`stager`) and
  the keypair (JSON byte array) in Doppler as `STAGER_KEYPAIR`, configs `stg_github` (devnet) and
  `prd_github` (mainnet). RPC endpoints are never committed; set them in the same Doppler configs:
  - `RPC_URL`: the endpoint, with the literal placeholder `{API_KEY}` where the key goes, e.g.
    `https://<provider>/?api-key={API_KEY}`.
  - `RPC_API_KEY`: the provider key, substituted into the placeholder. It is optional: leave it unset
    if the URL needs no key, and then the URL must not contain the placeholder.

  The workflow maps these to `RPC_URL_<NETWORK>` / `RPC_API_KEY_<NETWORK>`, which is what the
  stager reads, so local runs set those directly. A private RPC is recommended, since the checks use
  `getProgramAccounts`, `getSignaturesForAddress` and `getTransaction`. Fund each stager with a small
  balance; each buffer locks about 0.0021 SOL of rent, which goes to the vault when consumed.
- Repo variables `DOPPLER_SERVICE_IDENTITY_ID` and `DOPPLER_PROJECT`; secret `ABORT_ALERT_WEBHOOK`
  (Slack-compatible) for failure alerts.
- GitHub environments `devnet` and `mainnet`, each restricted to the `master` branch.
- GitHub disables scheduled workflows after 60 days without repository activity. Keep the repo
  active or watch for the "scheduled workflow disabled" notice.

## Limits

- **Squads time lock.** If the multisig has a time lock, the abort waits that long after approval.
- **Squads v3 multisigs are not supported.**
- **Loader-v4 programs are not supported.** A program migrated to loader-v4 is reported as failing.
- **Stager key rotation:** update `stager` in the TOML and Doppler, then run the workflow. Buffers
  made by the old key are no longer trusted, so new ones are staged; close the old ones through the
  vault to recover their rent.
- **RPC history:** a buffer is trusted only while the RPC can still return its creation transaction.
  If an RPC prunes history (some devnet endpoints do), old buffers turn untrusted and are re-staged.
- **Spare or foreign buffers** can only be closed by the vault, through a `Close` proposal.

## Testing

```sh
cd stager
npm test                                   # unit tests
SOLANA_BIN=<agave 4.x>/bin npm run e2e     # local validator end-to-end
```
The end-to-end test uses a plain keypair in place of the vault. Before relying on this in
production, run a devnet drill with a real Squads multisig: stage, import, approve, execute, verify
the abort, restore.

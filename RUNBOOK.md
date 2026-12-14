# Emergency abort runbook

Replace a loader-v3 program governed by a Squads v4 multisig with the 136-byte abort binary
(`mov64 r0, 1; exit`), so every instruction to it fails with custom error `0x1` until a fix is
deployed. Program accounts and state are untouched, and the upgrade authority stays with the vault.

Abort binary: `deploy/sbpf-asm-abort.so`, 136 bytes,
sha256 `7df0cd2fe4383dcaf90d7a773cee2d1f64cd708a07248ab8979512e1d3c21754`.

## How it works

Squads executes proposals through CPI, and the runtime refuses loader-v3 `InitializeBuffer` and
`Write` under CPI (it only allows `Upgrade`, `SetAuthority`, `SetAuthorityChecked` and `Close`). So a
proposal cannot create its own buffer; a key outside the multisig has to write it first. The
`Emergency abort` workflow does that with the same shared actions used for regular Squads releases:

1. Resolve the program in `abort-targets.toml`, and check that its upgrade authority is the vault
   derived from `multisig` + `vault_index` (otherwise the upgrade could never execute).
2. [`solana-foundation/github-actions/prepare-squads-release`][psr] writes the binary to a buffer at
   a fresh random address (its keypair is deleted) and hands the buffer authority to the vault.
3. The workflow reads the buffer back and checks it holds exactly the pinned binary with the vault
   as authority.
4. [`solana-foundation/squads-program-action`][spa] exports the loader-v3 `Upgrade` transaction
   (program, buffer, vault as authority and spill) for the Squads transaction builder.

The deployer key can create buffers but can never upgrade anything: only the vault can, through an
approved proposal. Every run writes a new buffer that nothing else references, and nobody can
recreate an account at a deleted random address, so an approved proposal can only deploy the bytes
the approvers checked.

[psr]: https://github.com/solana-foundation/github-actions/tree/main/prepare-squads-release
[spa]: https://github.com/solana-foundation/squads-program-action

## Incident steps

1. Actions → **Emergency abort** → Run workflow: pick the network and type the program name from
   `abort-targets.toml`. The run takes a few minutes.
2. In the run summary, copy the base58 transaction. In Squads, open the transaction builder, import
   it and create the proposal.
3. **Every approver, before approving:**
   - Squads shows one BPF Loader Upgrade of the program, from the buffer in the summary.
   - Run the commands from the summary, at `finalized` commitment: the buffer's authority is the
     vault, and `solana program dump` gives 136 bytes with the sha256 above. Take the hash from this
     file at a tagged release, not from the summary.
   - `solana program show <program>` shows the vault as authority.
4. Approve and execute. The program fails from the next slot.
5. Reject or cancel any other open abort proposal for that program.

**If GitHub Actions is unavailable**, do the same by hand with an Agave 4.x CLI (3.x cannot read
the SBPFv3 binary) and any funded key:

```sh
solana program write-buffer deploy/sbpf-asm-abort.so -u <rpc> -k <payer.json>   # prints the buffer
solana program set-buffer-authority <buffer> --new-buffer-authority <vault> -u <rpc> -k <payer.json>
```

Then create the upgrade with Squads' program upgrade flow (in the Developers section), giving the
buffer and the vault as spill, and verify as in step 3.

## Recovery

Deploy the fix as a normal upgrade through Squads. The programdata account keeps its original size,
so no extension is needed unless the fix is larger than the original program. Close buffers left by
extra runs through a vault `Close` proposal to recover their rent (about 0.002 SOL each).

## Adding a program

Add it to `abort-targets.toml` in a PR, with `program_id`, `multisig` and `vault_index` for each
network. On merge, and then daily, the health check confirms for every target:

- the program is loader-v3 and upgradeable, with the derived vault as its upgrade authority;
- whether it currently runs the abort binary (reported as `ABORTED`, a warning);
- the deployer key's balance is above 0.05 SOL.

Failures trigger the alert.

## Setup

- Doppler configs `stg_github` (devnet) and `prd_github` (mainnet), each with:
  - `DEPLOYER_KEYPAIR`: a dedicated keypair (JSON byte array) that pays for buffers. It needs no
    Squads membership. Fund it with a small balance.
  - `RPC_URL`: the endpoint, with the literal placeholder `{API_KEY}` where the key goes, e.g.
    `https://<provider>/?api-key={API_KEY}`. The shared actions put the URL into shell commands
    unquoted, so it may only contain `A-Za-z0-9._~:/?=%+-` (no `&`).
  - `RPC_API_KEY`: the provider key, substituted into the placeholder verbatim. Optional: leave it
    unset if the URL needs no key, and then the URL must not contain the placeholder.
- Repo variables `DOPPLER_SERVICE_IDENTITY_ID` and `DOPPLER_PROJECT`; secret `ABORT_ALERT_WEBHOOK`
  (Slack-compatible) for failure alerts.
- GitHub environments `devnet` and `mainnet`, each restricted to the `master` branch.
- GitHub disables scheduled workflows after 60 days without repository activity. Keep the repo
  active or watch for the "scheduled workflow disabled" notice.

## Limits

- **Squads time lock.** If the multisig has a time lock, the abort waits that long after approval.
- **Squads v3 multisigs are not supported.**
- **Loader-v4 programs are not supported.** The health check reports them as failing.
- **The proposal is created by hand.** `squads-program-action` can create the vault transaction
  itself, but not the proposal, so the workflow only exports the transaction.

## Testing

```sh
python3 -m unittest discover -s scripts   # targets file parsing and buffer checks
python3 scripts/targets.py validate
```

Before relying on this in production, run a devnet drill with a real Squads multisig: run the
workflow, import, approve, execute, verify the abort, restore.

# sbpf-asm-abort

A 136 byte emergency abort program. Shut down any upgradable program in the case of an emergency and fail all transactions that invoke it until updated with a fix. Deployable in a single transaction with zero protocol changes. You can just do things.

Created with [sbpf](https://github.com/deanmlittle/sbpf)

## Emergency use with Squads

Binary: `deploy/sbpf-asm-abort.so`, 136 bytes, sha256 `7df0cd2fe4383dcaf90d7a773cee2d1f64cd708a07248ab8979512e1d3c21754`.

Programs to protect are listed in [`abort-targets.toml`](abort-targets.toml). The `Emergency abort` workflow writes the abort buffer for a program, owned by its Squads vault, and exports the Upgrade transaction for the Squads transaction builder; a daily check confirms every listed program can still be aborted. See [RUNBOOK.md](RUNBOOK.md).

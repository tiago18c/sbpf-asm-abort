#!/usr/bin/env bash
# End-to-end test on a local validator. Needs an Agave CLI/validator that supports SBPFv3
# (4.x). Point SOLANA_BIN at its bin directory if it is not first on PATH.
#
# A plain keypair stands in for the Squads vault (allow_plain_authority on the "localnet"
# network); the Squads import/approve/execute path is covered by the devnet drill instead.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
STAGER_DIR="$(dirname "$HERE")"
REPO="$(dirname "$STAGER_DIR")"
BIN="${SOLANA_BIN:+$SOLANA_BIN/}"
WORK="$(mktemp -d)"
PORT="${E2E_RPC_PORT:-18899}"
URL="http://127.0.0.1:$PORT"
SOL="${BIN}solana -u $URL"
CLI="node $STAGER_DIR/src/cli.ts"
HELPER="node $HERE/e2e-helper.ts"

cleanup() { [ -n "${VALIDATOR_PID:-}" ] && kill "$VALIDATOR_PID" 2>/dev/null || true; rm -rf "$WORK"; }
trap cleanup EXIT

pass() { echo "  ok: $*"; }
die() { echo "  FAIL: $*" >&2; exit 1; }

echo "== starting validator ($(${BIN}solana --version))"
"${BIN}solana-test-validator" --ledger "$WORK/ledger" --rpc-port "$PORT" --faucet-port $((PORT + 1001)) \
  --gossip-port $((PORT - 898)) --dynamic-port-range $((PORT - 897))-$((PORT - 860)) --quiet >"$WORK/validator.log" 2>&1 &
VALIDATOR_PID=$!
for _ in $(seq 60); do $SOL cluster-version >/dev/null 2>&1 && break; sleep 1; done
$SOL cluster-version >/dev/null || die "validator did not start"

cd "$WORK"
for k in payer stager vault prog_a prog_b other; do "${BIN}solana-keygen" new --no-bip39-passphrase -s -o "$k.json" >/dev/null; done
pk() { "${BIN}solana-keygen" pubkey "$1.json"; }
$SOL airdrop 50 "$(pk payer)" >/dev/null
$SOL airdrop 2 "$(pk stager)" >/dev/null
$SOL airdrop 2 "$(pk vault)" >/dev/null

# A "healthy" program: the abort binary with `mov64 r0, 1` patched to `mov64 r0, 0`.
cp "$REPO/deploy/sbpf-asm-abort.so" ok.so
printf '\x00' | dd of=ok.so bs=1 seek=$((0x7c)) conv=notrunc status=none
for p in prog_a prog_b; do
  $SOL program deploy ok.so --keypair payer.json --program-id "$p.json" --upgrade-authority vault.json >"$WORK/deploy-$p.log" 2>&1
done
sleep 2
[ "$($HELPER invoke "$URL" payer.json "$(pk prog_a)")" = ok ] || die "prog_a should succeed before abort"
pass "two healthy programs deployed with the stand-in vault as upgrade authority"

cat >targets.toml <<EOF
[binary]
path = "$REPO/deploy/sbpf-asm-abort.so"
sha256 = "7df0cd2fe4383dcaf90d7a773cee2d1f64cd708a07248ab8979512e1d3c21754"

[networks.localnet]
stager = "$(pk stager)"
allow_plain_authority = true

[programs.alpha]
localnet = { program_id = "$(pk prog_a)", upgrade_authority = "$(pk vault)" }

[programs.beta]
localnet = { program_id = "$(pk prog_b)", upgrade_authority = "$(pk vault)" }
EOF
C="--config targets.toml"
export RPC_URL_LOCALNET="$URL"
count_buffers() { $SOL program show --buffers --buffer-authority "$(pk vault)" | grep -c "$(pk vault)" || true; }

echo "== check before staging"
if $CLI check $C >check0.log; then die "check should fail before staging"; fi
[ "$(grep -c NEEDS_BUFFER check0.log)" = 2 ] || { cat check0.log; die "expected 2 NEEDS_BUFFER"; }
pass "check exits 1 with both programs NEEDS_BUFFER"

echo "== stage"
$CLI stage $C --keypair stager.json --priority-fee 0 --program beta >stage0.log || { cat stage0.log; die "stage --program beta failed"; }
[ "$(grep -c 'staged buffer' stage0.log)" = 1 ] && grep -q '  OK .*beta' stage0.log || { cat stage0.log; die "stage --program beta must give beta its own buffer"; }
pass "stage --program beta stages exactly one buffer, bound to beta"
$CLI stage $C --keypair stager.json --priority-fee 0 >stage1.log || { cat stage1.log; die "stage failed"; }
[ "$(grep -c 'staged buffer' stage1.log)" = 1 ] && grep -q 'staged buffer .* for alpha' stage1.log || { cat stage1.log; die "expected 1 buffer staged for alpha"; }
[ "$(grep -c '  OK ' stage1.log)" = 2 ] || { cat stage1.log; die "expected 2 OK after staging"; }
grep -q 'sim=ok' stage1.log || die "expected upgrade simulation ok"
[ "$(count_buffers)" = 2 ] || die "expected 2 buffers on chain"
pass "full stage adds alpha's buffer; both OK, simulation ok"

$CLI stage $C --keypair stager.json --priority-fee 0 >stage2.log || { cat stage2.log; die "second stage failed"; }
! grep -q 'staged buffer' stage2.log || die "second stage should be a no-op"
[ "$(count_buffers)" = 2 ] || die "still expected 2 buffers"
pass "re-running stage is a no-op"

$CLI stage $C --keypair payer.json >/dev/null 2>&1 && die "stage must refuse a non-configured keypair"
pass "stage refuses a keypair that is not the configured stager"

echo "== emergency: payload -> execute -> program aborts"
$CLI payload $C --network localnet --program alpha >payload.md
grep -q 'Squads transaction builder import' payload.md || die "markdown payload missing"
TX="$($CLI payload $C --network localnet --program alpha --json | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).transactionBase58))')"
[ "$($HELPER exec-payload "$URL" vault.json "$TX")" = ok ] || die "upgrade payload failed"
sleep 2
RESULT="$($HELPER invoke "$URL" payer.json "$(pk prog_a)")"
echo "$RESULT" | grep -q '"Custom":1' || die "prog_a should fail with custom error 1, got: $RESULT"
[ "$($HELPER invoke "$URL" payer.json "$(pk prog_b)")" = ok ] || die "prog_b must be unaffected"
pass "alpha now fails with custom error 1; beta unaffected"

$CLI check $C >check1.log || { cat check1.log; die "check should pass with alpha aborted"; }
grep -q 'ABORTED .*alpha' check1.log || die "alpha should report ABORTED"
grep -q '  OK .*beta' check1.log || die "beta should keep its buffer"
[ "$(count_buffers)" = 1 ] || die "expected 1 buffer left"
pass "check reports alpha ABORTED and beta still OK with its own buffer"

echo "== recovery: restore alpha, then re-stage"
FIX="$($SOL program write-buffer ok.so --keypair payer.json --output json | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).buffer))')"
$SOL program set-buffer-authority "$FIX" --keypair payer.json --new-buffer-authority "$(pk vault)" >/dev/null
$SOL program upgrade "$FIX" "$(pk prog_a)" --keypair payer.json --upgrade-authority vault.json >/dev/null
sleep 2
[ "$($HELPER invoke "$URL" payer.json "$(pk prog_a)")" = ok ] || die "alpha should be restored"
if $CLI check $C >check2.log; then die "alpha should need a buffer again"; fi
grep -q 'NEEDS_BUFFER .*alpha' check2.log && grep -q '  OK .*beta' check2.log || { cat check2.log; die "expected alpha NEEDS_BUFFER, beta OK"; }
$CLI stage $C --keypair stager.json --priority-fee 0 >stage3.log || { cat stage3.log; die "re-stage failed"; }
[ "$(grep -c 'staged buffer' stage3.log)" = 1 ] || die "expected exactly 1 new buffer"
pass "alpha restored by a normal upgrade, re-staged with one new buffer"

echo "== detection: foreign buffers under the vault"
new_buffer() { $SOL program write-buffer "$1" --keypair payer.json --output json | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).buffer))'; }
BAD="$(new_buffer ok.so)"
$SOL program set-buffer-authority "$BAD" --keypair payer.json --new-buffer-authority "$(pk vault)" >/dev/null
MIMIC="$(new_buffer "$REPO/deploy/sbpf-asm-abort.so")"
$SOL program set-buffer-authority "$MIMIC" --keypair payer.json --new-buffer-authority "$(pk vault)" >/dev/null
sleep 2
$CLI check $C >check3.log || { cat check3.log; die "foreign buffers must not break check"; }
grep -q "buffer $BAD .*different content" check3.log || { cat check3.log; die "wrong-content buffer not reported"; }
grep -q "buffer $MIMIC .*not trusted" check3.log || { cat check3.log; die "third-party abort buffer not reported"; }
! grep -q "buffer=$MIMIC" check3.log || die "third-party buffer must never be assigned"
for b in "$BAD" "$MIMIC"; do $SOL program close "$b" --keypair payer.json --authority vault.json --recipient "$(pk vault)" >/dev/null; done
pass "foreign buffers (wrong content, or right content from another creator) are reported and never assigned"

echo "== detection: upgrade authority drift"
$SOL program set-upgrade-authority "$(pk prog_b)" --keypair payer.json --upgrade-authority vault.json \
  --new-upgrade-authority "$(pk other)" --skip-new-upgrade-authority-signer-check >/dev/null
if $CLI check $C >check4.log; then die "check should flag authority drift"; fi
grep -q 'FAIL .*beta' check4.log && grep -q 'upgrade authority is' check4.log || { cat check4.log; die "drift not reported"; }
pass "authority drift on beta is reported as FAIL"

echo "== all e2e checks passed"

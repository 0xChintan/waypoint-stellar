#!/usr/bin/env bash
# Deploy Waypoint to Stellar testnet and write backend/.env.
#
# Creates and funds testnet identities (Friendbot), builds the contracts,
# uploads the vault code, deploys the platform factory, and has the merchant
# create their vault through it (so the vault follows the factory's fleet
# code, CAP-85). Then issues a demo stablecoin (DUSD) with its Stellar Asset
# Contract, funds a demo payer, and sets the operator's daily caps.
#
# Safe to re-run: identities are reused; a fresh factory and vault are deployed each run.
# UPGRADE_DELAY (seconds, default 300) is the factory's fleet-upgrade timelock.
# Testnet only. Never point this at mainnet keys.
set -euo pipefail
[ -f "$HOME/.cargo/env" ] && . "$HOME/.cargo/env"  # rustup installs here; not every shell loads it

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
NETWORK="${NETWORK:-testnet}"
RPC_URL="${RPC_URL:-https://soroban-testnet.stellar.org}"
PASSPHRASE="${NETWORK_PASSPHRASE:-Test SDF Network ; September 2015}"
PREFIX="${WAYPOINT_KEY_PREFIX:-waypoint}"
VAULT_WASM="$ROOT/target/wasm32v1-none/release/waypoint_vault.wasm"
FACTORY_WASM="$ROOT/target/wasm32v1-none/release/waypoint_factory.wasm"
UPGRADE_DELAY="${UPGRADE_DELAY:-300}"

say() { printf '\033[1;36m▸ %s\033[0m\n' "$*"; }
fail() { printf '\033[1;31m✗ %s\033[0m\n' "$*" >&2; exit 1; }

# ---------------------------------------------------------------- prerequisites
command -v stellar >/dev/null || fail "Stellar CLI not found. Install v30.0.1+: https://developers.stellar.org/docs/tools/cli"
command -v cargo >/dev/null || fail "Rust not found. Install: https://rustup.rs (then: rustup target add wasm32v1-none)"
command -v node >/dev/null || fail "Node.js not found. Install Node 22.13 or later."
cli_major="$(stellar --version | head -1 | awk '{print $2}' | cut -d. -f1)"
[ "${cli_major:-0}" -ge 30 ] || fail "Stellar CLI 30.0.1+ required (found $(stellar --version | head -1))"
[ "$NETWORK" = "testnet" ] || fail "This script only deploys to testnet."

# ---------------------------------------------------------------- identities
identity() {
  local name="$PREFIX-$1"
  if ! stellar keys address "$name" >/dev/null 2>&1; then
    stellar keys generate "$name" --network "$NETWORK" --fund >/dev/null 2>&1
  else
    # Re-fund in case testnet was reset; Friendbot refuses already-funded accounts.
    stellar keys fund "$name" --network "$NETWORK" >/dev/null 2>&1 || true
  fi
  stellar keys address "$name"
}

say "Creating and funding testnet identities ($PREFIX-*)"
PLATFORM="$(identity platform)"
ADMIN="$(identity admin)"
OPERATOR="$(identity operator)"
TREASURY="$(identity treasury)"
PAYER="$(identity payer)"
ISSUER="$(identity issuer)"
echo "  platform $PLATFORM"
echo "  admin    $ADMIN"
echo "  operator $OPERATOR"
echo "  treasury $TREASURY"
echo "  payer    $PAYER"

# ---------------------------------------------------------------- contract
say "Building the contracts"
(cd "$ROOT" && stellar contract build >/dev/null 2>&1) || fail "stellar contract build failed (run it in $ROOT to see why)"
[ -f "$VAULT_WASM" ] && [ -f "$FACTORY_WASM" ] || fail "missing contract wasm in target/wasm32v1-none/release"

START_LEDGER="$(curl -s -X POST -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"getLatestLedger"}' "$RPC_URL" |
  node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).result.sequence))')"

say "Uploading the vault code and deploying the platform factory (fleet timelock: ${UPGRADE_DELAY}s)"
VAULT_WASM_HASH="$(stellar contract upload --wasm "$VAULT_WASM" --source "$PREFIX-platform" --network "$NETWORK" 2>/dev/null | tail -1)"
[[ "$VAULT_WASM_HASH" =~ ^[0-9a-f]{64}$ ]] || fail "uploading the vault wasm failed: $VAULT_WASM_HASH"
FACTORY_ID="$(stellar contract deploy --wasm "$FACTORY_WASM" --source "$PREFIX-platform" --network "$NETWORK" \
  -- --admin "$PLATFORM" --vault_wasm "$VAULT_WASM_HASH" --upgrade_delay "$UPGRADE_DELAY" 2>/dev/null | tail -1)"
[[ "$FACTORY_ID" == C* ]] || fail "factory deploy did not return a contract id: $FACTORY_ID"
echo "  vault code $VAULT_WASM_HASH"
echo "  factory    $FACTORY_ID"

say "Merchant creates their vault through the factory"
SALT="$(node -e 'console.log(require("crypto").randomBytes(32).toString("hex"))')"
VAULT_ID="$(stellar contract invoke --id "$FACTORY_ID" --source "$PREFIX-admin" --network "$NETWORK" \
  -- create_vault --admin "$ADMIN" --operator "$OPERATOR" --treasury "$TREASURY" --salt "$SALT" 2>/dev/null | tail -1 | tr -d '"')"
[[ "$VAULT_ID" == C* ]] || fail "create_vault did not return a contract id: $VAULT_ID"
echo "  vault      $VAULT_ID"

# ---------------------------------------------------------------- assets
say "Setting up assets (XLM and demo stablecoin DUSD)"
XLM_SAC="$(stellar contract id asset --asset native --network "$NETWORK")"
DUSD="DUSD:$ISSUER"
DUSD_SAC="$(stellar contract asset deploy --asset "$DUSD" --source "$PREFIX-issuer" --network "$NETWORK" 2>/dev/null | tail -1 || true)"
[[ "$DUSD_SAC" == C* ]] || DUSD_SAC="$(stellar contract id asset --asset "$DUSD" --network "$NETWORK")"
echo "  XLM  SAC $XLM_SAC"
echo "  DUSD SAC $DUSD_SAC"

# Classic accounts need a trustline to hold DUSD; the vault (a contract) does not.
for who in payer treasury; do
  stellar tx new change-trust --source "$PREFIX-$who" --line "$DUSD" --network "$NETWORK" >/dev/null 2>&1 || true
done
stellar contract invoke --id "$DUSD_SAC" --source "$PREFIX-issuer" --network "$NETWORK" \
  -- mint --to "$PAYER" --amount 100000000000 >/dev/null 2>&1 || fail "minting DUSD to the payer failed"

say "Setting operator daily caps (500 XLM, 1000 DUSD)"
stellar contract invoke --id "$VAULT_ID" --source "$PREFIX-admin" --network "$NETWORK" \
  -- set_daily_cap --token "$XLM_SAC" --cap 5000000000 >/dev/null 2>&1 || fail "set_daily_cap XLM failed"
stellar contract invoke --id "$VAULT_ID" --source "$PREFIX-admin" --network "$NETWORK" \
  -- set_daily_cap --token "$DUSD_SAC" --cap 10000000000 >/dev/null 2>&1 || fail "set_daily_cap DUSD failed"

# ---------------------------------------------------------------- config
say "Writing backend/.env (testnet keys; git-ignored)"
WEBHOOK_SECRET="$(node -e 'console.log(require("crypto").randomBytes(24).toString("hex"))')"
cat >"$ROOT/backend/.env" <<EOF
# Generated by scripts/deploy.sh on $(date -u +%Y-%m-%dT%H:%M:%SZ). Testnet only.
NETWORK=$NETWORK
RPC_URL=$RPC_URL
NETWORK_PASSPHRASE="$PASSPHRASE"
VAULT_ID=$VAULT_ID
FACTORY_ID=$FACTORY_ID
ASSETS=XLM:$XLM_SAC:7,DUSD:$DUSD_SAC:7
START_LEDGER=$START_LEDGER
PLATFORM=$PLATFORM
ADMIN=$ADMIN
OPERATOR=$OPERATOR
TREASURY=$TREASURY
OPERATOR_SECRET=$(stellar keys secret "$PREFIX-operator")
DEMO_PAYER_SECRET=$(stellar keys secret "$PREFIX-payer")
WEBHOOK_SECRET=$WEBHOOK_SECRET
PORT=${PORT:-8787}
EOF

mkdir -p "$ROOT/.demo"
cat >"$ROOT/.demo/deploy.json" <<EOF
{
  "network": "$NETWORK",
  "vault": "$VAULT_ID",
  "factory": "$FACTORY_ID",
  "vaultWasm": "$VAULT_WASM_HASH",
  "upgradeDelay": $UPGRADE_DELAY,
  "platform": "$PLATFORM",
  "assets": { "XLM": "$XLM_SAC", "DUSD": "$DUSD_SAC" },
  "admin": "$ADMIN",
  "operator": "$OPERATOR",
  "treasury": "$TREASURY",
  "payer": "$PAYER",
  "startLedger": $START_LEDGER
}
EOF

say "Deployed. Vault: https://stellar.expert/explorer/testnet/contract/$VAULT_ID"

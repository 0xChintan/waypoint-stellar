#!/usr/bin/env bash
# Platform tools for the Waypoint factory (testnet). Reads backend/.env.
#
#   scripts/fleet.sh status               fleet code, pending upgrade, and each known vault's version
#   scripts/fleet.sh add-merchant NAME    new merchant identity + its own vault from the factory
#   scripts/fleet.sh propose              build, upload this repo's vault code, propose it to the fleet
#   scripts/fleet.sh apply                apply the proposal once the timelock has passed (any key can)
#   scripts/fleet.sh pin VAULT KEY        a merchant opts out: pin VAULT (KEY = its admin identity) to its current code
set -euo pipefail
[ -f "$HOME/.cargo/env" ] && . "$HOME/.cargo/env"

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
[ -f "$ROOT/backend/.env" ] || { echo "Run scripts/deploy.sh first." >&2; exit 1; }
set -a; . "$ROOT/backend/.env"; set +a
[ -n "${FACTORY_ID:-}" ] || { echo "backend/.env has no FACTORY_ID; redeploy with scripts/deploy.sh." >&2; exit 1; }
PREFIX="${WAYPOINT_KEY_PREFIX:-waypoint}"
NET="${NETWORK:-testnet}"
VAULTS_FILE="$ROOT/.demo/fleet-vaults.txt"   # vaults created with add-merchant (git-ignored)

say() { printf '\033[1;36m▸ %s\033[0m\n' "$*"; }
view() { stellar contract invoke --id "$1" --source "$PREFIX-payer" --network "$NET" --send=no -- "${@:2}" 2>/dev/null | tail -1 | tr -d '"'; }
call() { # identity, contract, fn args... ; prints the tx hash
  stellar contract invoke --id "$2" --source "$1" --network "$NET" -- "${@:3}" 2>&1 |
    tee /dev/stderr | grep -oE 'tx/[0-9a-f]{64}' | head -1 | cut -d/ -f2
}

vaults() { echo "$VAULT_ID"; [ -f "$VAULTS_FILE" ] && cat "$VAULTS_FILE"; true; }

case "${1:-status}" in
status)
  say "Factory $FACTORY_ID"
  echo "  fleet code   $(view "$FACTORY_ID" vault_wasm)"
  echo "  timelock     $(view "$FACTORY_ID" upgrade_delay)s"
  echo "  vaults       $(view "$FACTORY_ID" vault_count)"
  echo "  pending      $(view "$FACTORY_ID" pending_upgrade)"
  say "Vaults"
  for v in $(vaults); do echo "  $v  version $(view "$v" version)"; done
  ;;
add-merchant)
  name="${2:?usage: fleet.sh add-merchant NAME}"
  id="$PREFIX-merchant-$name"
  stellar keys address "$id" >/dev/null 2>&1 || stellar keys generate "$id" --network "$NET" --fund >/dev/null 2>&1
  addr="$(stellar keys address "$id")"
  salt="$(node -e 'console.log(require("crypto").randomBytes(32).toString("hex"))')"
  say "Merchant $name ($addr) creates a vault through the factory"
  vault="$(stellar contract invoke --id "$FACTORY_ID" --source "$id" --network "$NET" \
    -- create_vault --admin "$addr" --operator "$addr" --treasury "$addr" --salt "$salt" 2>/dev/null | tail -1 | tr -d '"')"
  [[ "$vault" == C* ]] || { echo "create_vault failed: $vault" >&2; exit 1; }
  mkdir -p "$ROOT/.demo"; echo "$vault" >>"$VAULTS_FILE"
  echo "  vault $vault (admin identity: $id)"
  ;;
propose)
  say "Building and uploading this repo's vault code"
  (cd "$ROOT" && stellar contract build >/dev/null 2>&1)
  hash="$(stellar contract upload --wasm "$ROOT/target/wasm32v1-none/release/waypoint_vault.wasm" \
    --source "$PREFIX-platform" --network "$NET" 2>/dev/null | tail -1)"
  echo "  code $hash"
  say "Platform proposes it to the fleet"
  tx="$(call "$PREFIX-platform" "$FACTORY_ID" propose_upgrade --wasm_hash "$hash" 2>/dev/null)"
  echo "  tx $tx"
  echo "  pending $(view "$FACTORY_ID" pending_upgrade)"
  ;;
apply)
  say "Applying the fleet upgrade (signed by the demo payer: anyone can apply after the timelock)"
  tx="$(call "$PREFIX-payer" "$FACTORY_ID" apply_upgrade 2>/dev/null)"
  echo "  tx $tx"
  "$0" status
  ;;
pin)
  vault="${2:?usage: fleet.sh pin VAULT ADMIN_IDENTITY}"; key="${3:?usage: fleet.sh pin VAULT ADMIN_IDENTITY}"
  current="$(view "$FACTORY_ID" vault_wasm)"
  say "Pinning $vault to $current (opting out of the pending upgrade)"
  tx="$(call "$key" "$vault" pin --wasm_hash "$current" 2>/dev/null)"
  echo "  tx $tx"
  ;;
*)
  sed -n '2,9p' "$0"; exit 1 ;;
esac

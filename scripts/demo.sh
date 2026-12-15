#!/usr/bin/env bash
# One command: deploy (first run), build, start, seed, and print where to look.
#
#   npm run demo            # first run deploys to testnet; later runs reuse the deployment
#   FRESH=1 npm run demo    # force a new vault
#
# Stop with Ctrl+C.
set -euo pipefail
[ -f "$HOME/.cargo/env" ] && . "$HOME/.cargo/env"  # rustup installs here; not every shell loads it

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
PORT="${PORT:-8787}"
BASE="http://127.0.0.1:$PORT"

say() { printf '\n\033[1;32m== %s\033[0m\n' "$*"; }
fail() { printf '\033[1;31m✗ %s\033[0m\n' "$*" >&2; exit 1; }

# ---------------------------------------------------------------- prerequisites
say "Checking prerequisites"
command -v node >/dev/null || fail "Node.js 22.13+ is required"
node -e 'const [a,b]=process.versions.node.split(".").map(Number); process.exit(a>22||(a===22&&b>=13)?0:1)' \
  || fail "Node.js 22.13+ is required (found $(node -v)); node:sqlite is used for storage"
command -v stellar >/dev/null || fail "Stellar CLI 30.0.1+ is required: https://developers.stellar.org/docs/tools/cli (macOS: brew install stellar-cli)"
command -v cargo >/dev/null || fail "Rust is required: https://rustup.rs"
if command -v rustup >/dev/null && ! rustup target list --installed | grep -q wasm32v1-none; then
  echo "Adding the wasm32v1-none Rust target"; rustup target add wasm32v1-none
fi
echo "node $(node -v) · $(stellar --version | head -1) · $(cargo --version)"

# ---------------------------------------------------------------- install + deploy
if [ ! -d node_modules ]; then
  say "Installing npm dependencies"
  npm install --no-audit --no-fund
fi

DEPLOYED_NOW=0
if [ "${FRESH:-0}" = "1" ] || [ ! -f backend/.env ]; then
  say "Deploying to Stellar testnet"
  bash scripts/deploy.sh
  DEPLOYED_NOW=1
else
  say "Reusing the deployment in backend/.env (FRESH=1 to redeploy)"
fi

say "Building the frontend"
npm run build -w frontend --silent

# ---------------------------------------------------------------- start
if curl -sf "$BASE/api/health" >/dev/null 2>&1; then
  fail "Something is already listening on port $PORT. Stop it or set PORT=..."
fi
say "Starting Waypoint on $BASE"
(cd backend && exec node --import tsx src/server.ts) &
SERVER=$!
trap 'kill $SERVER 2>/dev/null || true' EXIT INT TERM
for _ in $(seq 1 60); do curl -sf "$BASE/api/health" >/dev/null 2>&1 && break; sleep 0.5; done
curl -sf "$BASE/api/health" >/dev/null || fail "The server did not start"

json() { node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);console.log(eval(process.argv[1]))})' "$1"; }
post() { curl -sf -X POST "$BASE/api/$1" -H 'content-type: application/json' -d "$2"; }

# ---------------------------------------------------------------- seed (first deploy only)
if [ "$DEPLOYED_NOW" = "1" ]; then
  set -a; . backend/.env; set +a
  XLM_SAC="$(echo "$ASSETS" | tr ',' '\n' | grep '^XLM:' | cut -d: -f2)"
  DUSD_SAC="$(echo "$ASSETS" | tr ',' '\n' | grep '^DUSD:' | cut -d: -f2)"

  say "Seeding demo data"
  INV1="$(post invoices '{"amount":"25","asset":"DUSD","description":"Order #1 - 5 bags of coffee"}')"
  INV2="$(post invoices '{"amount":"12.5","asset":"XLM","description":"Order #2 - pour-over kit"}')"
  post invoices '{"amount":"120","asset":"DUSD","description":"Wholesale order - pay me from the checkout page"}' >/dev/null
  post customers '{"label":"Acme Cafe"}' >/dev/null
  W1="$(echo "$INV1" | json j.depositAddress)"; ID1="$(echo "$INV1" | json j.id)"
  W2="$(echo "$INV2" | json j.depositAddress)"; ID2="$(echo "$INV2" | json j.id)"
  echo "$ID1 (25 DUSD)   deposit address $W1"
  echo "$ID2 (12.5 XLM)  deposit address $W2"

  pay() { # token, to, units
    stellar contract invoke --id "$1" --source "${WAYPOINT_KEY_PREFIX:-waypoint}-payer" --network testnet \
      -- transfer --from "${WAYPOINT_KEY_PREFIX:-waypoint}-payer" --to "$2" --amount "$3" 2>&1 | grep -o 'tx/[0-9a-f]*' | head -1 | cut -d/ -f2
  }
  echo "Paying $ID1 from the CLI to its W... address"
  echo "  tx $(pay "$DUSD_SAC" "$W1" 250000000)"
  echo "Paying $ID2 from the CLI to its W... address"
  echo "  tx $(pay "$XLM_SAC" "$W2" 125000000)"
  echo "Sending 3 DUSD to the plain vault address (no deposit id) -> lands in Needs review"
  echo "  tx $(pay "$DUSD_SAC" "$VAULT_ID" 30000000)"
  echo "Waiting for the indexer..."
  sleep 8
fi

# ---------------------------------------------------------------- summary
VAULT_ID="$(curl -s "$BASE/api/config" | json j.vaultId)"
PENDING="$(curl -s "$BASE/api/invoices" | json 'j.filter(i=>i.status==="pending").map(i=>i.id)[0] ?? ""')"
say "Waypoint is running"
curl -s "$BASE/api/invoices" | json 'j.map(i=>`  ${i.id.padEnd(9)} ${(i.amount+" "+i.asset).padEnd(12)} ${i.status}`).join("\n")'
echo
echo "  Dashboard : $BASE"
[ -n "$PENDING" ] && echo "  Checkout  : $BASE/pay/$PENDING   (pay it with the demo payer or a testnet wallet)"
echo "  Vault     : https://stellar.expert/explorer/testnet/contract/$VAULT_ID"
FACTORY_ID="$(curl -s "$BASE/api/config" | json 'j.factoryId ?? ""')"
[ -n "$FACTORY_ID" ] && echo "  Factory   : https://stellar.expert/explorer/testnet/contract/$FACTORY_ID   (scripts/fleet.sh status)"
echo
echo "Ctrl+C to stop."
wait "$SERVER"

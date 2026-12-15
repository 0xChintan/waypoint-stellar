#!/usr/bin/env bash
# Run the example coffee shop (examples/shop) next to Waypoint, on your existing deployment.
# Waypoint sends its webhooks to the shop, which verifies them with @waypoint/sdk.
#
#   npm run shop            # needs a deployment: run `npm run demo` (or `npm run deploy`) once first
#
# Stop with Ctrl+C.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
WAYPOINT_PORT="${WAYPOINT_PORT:-8787}"
SHOP_PORT="${SHOP_PORT:-4000}"
WAYPOINT="http://127.0.0.1:$WAYPOINT_PORT"
SHOP="http://127.0.0.1:$SHOP_PORT"

say() { printf '\n\033[1;32m== %s\033[0m\n' "$*"; }
fail() { printf '\033[1;31m✗ %s\033[0m\n' "$*" >&2; exit 1; }
up() { curl -s -o /dev/null "$1" 2>/dev/null; }

[ -f backend/.env ] || fail "No deployment yet. Run \`npm run demo\` (or \`npm run deploy\`) once first."
[ -e node_modules/@waypoint/sdk ] || npm install --no-audit --no-fund
up "$WAYPOINT" && fail "Something is already listening on port $WAYPOINT_PORT. Stop it or set WAYPOINT_PORT=..."
up "$SHOP" && fail "Something is already listening on port $SHOP_PORT. Stop it or set SHOP_PORT=..."
WEBHOOK_SECRET="$(grep -E '^WEBHOOK_SECRET=' backend/.env | cut -d= -f2-)"

say "Building the frontend"
npm run build -w frontend --silent

say "Starting Waypoint on $WAYPOINT (webhooks go to the shop)"
(cd backend && PORT="$WAYPOINT_PORT" WEBHOOK_URL="$SHOP/webhooks/waypoint" exec node --import tsx src/server.ts) &
SERVER=$!
say "Starting the coffee shop on $SHOP"
(cd examples/shop && WAYPOINT_URL="$WAYPOINT" WEBHOOK_SECRET="$WEBHOOK_SECRET" SHOP_PORT="$SHOP_PORT" exec node --import tsx src/server.ts) &
SHOP_PID=$!
trap 'kill $SERVER $SHOP_PID 2>/dev/null || true' EXIT INT TERM

for _ in $(seq 1 60); do curl -sf "$WAYPOINT/api/health" >/dev/null 2>&1 && up "$SHOP" && break; sleep 0.5; done
curl -sf "$WAYPOINT/api/health" >/dev/null || fail "Waypoint did not start"
up "$SHOP" || fail "The shop did not start"

say "Ready"
printf '  %-10s %-24s %s\n' "Shop" "$SHOP" "buy something, then pay its W... address" "Waypoint" "$WAYPOINT" "the merchant's dashboard"
echo
echo "  On the order page, \"Pay on the Waypoint checkout\" has a demo payer button, so no wallet is needed."
echo "  Stop with Ctrl+C."
wait

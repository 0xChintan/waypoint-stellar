# Example: a coffee shop on Waypoint

A merchant server in one file ([`src/server.ts`](src/server.ts), about 250 lines, no framework) that takes Stellar payments through Waypoint using [`@waypoint/sdk`](../../sdk):

1. The buyer picks a product. The shop calls `createInvoice` and shows the order's own `W…` deposit address, with a link to the hosted checkout.
2. The buyer pays that address from any wallet. No memo.
3. Waypoint sends a signed webhook. The shop checks it with `verifyWebhook` and marks the order paid; the order page updates by itself. Partial payments, overpayments and refunds update the order too.

The shop never talks to the Stellar network and needs no Stellar SDK.

## Run it

From the repo root, after `npm run demo` has deployed once:

```bash
npm run shop
```

This starts Waypoint on `:8787` with its webhooks pointed at the shop, and the shop on `http://127.0.0.1:4000`. Buy something, then pay with **Pay on the Waypoint checkout → Pay with demo payer** (no wallet needed) or send the amount to the order's address from a testnet wallet.

| Variable | Default | |
|---|---|---|
| `WAYPOINT_URL` | `http://127.0.0.1:8787` | the Waypoint server |
| `WEBHOOK_SECRET` | (required) | must match the server's `WEBHOOK_SECRET`; `npm run shop` reads it from `backend/.env` |
| `DASHBOARD_TOKEN` | | only if the server has one |
| `SHOP_PORT`, `SHOP_HOST` | `4000`, `127.0.0.1` | where the shop listens |
| `SHOP_ASSET` | `DUSD` | the asset prices are in |

Orders live in memory to keep the example short. A real shop would store them, and the invoice id with them, in its database.

# @waypoint/sdk

A small TypeScript client for merchant servers that take Stellar payments through Waypoint. It has no dependencies, not even the Stellar SDK, and runs in Node 20+, Deno, Bun and edge runtimes (it uses `fetch` and Web Crypto).

It does three things:

- **Calls the Waypoint API**: create invoices and customer addresses, list payments, refund them, and wait for an invoice to be paid.
- **Verifies webhooks**: checks the `Waypoint-Signature` HMAC and its timestamp, then returns a typed event.
- **Builds and reads `W…` deposit addresses offline**: `depositAddress(vault, id)` and `parseDepositAddress(w)`.

```ts
import { verifyWebhook, Waypoint } from "@waypoint/sdk";

const waypoint = new Waypoint({ url: "http://127.0.0.1:8787", token: process.env.DASHBOARD_TOKEN });

// 1. Checkout: one invoice per order, each with its own W… address. No memo.
const invoice = await waypoint.createInvoice({ amount: "12.5", asset: "USDC", description: "Order #42" });
show(invoice.depositAddress); // or redirect to waypoint.checkoutUrl(invoice)

// 2. Webhook endpoint: verify the raw body, then act on the event.
const event = await verifyWebhook(process.env.WEBHOOK_SECRET!, req.headers["waypoint-signature"], rawBody);
if (event.type === "invoice.paid") markPaid(event.data.invoice!.id);
```

| Function | What it does |
|---|---|
| `new Waypoint({ url, token?, fetch? })` | A client for one Waypoint server. `token` is its `DASHBOARD_TOKEN`, needed for refunds when set. |
| `createInvoice({ amount, asset, description? })` | A new invoice with its own deposit address. Amounts are decimal strings. |
| `getInvoice(id)`, `listInvoices()` | An invoice with its payments; all invoices. |
| `waitForInvoice(id, { until?, timeoutMs?, intervalMs?, signal? })` | Polls until the invoice is paid (or another status). For scripts; servers should use webhooks. |
| `createCustomer(label)`, `listCustomers()` | A permanent deposit address per customer, credited on every payment. |
| `listPayments({ status? })` | Payments into the vault; `status: "review"` lists the ones that could not be matched. |
| `refundPayment(eventId, amount?)` | Sends a payment back to its sender through the vault, within the contract's daily cap. |
| `checkoutUrl(invoice)` | The hosted checkout page for an invoice. |
| `verifyWebhook(secret, header, rawBody, { toleranceSec? })` | Returns the event, or throws `WebhookVerificationError`. Pass the body exactly as received. |
| `depositAddress(vault, id)`, `parseDepositAddress(w)`, `isDepositAddress(w)` | `W…` addresses without a server or the Stellar SDK. |

API errors throw `WaypointError` with the HTTP `status` and the server's message (`status` is 0 when the server can't be reached).

Webhook event types: `invoice.created`, `invoice.paid`, `invoice.partial`, `invoice.overpaid`, `customer.credited`, `payment.unattributed`, `payment.wrong_asset`, `payment.refunded`, `payment.auto_refunded`, `vault.swept`. `WebhookEvent` is a union over them, so TypeScript narrows `event.data` once you check `event.type`.

**Tests.** `npm test -w sdk` (17 tests: addresses against real testnet invoices, webhooks, the client against a fake `fetch`). `backend/test/sdk.test.ts` also checks the SDK against the real server: the API, the webhook sender, and the Stellar SDK's address encoding on random inputs.

**Status.** Not published to npm yet. Inside this repo it is an npm workspace, so `import … from "@waypoint/sdk"` works. See [`examples/shop`](../examples/shop) for a complete merchant.

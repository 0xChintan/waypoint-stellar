// An example merchant: a coffee shop that takes Stellar payments through Waypoint.
//
//   1. The buyer picks a product. The shop creates a Waypoint invoice for it
//      with the SDK and shows the invoice's own W… deposit address.
//   2. The buyer pays that address from any wallet (or the hosted checkout).
//   3. Waypoint sends a signed webhook; the shop verifies it with the SDK and
//      marks the order paid. No memo, no polling the chain, no Stellar SDK.
//
// Run it with `npm run shop` from the repo root (see README).

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import {
  type Invoice,
  SIGNATURE_HEADER,
  verifyWebhook,
  Waypoint,
  WaypointError,
  type WebhookEvent,
  WebhookVerificationError,
} from "@waypoint/sdk";

const PORT = Number(process.env.SHOP_PORT ?? 4000);
const HOST = process.env.SHOP_HOST ?? "127.0.0.1";
const WAYPOINT_URL = process.env.WAYPOINT_URL ?? "http://127.0.0.1:8787";
const WEBHOOK_SECRET = process.env.WEBHOOK_SECRET ?? "";
const ASSET = process.env.SHOP_ASSET ?? "DUSD";

if (!WEBHOOK_SECRET) {
  console.error("Set WEBHOOK_SECRET to the Waypoint server's WEBHOOK_SECRET (backend/.env), or use `npm run shop`.");
  process.exit(1);
}

const waypoint = new Waypoint({ url: WAYPOINT_URL, token: process.env.DASHBOARD_TOKEN });

interface Product {
  sku: string;
  name: string;
  price: string;
}

const PRODUCTS: Product[] = [
  { sku: "beans", name: "House blend beans, 250 g", price: "12.5" },
  { sku: "dripper", name: "Ceramic pour-over dripper", price: "24" },
  { sku: "subscription", name: "Bean subscription, one month", price: "30" },
];

type OrderStatus = "awaiting payment" | "partly paid" | "paid" | "refunded";

interface Order {
  id: number;
  product: Product;
  invoice: Invoice;
  status: OrderStatus;
  createdAt: Date;
  /** Webhooks this order received, newest first. */
  log: Array<{ at: Date; text: string }>;
}

// In memory to keep the example short; a real shop stores orders in its database.
const orders = new Map<number, Order>();
const byInvoice = new Map<string, Order>();
let nextOrder = 1;

// ---------------------------------------------------------------- webhooks

/** Apply one verified webhook to the order it belongs to. Safe to receive twice. */
function onEvent(event: WebhookEvent) {
  switch (event.type) {
    case "invoice.partial":
    case "invoice.paid":
    case "invoice.overpaid": {
      const { invoice, payment } = event.data;
      const order = invoice && byInvoice.get(invoice.id);
      if (!order) return;
      order.invoice = invoice;
      order.status = invoice.status === "partial" ? "partly paid" : "paid";
      note(order, `${event.type}: ${payment.amount} ${payment.asset} arrived (${invoice.received} of ${invoice.amount})`);
      if (invoice.status === "overpaid") note(order, "Overpaid: Waypoint will send the excess back to the buyer automatically");
      return;
    }
    case "payment.refunded":
    case "payment.auto_refunded": {
      const { invoice, outflow, why } = event.data;
      const order = invoice && byInvoice.get(invoice.id);
      if (!order) return;
      order.invoice = invoice;
      if (Number(invoice.received) - Number(invoice.refunded) <= 0) order.status = "refunded";
      note(order, `${event.type}: ${outflow.amount} ${outflow.asset} sent back${why ? ` (${why})` : ""}`);
      return;
    }
    default:
      return; // invoice.created, customer.credited, payment.unattributed, …: nothing to do for this shop
  }
}

function note(order: Order, text: string) {
  order.log.unshift({ at: new Date(), text });
  console.log(`[shop] order #${order.id}: ${text}`);
}

async function handleWebhook(req: IncomingMessage, res: ServerResponse) {
  const raw = await readBody(req);
  try {
    // Verify against the raw bytes, before trusting anything in the body.
    const event = await verifyWebhook(WEBHOOK_SECRET, req.headers[SIGNATURE_HEADER] as string | undefined, raw);
    onEvent(event);
    send(res, 200, "application/json", '{"ok":true}');
  } catch (err) {
    if (!(err instanceof WebhookVerificationError)) throw err;
    console.warn(`[shop] rejected a webhook: ${err.message}`);
    send(res, 400, "application/json", JSON.stringify({ error: err.message }));
  }
}

// ---------------------------------------------------------------- pages

async function createOrder(req: IncomingMessage, res: ServerResponse) {
  const form = new URLSearchParams((await readBody(req)).toString());
  const product = PRODUCTS.find((p) => p.sku === form.get("sku"));
  if (!product) return send(res, 400, "text/html", page("Unknown product", `<p>That product does not exist.</p>`));

  const id = nextOrder++;
  const invoice = await waypoint.createInvoice({
    amount: product.price,
    asset: ASSET,
    description: `Coffee shop order #${id}: ${product.name}`,
  });
  const order: Order = { id, product, invoice, status: "awaiting payment", createdAt: new Date(), log: [] };
  orders.set(id, order);
  byInvoice.set(invoice.id, order);
  console.log(`[shop] order #${id}: ${product.name}, invoice ${invoice.id}, pay to ${invoice.depositAddress}`);
  res.writeHead(303, { location: `/orders/${id}` }).end();
}

function home() {
  const items = PRODUCTS.map(
    (p) => `
      <form class="product" method="post" action="/orders">
        <input type="hidden" name="sku" value="${esc(p.sku)}">
        <div><strong>${esc(p.name)}</strong><div class="muted">${esc(p.price)} ${esc(ASSET)}</div></div>
        <button>Buy</button>
      </form>`,
  ).join("");
  const recent = [...orders.values()]
    .reverse()
    .map((o) => `<li><a href="/orders/${o.id}">Order #${o.id}</a> · ${esc(o.product.name)} · <span class="tag ${tagOf(o.status)}">${o.status}</span></li>`)
    .join("");
  return page(
    "Coffee shop",
    `<p class="muted">An example merchant built on <code>@waypoint/sdk</code>. Each order gets its own Stellar deposit address.</p>
     ${items}
     ${recent ? `<h2>Orders</h2><ul class="orders">${recent}</ul>` : ""}`,
  );
}

function orderPage(order: Order) {
  const inv = order.invoice;
  const pay =
    order.status === "awaiting payment" || order.status === "partly paid"
      ? `<p>Send <strong>${esc(inv.amount)} ${esc(inv.asset)}</strong> to this order's address from any Stellar wallet. No memo needed.</p>
         <div class="addr"><code id="addr">${esc(inv.depositAddress)}</code><button type="button" onclick="navigator.clipboard.writeText(document.getElementById('addr').textContent)">Copy</button></div>
         <p><a class="button" href="${esc(waypoint.checkoutUrl(inv))}" target="_blank" rel="noreferrer">Pay on the Waypoint checkout ↗</a></p>
         <p class="muted small">This page updates by itself when the payment arrives.</p>`
      : order.status === "paid"
        ? `<p class="done">Paid. Thank you! Your ${esc(order.product.name.toLowerCase())} is on its way.</p>`
        : `<p>This order was refunded.</p>`;
  const log = order.log.map((e) => `<li><span class="muted">${e.at.toLocaleTimeString()}</span> ${esc(e.text)}</li>`).join("");
  return page(
    `Order #${order.id}`,
    `<p><strong>${esc(order.product.name)}</strong> · ${esc(inv.amount)} ${esc(inv.asset)} · <span class="tag ${tagOf(order.status)}">${order.status}</span></p>
     ${pay}
     <h2>Signed webhooks received</h2>
     ${log ? `<ul class="log">${log}</ul>` : `<p class="muted small">None yet.</p>`}
     <p class="muted small">Waypoint invoice ${esc(inv.id)} · received ${esc(inv.received)}${Number(inv.refunded) > 0 ? ` · refunded ${esc(inv.refunded)}` : ""}</p>
     <p><a href="/">← Back to the shop</a></p>
     <script>
       const seen = ${JSON.stringify(order.status)}, entries = ${order.log.length};
       setInterval(async () => {
         const s = await fetch("/orders/${order.id}/status").then((r) => r.json()).catch(() => null);
         if (s && (s.status !== seen || s.entries !== entries)) location.reload();
       }, 2000);
     </script>`,
  );
}

const tagOf = (s: OrderStatus) => (s === "paid" ? "ok" : s === "refunded" ? "muted" : "warn");

function page(title: string, body: string) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title><style>
body{font:15px/1.5 system-ui,sans-serif;max-width:640px;margin:40px auto;padding:0 16px;color:#111}
h1{font-size:24px}h2{font-size:16px;margin-top:28px}.muted{color:#666}.small{font-size:13px}
.product{display:flex;justify-content:space-between;align-items:center;border:1px solid #e5e5e5;border-radius:10px;padding:12px 16px;margin:10px 0}
button,.button{background:#111;color:#fff;border:0;border-radius:8px;padding:8px 14px;font:inherit;cursor:pointer;text-decoration:none;display:inline-block}
.addr{display:flex;gap:8px;align-items:center;background:#f5f5f5;border-radius:8px;padding:10px 12px}.addr code{word-break:break-all;flex:1}
.tag{border-radius:99px;padding:1px 8px;font-size:13px}.ok{background:#dcfce7;color:#166534}.warn{background:#fef3c7;color:#92400e}
.done{background:#dcfce7;color:#166534;border-radius:8px;padding:12px}.log,.orders{padding-left:18px}
</style></head><body><h1>${esc(title)}</h1>${body}</body></html>`;
}

// ---------------------------------------------------------------- server

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://shop");
  const orderMatch = url.pathname.match(/^\/orders\/(\d+)(\/status)?$/);
  try {
    if (req.method === "POST" && url.pathname === "/webhooks/waypoint") return await handleWebhook(req, res);
    if (req.method === "POST" && url.pathname === "/orders") return await createOrder(req, res);
    if (req.method === "GET" && url.pathname === "/") return send(res, 200, "text/html", home());
    if (req.method === "GET" && orderMatch) {
      const order = orders.get(Number(orderMatch[1]));
      if (!order) return send(res, 404, "text/html", page("Not found", `<p><a href="/">Back to the shop</a></p>`));
      if (orderMatch[2]) return send(res, 200, "application/json", JSON.stringify({ status: order.status, entries: order.log.length }));
      return send(res, 200, "text/html", orderPage(order));
    }
    send(res, 404, "text/plain", "Not found");
  } catch (err) {
    const message = err instanceof WaypointError ? `Waypoint said: ${err.message}` : (err as Error).message;
    console.error(`[shop] ${req.method} ${url.pathname}: ${message}`);
    if (!res.headersSent) send(res, 502, "text/html", page("Something went wrong", `<p>${esc(message)}</p><p><a href="/">Back</a></p>`));
  }
});

server.listen(PORT, HOST, () => {
  console.log(`[shop] coffee shop on http://${HOST}:${PORT}`);
  console.log(`[shop] using Waypoint at ${WAYPOINT_URL}; webhooks go to http://${HOST}:${PORT}/webhooks/waypoint`);
});

// ---------------------------------------------------------------- helpers

function send(res: ServerResponse, status: number, type: string, body: string) {
  res.writeHead(status, { "content-type": `${type}; charset=utf-8` }).end(body);
}

async function readBody(req: IncomingMessage, limit = 1_000_000): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > limit) throw new Error("Request body too large");
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

function esc(s: string) {
  return s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

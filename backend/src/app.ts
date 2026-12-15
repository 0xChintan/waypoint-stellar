import { existsSync } from "node:fs";
import type { ServerResponse } from "node:http";
import fastifyStatic from "@fastify/static";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import { depositAddress, isDepositAddress } from "./addresses.js";
import { fromUnits, toUnits } from "./amount.js";
import { type Chain, ChainError, explainError, keypair, scAddress, scI128, scU64 } from "./chain.js";
import type { Asset, Config } from "./config.js";
import type { DB } from "./db.js";
import type { Indexer } from "./indexer.js";
import { refundPayment } from "./refunds.js";
import type { Resolver } from "./resolver.js";
import {
  addRefunded,
  type ApplyResult,
  createCustomer,
  createInvoice,
  type CustomerRow,
  customerTotals,
  getInvoice,
  getPayment,
  type InvoiceRow,
  listCustomers,
  listInvoices,
  listOutflows,
  listPayments,
  type OutflowRow,
  type PaymentRow,
  recordOutflow,
} from "./store.js";
import { SIGNATURE_HEADER, verifySignature, type WebhookSender } from "./webhooks.js";

export interface AppDeps {
  cfg: Config;
  db: DB;
  webhooks: WebhookSender;
  chain?: Chain;
  indexer?: Indexer;
  resolver?: Resolver;
}

class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

/** Server-sent events to every open dashboard and checkout page. */
class Hub {
  private clients = new Set<ServerResponse>();
  add(res: ServerResponse) {
    this.clients.add(res);
    res.on("close", () => this.clients.delete(res));
  }
  broadcast(event: string, data: unknown) {
    const msg = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const c of this.clients) c.write(msg);
  }
  get size() {
    return this.clients.size;
  }
}

export async function buildApp(deps: AppDeps): Promise<FastifyInstance> {
  const { cfg, db, webhooks, chain, indexer, resolver } = deps;
  const app = Fastify({ logger: { level: process.env.LOG_LEVEL ?? "warn" } });
  const hub = new Hub();
  const inbox: Array<{ receivedAt: string; type: string; valid: boolean; subject: string }> = [];

  // ---------------------------------------------------------------- helpers

  const assetByCode = new Map(cfg.assets.map((a) => [a.code, a]));
  const assetOf = (code: string): Asset => assetByCode.get(code) ?? { code, contractId: "", decimals: 7 };
  const fmt = (units: string | bigint, code: string) => fromUnits(BigInt(units), assetOf(code).decimals);
  const txUrl = (hash: string) => `${cfg.explorer}/tx/${hash}`;

  const invoiceDto = (inv: InvoiceRow) => ({
    id: inv.id,
    muxId: String(inv.mux_id),
    depositAddress: depositAddress(cfg.vaultId, BigInt(inv.mux_id)),
    asset: inv.asset,
    amount: fmt(inv.amount, inv.asset),
    received: fmt(inv.received, inv.asset),
    refunded: fmt(inv.refunded ?? "0", inv.asset),
    status: inv.status,
    description: inv.description,
    createdAt: inv.created_at,
    paidAt: inv.paid_at,
    checkoutPath: `/pay/${inv.id}`,
    autoRefund: excessRefundOf(inv),
  });

  /** For an overpaid invoice: how much the policy will send back, and when. */
  const excessRefundOf = (inv: InvoiceRow) => {
    if (!resolver || inv.status !== "overpaid") return null;
    const excess = BigInt(inv.received) - BigInt(inv.refunded ?? "0") - BigInt(inv.amount);
    // The policy refunds from the latest payment that still has money left, once its grace is over.
    const latest = (
      db
        .prepare("SELECT * FROM payments WHERE invoice_id = ? AND status = 'credited' ORDER BY ledger DESC, event_id DESC")
        .all(inv.id) as unknown as PaymentRow[]
    ).find((p) => BigInt(p.refunded) < BigInt(p.amount));
    if (excess <= 0n || !latest) return null;
    return { amount: fmt(excess, inv.asset), ...dueOf(latest) };
  };

  const paymentDto = (p: PaymentRow) => ({
    eventId: p.event_id,
    txHash: p.tx_hash,
    txUrl: txUrl(p.tx_hash),
    ledger: p.ledger,
    closedAt: p.closed_at,
    asset: p.asset,
    amount: fmt(p.amount, p.asset),
    refunded: fmt(p.refunded, p.asset),
    from: p.from_address,
    muxId: p.mux_id,
    invoiceId: p.invoice_id,
    customerId: p.customer_id,
    status: p.status,
    reason: p.reason,
    autoRefund: autoRefundOf(p),
  });

  /** When the automatic policy will refund this payment, or why it couldn't. */
  const autoRefundOf = (p: PaymentRow) => {
    if (!resolver || p.status === "credited" || BigInt(p.refunded) >= BigInt(p.amount)) return null;
    return dueOf(p);
  };
  const dueOf = (p: PaymentRow) => {
    const graceMs = (resolver?.graceSeconds ?? 0) * 1000;
    const dueAt = new Date(Math.max(Date.parse(p.closed_at) + graceMs, p.auto_retry_at ? Date.parse(p.auto_retry_at) : 0));
    return { dueAt: dueAt.toISOString(), error: p.auto_error };
  };

  const customerDto = (c: CustomerRow, totals?: Record<string, bigint>) => ({
    id: c.id,
    muxId: String(c.mux_id),
    label: c.label,
    depositAddress: depositAddress(cfg.vaultId, BigInt(c.mux_id)),
    createdAt: c.created_at,
    totals: Object.fromEntries(Object.entries(totals ?? {}).map(([code, units]) => [code, fmt(units, code)])),
  });

  const outflowDto = (o: OutflowRow) => ({ ...o, amount: fmt(o.amount, o.asset), txUrl: txUrl(o.tx_hash) });

  const needChain = (): Chain => {
    if (!chain) throw new HttpError(503, "Chain access is not configured");
    return chain;
  };
  const operatorKey = () => {
    if (!cfg.operatorSecret) throw new HttpError(503, "OPERATOR_SECRET is not set, so the operator cannot sign");
    return keypair(cfg.operatorSecret);
  };
  const parseAmount = (value: unknown, asset: Asset): bigint => {
    try {
      const units = toUnits(String(value ?? ""), asset.decimals);
      if (units <= 0n) throw new Error("Amount must be greater than zero");
      return units;
    } catch (err) {
      throw new HttpError(400, (err as Error).message);
    }
  };
  const requireAsset = (code: unknown): Asset => {
    const a = assetByCode.get(String(code ?? ""));
    if (!a) throw new HttpError(400, `Unknown asset "${code}". Use one of: ${cfg.assets.map((x) => x.code).join(", ")}`);
    return a;
  };

  /** Actions that move money with the operator key need the dashboard token when one is set. */
  const guard = async (req: FastifyRequest) => {
    const token = process.env.DASHBOARD_TOKEN;
    if (!token) return;
    if (req.headers.authorization !== `Bearer ${token}`) throw new HttpError(401, "Dashboard token required");
  };

  // Keep the raw body so webhook signatures can be checked byte for byte.
  app.addContentTypeParser("application/json", { parseAs: "string" }, (req, body, done) => {
    (req as FastifyRequest & { rawBody?: string }).rawBody = body as string;
    try {
      done(null, body ? JSON.parse(body as string) : {});
    } catch (err) {
      done(err as Error, undefined);
    }
  });

  app.setErrorHandler((err: Error & { statusCode?: number }, _req, reply: FastifyReply) => {
    if (err instanceof HttpError) return reply.status(err.status).send({ error: err.message });
    if (err instanceof ChainError) return reply.status(422).send({ error: err.message });
    if (err.statusCode && err.statusCode < 500) return reply.status(err.statusCode).send({ error: err.message });
    app.log.error(err);
    return reply.status(500).send({ error: explainError(err) });
  });

  // ---------------------------------------------------------------- live updates

  indexer?.on("payment", (r: ApplyResult) => {
    hub.broadcast("payment", paymentDto(r.payment));
    if (r.invoice) hub.broadcast("invoice", invoiceDto(r.invoice));
    const type =
      r.payment.status !== "credited"
        ? `payment.${r.payment.status}`
        : r.invoice
          ? `invoice.${r.invoice.status}`
          : "customer.credited";
    webhooks.send(type, {
      payment: paymentDto(r.payment),
      invoice: r.invoice ? invoiceDto(r.invoice) : undefined,
      customerId: r.customer?.id,
    });
  });

  app.get("/api/stream", (req, reply) => {
    reply.hijack();
    reply.raw.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      connection: "keep-alive",
    });
    reply.raw.write(`event: hello\ndata: ${JSON.stringify({ ledger: indexer?.status.latestLedger ?? null })}\n\n`);
    hub.add(reply.raw);
    const ping = setInterval(() => reply.raw.write(": ping\n\n"), 15_000);
    req.raw.on("close", () => clearInterval(ping));
  });

  // ---------------------------------------------------------------- read endpoints

  app.get("/api/health", async () => ({ ok: true }));

  app.get("/api/config", async () => ({
    network: cfg.network,
    networkPassphrase: cfg.networkPassphrase,
    rpcUrl: cfg.rpcUrl,
    vaultId: cfg.vaultId,
    factoryId: cfg.factoryId ?? null,
    explorer: cfg.explorer,
    assets: cfg.assets,
    roles: cfg.roles,
    demo: { payer: Boolean(cfg.demoPayerSecret), webhookInbox: cfg.webhookUrl?.includes("/api/demo/webhook-inbox") ?? false },
    tokenRequired: Boolean(process.env.DASHBOARD_TOKEN),
  }));

  app.get("/api/status", async () => ({
    indexer: indexer?.status ?? null,
    streamClients: hub.size,
  }));

  app.get("/api/invoices", async () => listInvoices(db).map(invoiceDto));

  app.get<{ Params: { id: string } }>("/api/invoices/:id", async (req) => {
    const inv = getInvoice(db, req.params.id);
    if (!inv) throw new HttpError(404, "Invoice not found");
    return { ...invoiceDto(inv), payments: listPayments(db, { invoiceId: inv.id }).map(paymentDto) };
  });

  app.get("/api/customers", async () => {
    const totals = customerTotals(db);
    return listCustomers(db).map((c) => customerDto(c, totals.get(c.id)));
  });

  app.get<{ Querystring: { status?: string } }>("/api/payments", async (req) =>
    listPayments(db, { status: req.query.status }).map(paymentDto),
  );

  app.get("/api/outflows", async () => listOutflows(db).map(outflowDto));

  let vaultCache: { at: number; data: unknown } | undefined;
  app.get("/api/vault", async () => {
    if (vaultCache && Date.now() - vaultCache.at < 2_000) return vaultCache.data;
    const c = needChain();
    const src = cfg.roles.operator;
    const [paused, ...assets] = await Promise.all([
      c.read<boolean>(cfg.vaultId, "paused", [], src),
      ...cfg.assets.map(async (a) => {
        const [balance, cap] = await Promise.all([
          c.read<bigint>(cfg.vaultId, "balance", [scAddress(a.contractId)], src),
          c.read<{ cap: bigint; spent_today: bigint; day: bigint }>(cfg.vaultId, "cap_status", [scAddress(a.contractId)], src),
        ]);
        return {
          code: a.code,
          contractId: a.contractId,
          balance: fromUnits(balance, a.decimals),
          cap: fromUnits(cap.cap, a.decimals),
          spentToday: fromUnits(cap.spent_today, a.decimals),
        };
      }),
    ]);
    const data = { vaultId: cfg.vaultId, paused, roles: cfg.roles, assets, code: await codeStatus(c) };
    vaultCache = { at: Date.now(), data };
    return data;
  });

  /** The vault's version and code source, and the fleet's pending upgrade. Cached for 15 s. */
  let codeCache: { at: number; data: unknown } | undefined;
  async function codeStatus(c: Chain) {
    if (codeCache && Date.now() - codeCache.at < 15_000) return codeCache.data;
    const src = cfg.roles.operator;
    const hexOf = (b: Uint8Array) => Buffer.from(b).toString("hex");
    try {
      const [version, code, fleet] = await Promise.all([
        c.read<number>(cfg.vaultId, "version", [], src).catch(() => null),
        c.code(cfg.vaultId),
        cfg.factoryId
          ? Promise.all([
              c.read<Uint8Array>(cfg.factoryId, "vault_wasm", [], src),
              c.read<bigint>(cfg.factoryId, "upgrade_delay", [], src),
              c.read<{ wasm_hash: Uint8Array; eta: bigint } | null>(cfg.factoryId, "pending_upgrade", [], src),
            ])
          : null,
      ]);
      const data = {
        version,
        mode: code.mode,
        wasmHash: code.wasmHash,
        fleet: fleet && {
          factory: cfg.factoryId,
          wasmHash: hexOf(fleet[0]),
          delaySeconds: Number(fleet[1]),
          pending: fleet[2] && {
            wasmHash: hexOf(fleet[2].wasm_hash),
            eta: new Date(Number(fleet[2].eta) * 1000).toISOString(),
          },
        },
      };
      codeCache = { at: Date.now(), data };
      return data;
    } catch (err) {
      app.log.warn({ err }, "reading vault code info failed");
      return null;
    }
  }

  // ---------------------------------------------------------------- create

  app.post<{ Body: { amount?: string; asset?: string; description?: string } }>("/api/invoices", async (req, reply) => {
    const asset = requireAsset(req.body?.asset);
    const amount = parseAmount(req.body?.amount, asset);
    const inv = createInvoice(db, { asset: asset.code, amount, description: req.body?.description });
    const dto = invoiceDto(inv);
    hub.broadcast("invoice", dto);
    webhooks.send("invoice.created", dto);
    return reply.status(201).send(dto);
  });

  app.post<{ Body: { label?: string } }>("/api/customers", async (req, reply) => {
    let c: CustomerRow;
    try {
      c = createCustomer(db, String(req.body?.label ?? ""));
    } catch (err) {
      throw new HttpError(400, (err as Error).message);
    }
    const dto = customerDto(c);
    hub.broadcast("customer", dto);
    return reply.status(201).send(dto);
  });

  // ---------------------------------------------------------------- money out (operator key)

  app.post<{ Body: { asset?: string; amount?: string } }>("/api/vault/sweep", async (req) => {
    await guard(req);
    const c = needChain();
    const asset = requireAsset(req.body?.asset);
    const amount = req.body?.amount
      ? parseAmount(req.body.amount, asset)
      : await c.read<bigint>(cfg.vaultId, "balance", [scAddress(asset.contractId)], cfg.roles.operator);
    if (amount <= 0n) throw new HttpError(400, "Nothing to sweep");
    const op = operatorKey();
    const hash = await c.invoke(
      cfg.vaultId,
      "sweep",
      [scAddress(op.publicKey()), scAddress(asset.contractId), scI128(amount)],
      op,
    );
    const out = recordOutflow(db, {
      kind: "sweep",
      asset: asset.code,
      amount: amount.toString(),
      to_address: cfg.roles.treasury,
      reference: null,
      tx_hash: hash,
    });
    vaultCache = undefined;
    hub.broadcast("outflow", outflowDto(out));
    webhooks.send("vault.swept", outflowDto(out));
    return outflowDto(out);
  });

  app.post<{ Params: { eventId: string }; Body: { amount?: string } }>("/api/payments/:eventId/refund", async (req) => {
    await guard(req);
    const c = needChain();
    const p = getPayment(db, req.params.eventId);
    if (!p) throw new HttpError(404, "Payment not found");
    const asset = requireAsset(p.asset);
    const remaining = BigInt(p.amount) - BigInt(p.refunded);
    const amount = req.body?.amount ? parseAmount(req.body.amount, asset) : remaining;
    if (amount <= 0n || amount > remaining) {
      throw new HttpError(400, `Refund must be between 0 and ${fromUnits(remaining, asset.decimals)} ${asset.code}`);
    }
    if (!cfg.operatorSecret) throw new HttpError(503, "OPERATOR_SECRET is not set, so the operator cannot sign");
    const r = await refundPayment({ cfg, db, chain: c }, p, amount);
    vaultCache = undefined;
    return announceRefund(r, "payment.refunded");
  });

  /** Push a refund to dashboards and webhooks; returns the API shape. */
  function announceRefund(r: { payment: PaymentRow; invoice?: InvoiceRow; outflow: OutflowRow }, type: string, why?: string) {
    const payment = paymentDto(r.payment);
    const outflow = outflowDto(r.outflow);
    const invoice = r.invoice && invoiceDto(r.invoice);
    hub.broadcast("payment", payment);
    hub.broadcast("outflow", outflow);
    if (invoice) hub.broadcast("invoice", invoice);
    webhooks.send(type, { payment, outflow, invoice, why });
    return { payment, outflow, invoice };
  }

  resolver?.on("refund", (r: { payment: PaymentRow; invoice?: InvoiceRow; outflow: OutflowRow; why: string }) => {
    vaultCache = undefined;
    announceRefund(r, "payment.auto_refunded", r.why);
  });
  resolver?.on("failed", ({ payment }: { payment: PaymentRow }) => hub.broadcast("payment", paymentDto(payment)));

  // ---------------------------------------------------------------- demo helpers

  /** Pay from the funded demo payer, so the flow can be tried without a wallet extension. */
  app.post<{ Body: { invoiceId?: string; to?: string; asset?: string; amount?: string } }>("/api/demo/pay", async (req) => {
    await guard(req);
    if (!cfg.demoPayerSecret) throw new HttpError(403, "Demo payer is disabled (DEMO_PAYER_SECRET not set)");
    const c = needChain();
    let to: string;
    let asset: Asset;
    let amount: bigint;
    if (req.body?.invoiceId) {
      const inv = getInvoice(db, req.body.invoiceId);
      if (!inv) throw new HttpError(404, "Invoice not found");
      asset = requireAsset(req.body.asset ?? inv.asset);
      to = depositAddress(cfg.vaultId, BigInt(inv.mux_id));
      const remaining = BigInt(inv.amount) - BigInt(inv.received);
      amount = req.body.amount ? parseAmount(req.body.amount, asset) : remaining > 0n ? remaining : BigInt(inv.amount);
    } else {
      to = String(req.body?.to ?? "");
      if (!isDepositAddress(to) && !/^[CG][A-Z2-7]{55}$/.test(to)) throw new HttpError(400, "Give a W..., C... or G... address");
      asset = requireAsset(req.body?.asset);
      amount = parseAmount(req.body?.amount, asset);
    }
    const payer = keypair(cfg.demoPayerSecret);
    const hash = await c.invoke(
      asset.contractId,
      "transfer",
      [scAddress(payer.publicKey()), scAddress(to), scI128(amount)],
      payer,
    );
    return { txHash: hash, txUrl: txUrl(hash), to, asset: asset.code, amount: fromUnits(amount, asset.decimals) };
  });

  /** A webhook receiver for the demo: verifies the signature like a merchant would. */
  app.post("/api/demo/webhook-inbox", async (req, reply) => {
    const raw = (req as FastifyRequest & { rawBody?: string }).rawBody ?? "";
    const header = req.headers[SIGNATURE_HEADER] as string | undefined;
    const valid = verifySignature(cfg.webhookSecret, header, raw);
    const body = (req.body ?? {}) as { type?: string; data?: { id?: string; payment?: { eventId?: string }; invoice?: { id?: string } } };
    const entry = {
      receivedAt: new Date().toISOString(),
      type: body.type ?? "unknown",
      valid,
      subject: body.data?.invoice?.id ?? body.data?.id ?? body.data?.payment?.eventId ?? "",
    };
    inbox.unshift(entry);
    inbox.length = Math.min(inbox.length, 30);
    hub.broadcast("webhook", entry);
    return reply.status(valid ? 200 : 401).send({ ok: valid });
  });

  app.get("/api/demo/webhooks", async () => ({
    inbox,
    deliveries: db.prepare("SELECT id, type, status, attempts, last_error, created_at FROM webhook_deliveries ORDER BY id DESC LIMIT 30").all(),
  }));

  // ---------------------------------------------------------------- frontend

  if (existsSync(cfg.frontendDist)) {
    // wildcard: files are looked up per request, so a rebuilt frontend is served without a restart.
    await app.register(fastifyStatic, { root: cfg.frontendDist, prefix: "/", wildcard: true });
    app.setNotFoundHandler((req, reply) => {
      const pathname = req.url.split("?")[0];
      // Client-side routes (/pay/INV-1000) get the app; missing files (/assets/x.js) get a real 404.
      if (req.method === "GET" && !pathname.startsWith("/api/") && !/\.[a-z0-9]+$/i.test(pathname)) {
        return reply.sendFile("index.html");
      }
      return reply.status(404).send({ error: "Not found" });
    });
  }

  return app;
}

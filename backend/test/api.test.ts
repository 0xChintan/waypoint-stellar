import { EventEmitter } from "node:events";
import { Keypair, scValToNative, type xdr } from "@stellar/stellar-sdk";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseDepositAddress } from "../src/addresses.js";
import { buildApp } from "../src/app.js";
import type { Chain } from "../src/chain.js";
import type { Config } from "../src/config.js";
import { openDb, type DB } from "../src/db.js";
import type { Transfer } from "../src/decode.js";
import type { Indexer } from "../src/indexer.js";
import { Resolver } from "../src/resolver.js";
import { applyTransfer } from "../src/store.js";
import { signatureHeader, type WebhookSender } from "../src/webhooks.js";

const VAULT = "CC4VFVNM3FLJOYKCPTXNQ3AP4UKUG4C3DU3O33AOVT46DS3EZKNFOQMC";
const XLM_SAC = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
const DUSD_SAC = "CDPAWH7QL3ZWF42KL5ZLCGCYRJY5MOW3Z2PSSZIUKIUYWE2BXMFJQOMS";
const PAYER = "GAQQICMOT7GX7F7ZUCIETOA7NPOU76CJRXKGB36YXQL6ERSJGDUVIBO6";
const operator = Keypair.random();

const cfg: Config = {
  network: "testnet",
  rpcUrl: "http://unused",
  networkPassphrase: "Test SDF Network ; September 2015",
  vaultId: VAULT,
  assets: [
    { code: "XLM", contractId: XLM_SAC, decimals: 7 },
    { code: "DUSD", contractId: DUSD_SAC, decimals: 7 },
  ],
  startLedger: 0,
  roles: { admin: PAYER, operator: operator.publicKey(), treasury: PAYER },
  operatorSecret: operator.secret(),
  webhookSecret: "test-secret",
  autoRefundAfter: null,
  port: 0,
  dbPath: ":memory:",
  pollMs: 1000,
  explorer: "https://stellar.expert/explorer/testnet",
  frontendDist: "/nonexistent",
};

/** Records contract calls instead of sending them. */
class FakeChain {
  calls: Array<{ contract: string; fn: string; args: unknown[]; signer: string }> = [];
  balance = 0n;
  async invoke(contract: string, fn: string, args: xdr.ScVal[], signer: Keypair) {
    this.calls.push({ contract, fn, args: args.map((a) => scValToNative(a)), signer: signer.publicKey() });
    return `hash${this.calls.length}`;
  }
  async read(_contract: string, fn: string) {
    if (fn === "balance") return this.balance;
    throw new Error(`unexpected read ${fn}`);
  }
}

let db: DB;
let app: FastifyInstance;
let chain: FakeChain;
let indexer: EventEmitter;
let sent: Array<{ type: string; data: unknown }>;

beforeEach(async () => {
  db = openDb(":memory:");
  chain = new FakeChain();
  indexer = Object.assign(new EventEmitter(), { status: { latestLedger: 1 } });
  sent = [];
  const webhooks = { send: (type: string, data: unknown) => sent.push({ type, data }) } as unknown as WebhookSender;
  app = await buildApp({ cfg, db, webhooks, chain: chain as unknown as Chain, indexer: indexer as unknown as Indexer });
});

afterEach(async () => {
  delete process.env.DASHBOARD_TOKEN;
  await app.close();
});

const post = (url: string, payload: unknown = {}, headers: Record<string, string> = {}) =>
  app.inject({ method: "POST", url, payload: payload as object, headers });
const get = (url: string) => app.inject({ method: "GET", url });

let seq = 0;
function landPayment(over: Partial<Transfer>) {
  seq++;
  const t: Transfer = {
    eventId: `evt-${seq}`,
    txHash: `tx-${seq}`,
    ledger: 100 + seq,
    closedAt: "2026-12-11T12:00:00Z",
    tokenContract: DUSD_SAC,
    from: PAYER,
    to: VAULT,
    asset: "DUSD:GISSUER",
    amount: 0n,
    muxId: null,
    ...over,
  };
  const result = applyTransfer(db, t, new Map([[XLM_SAC, "XLM"], [DUSD_SAC, "DUSD"]]));
  indexer.emit("payment", result);
  return result;
}

describe("invoices API", () => {
  it("creates an invoice whose W address points at the vault and its id", async () => {
    const res = await post("/api/invoices", { amount: "25.5", asset: "DUSD", description: "coffee" });
    expect(res.statusCode).toBe(201);
    const inv = res.json();
    expect(inv).toMatchObject({ id: "INV-1000", amount: "25.5", received: "0", status: "pending", checkoutPath: "/pay/INV-1000" });
    expect(parseDepositAddress(inv.depositAddress)).toEqual({ contractId: VAULT, muxId: 1000n });
    expect(sent.map((s) => s.type)).toEqual(["invoice.created"]);
  });

  it("rejects bad amounts and unknown assets", async () => {
    expect((await post("/api/invoices", { amount: "0", asset: "DUSD" })).statusCode).toBe(400);
    expect((await post("/api/invoices", { amount: "1.12345678", asset: "DUSD" })).statusCode).toBe(400);
    expect((await post("/api/invoices", { amount: "abc", asset: "DUSD" })).statusCode).toBe(400);
    const res = await post("/api/invoices", { amount: "1", asset: "BTC" });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatch(/Unknown asset/);
  });

  it("marks the invoice paid and sends invoice.paid when its payment is indexed", async () => {
    const inv = (await post("/api/invoices", { amount: "25", asset: "DUSD" })).json();
    landPayment({ muxId: BigInt(inv.muxId), amount: 250_000_000n });
    const after = (await get(`/api/invoices/${inv.id}`)).json();
    expect(after).toMatchObject({ status: "paid", received: "25" });
    expect(after.payments).toHaveLength(1);
    expect(sent.at(-1)?.type).toBe("invoice.paid");
  });

  it("sends payment.unattributed for a payment without a deposit id", async () => {
    landPayment({ amount: 10n });
    expect(sent.at(-1)?.type).toBe("payment.unattributed");
    const review = (await get("/api/payments?status=review")).json();
    expect(review).toHaveLength(1);
    expect(review[0].reason).toMatch(/No deposit id/);
  });

  it("404s on a missing invoice", async () => {
    expect((await get("/api/invoices/INV-9")).statusCode).toBe(404);
  });
});

describe("refunds", () => {
  it("refunds through the vault with the operator key, up to what is left", async () => {
    const p = landPayment({ amount: 30_000_000n, muxId: 5001n }).payment;
    const url = `/api/payments/${p.event_id}/refund`;

    expect((await post(url, { amount: "3.01" })).statusCode).toBe(400);

    const first = await post(url, { amount: "1" });
    expect(first.statusCode).toBe(200);
    expect(first.json().payment.refunded).toBe("1");
    expect(chain.calls[0]).toEqual({
      contract: VAULT,
      fn: "refund",
      args: [operator.publicKey(), DUSD_SAC, PAYER, 10_000_000n, 5001n],
      signer: operator.publicKey(),
    });

    const rest = await post(url); // no amount: refund what is left
    expect(rest.json().payment.refunded).toBe("3");
    expect((await post(url)).statusCode).toBe(400);
    expect((await get("/api/outflows")).json()).toHaveLength(2);
  });
});

describe("operator endpoints", () => {
  it("sweeps the whole balance to the treasury by default", async () => {
    chain.balance = 70_000_000n;
    const res = await post("/api/vault/sweep", { asset: "XLM" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ kind: "sweep", amount: "7", to_address: PAYER });
    expect(chain.calls[0].args).toEqual([operator.publicKey(), XLM_SAC, 70_000_000n]);
  });

  it("requires the dashboard token when one is set", async () => {
    process.env.DASHBOARD_TOKEN = "s3cret";
    chain.balance = 1n;
    expect((await post("/api/vault/sweep", { asset: "XLM" })).statusCode).toBe(401);
    expect((await post("/api/vault/sweep", { asset: "XLM" }, { authorization: "Bearer nope" })).statusCode).toBe(401);
    expect((await post("/api/vault/sweep", { asset: "XLM" }, { authorization: "Bearer s3cret" })).statusCode).toBe(200);
    expect(chain.calls).toHaveLength(1);
  });

  it("returns 503 when no chain is configured", async () => {
    const webhooks = { send() {} } as unknown as WebhookSender;
    const offline = await buildApp({ cfg, db: openDb(":memory:"), webhooks });
    const res = await offline.inject({ method: "POST", url: "/api/vault/sweep", payload: { asset: "XLM", amount: "1" } });
    expect(res.statusCode).toBe(503);
    await offline.close();
  });
});

describe("webhook inbox", () => {
  it("accepts a correctly signed body and rejects a tampered one", async () => {
    const body = JSON.stringify({ type: "invoice.paid", data: { id: "INV-1000" } });
    const sig = signatureHeader(cfg.webhookSecret, body);
    const ok = await app.inject({
      method: "POST",
      url: "/api/demo/webhook-inbox",
      payload: body,
      headers: { "content-type": "application/json", "waypoint-signature": sig },
    });
    expect(ok.statusCode).toBe(200);
    const bad = await app.inject({
      method: "POST",
      url: "/api/demo/webhook-inbox",
      payload: body.replace("INV-1000", "INV-1001"),
      headers: { "content-type": "application/json", "waypoint-signature": sig },
    });
    expect(bad.statusCode).toBe(401);
    const { inbox } = (await get("/api/demo/webhooks")).json();
    expect(inbox.map((e: { valid: boolean; subject: string }) => [e.subject, e.valid])).toEqual([
      ["INV-1001", false],
      ["INV-1000", true],
    ]);
  });
});

describe("automatic refunds in the API", () => {
  it("shows when each refund is due, then reports it as auto-refunded", async () => {
    const graceSeconds = 900;
    const closedAt = Date.parse("2026-12-11T12:00:00Z");
    const resolver = new Resolver({ cfg, db, chain: chain as unknown as Chain }, { graceSeconds, now: () => closedAt + graceSeconds * 1000 });
    const webhooks = { send: (type: string, data: unknown) => sent.push({ type, data }) } as unknown as WebhookSender;
    await app.close();
    app = await buildApp({ cfg, db, webhooks, chain: chain as unknown as Chain, indexer: indexer as unknown as Indexer, resolver });

    const inv = (await post("/api/invoices", { amount: "10", asset: "DUSD" })).json();
    landPayment({ muxId: BigInt(inv.muxId), amount: 150_000_000n }); // 15 for a 10 invoice
    landPayment({ amount: 40_000_000n }); // no deposit id
    const dueAt = new Date(closedAt + graceSeconds * 1000).toISOString();

    expect((await get(`/api/invoices/${inv.id}`)).json()).toMatchObject({ status: "overpaid", autoRefund: { amount: "5", dueAt, error: null } });
    expect((await get("/api/payments?status=review")).json()[0].autoRefund).toEqual({ dueAt, error: null });

    expect(await resolver.tick()).toBe(2);
    expect((await get(`/api/invoices/${inv.id}`)).json()).toMatchObject({ status: "paid", refunded: "5", autoRefund: null });
    expect((await get("/api/payments?status=review")).json()[0]).toMatchObject({ refunded: "4", autoRefund: null });
    expect(sent.filter((s) => s.type === "payment.auto_refunded")).toHaveLength(2);
  });
});

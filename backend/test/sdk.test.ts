// The merchant SDK (sdk/) checked against the real server code: the API it
// wraps, the webhook signer, and the Stellar SDK's own address encoding.

import { EventEmitter } from "node:events";
import type { AddressInfo } from "node:net";
import { Keypair, scValToNative, StrKey, type xdr } from "@stellar/stellar-sdk";
import { depositAddress as sdkDepositAddress, parseDepositAddress as sdkParse, verifyWebhook, Waypoint } from "@waypoint/sdk";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { depositAddress, MAX_MUX_ID } from "../src/addresses.js";
import { buildApp } from "../src/app.js";
import type { Chain } from "../src/chain.js";
import type { Config } from "../src/config.js";
import { openDb } from "../src/db.js";
import type { Indexer } from "../src/indexer.js";
import { applyTransfer } from "../src/store.js";
import { WebhookSender } from "../src/webhooks.js";

const VAULT = "CDSO4ZQJ6OM3W2HR7SPVHW5J6LICOC6UZZUNRZ3ZBHXWOAQS5KLM536L";
const DUSD_SAC = "CDPAWH7QL3ZWF42KL5ZLCGCYRJY5MOW3Z2PSSZIUKIUYWE2BXMFJQOMS";
const PAYER = "GAQQICMOT7GX7F7ZUCIETOA7NPOU76CJRXKGB36YXQL6ERSJGDUVIBO6";
const SECRET = "sdk-test-secret";
const operator = Keypair.random();

const cfg: Config = {
  network: "testnet",
  rpcUrl: "http://unused",
  networkPassphrase: "Test SDF Network ; September 2015",
  vaultId: VAULT,
  assets: [{ code: "DUSD", contractId: DUSD_SAC, decimals: 7 }],
  startLedger: 0,
  roles: { admin: PAYER, operator: operator.publicKey(), treasury: PAYER },
  operatorSecret: operator.secret(),
  webhookSecret: SECRET,
  autoRefundAfter: null,
  port: 0,
  dbPath: ":memory:",
  pollMs: 1000,
  explorer: "https://stellar.expert/explorer/testnet",
  frontendDist: "/nonexistent",
};

describe("SDK deposit addresses", () => {
  it("match the Stellar SDK's encoding for random vaults and ids", () => {
    const ids = new BigUint64Array(300);
    crypto.getRandomValues(ids);
    for (const id of [0n, 1n, MAX_MUX_ID, ...ids]) {
      const vault = StrKey.encodeContract(Buffer.from(crypto.getRandomValues(new Uint8Array(32))));
      const w = depositAddress(vault, id);
      expect(sdkDepositAddress(vault, id)).toBe(w);
      expect(sdkParse(w)).toEqual({ contractId: vault, id });
    }
  });
});

describe("SDK webhook verification", () => {
  it("accepts what the server's webhook sender actually sends", async () => {
    let delivered: { headers: Record<string, string>; body: string } | undefined;
    const sender = new WebhookSender(openDb(":memory:"), {
      url: "http://shop.test/webhooks/waypoint",
      secret: SECRET,
      fetchImpl: (async (_url: string, init: RequestInit) => {
        delivered = { headers: init.headers as Record<string, string>, body: init.body as string };
        return new Response(null, { status: 200 });
      }) as typeof fetch,
    });
    expect(await sender.deliver("invoice.paid", { invoice: { id: "INV-1000", status: "paid" } })).toBe("delivered");

    const event = await verifyWebhook(SECRET, delivered!.headers["waypoint-signature"], delivered!.body);
    expect(event).toMatchObject({ type: "invoice.paid", data: { invoice: { id: "INV-1000" } } });
    await expect(verifyWebhook("wrong", delivered!.headers["waypoint-signature"], delivered!.body)).rejects.toThrow();
  });
});

describe("SDK client against the real API", () => {
  let app: FastifyInstance;
  let url: string;
  const indexer = Object.assign(new EventEmitter(), { status: { latestLedger: 1 } });
  const calls: Array<{ fn: string; args: unknown[] }> = [];
  const chain = {
    async invoke(_contract: string, fn: string, args: xdr.ScVal[]) {
      calls.push({ fn, args: args.map((a) => scValToNative(a)) });
      return `hash${calls.length}`;
    },
  };
  let seq = 0;
  const land = (muxId: bigint | null, amount: bigint) => {
    seq++;
    const r = applyTransfer(
      db,
      {
        eventId: `evt-${seq}`,
        txHash: `tx-${seq}`,
        ledger: 100 + seq,
        closedAt: new Date().toISOString(),
        tokenContract: DUSD_SAC,
        from: PAYER,
        to: VAULT,
        asset: "DUSD:GISSUER",
        amount,
        muxId,
      },
      new Map([[DUSD_SAC, "DUSD"]]),
    );
    indexer.emit("payment", r);
    return r;
  };
  const db = openDb(":memory:");

  beforeAll(async () => {
    const webhooks = { send: () => {} } as unknown as WebhookSender;
    app = await buildApp({ cfg, db, webhooks, chain: chain as unknown as Chain, indexer: indexer as unknown as Indexer });
    await app.listen({ port: 0, host: "127.0.0.1" });
    url = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    delete process.env.DASHBOARD_TOKEN;
    await app.close();
  });

  it("creates an invoice, sees it paid, and reads its payment", async () => {
    const wp = new Waypoint({ url });
    const inv = await wp.createInvoice({ amount: "12.5", asset: "DUSD", description: "Order #1" });
    expect(sdkParse(inv.depositAddress)).toEqual({ contractId: VAULT, id: BigInt(inv.muxId) });
    expect(wp.checkoutUrl(inv)).toBe(`${url}/pay/${inv.id}`);

    const waiting = wp.waitForInvoice(inv.id, { intervalMs: 10, timeoutMs: 5000 });
    land(BigInt(inv.muxId), 125_000_000n);
    const paid = await waiting;
    expect(paid).toMatchObject({ status: "paid", received: "12.5" });
    expect(paid.payments?.[0]).toMatchObject({ amount: "12.5", status: "credited", invoiceId: inv.id });
    expect((await wp.listInvoices()).map((i) => i.id)).toContain(inv.id);
  });

  it("refunds a payment that needs review, and needs the token when the server has one", async () => {
    const p = land(null, 30_000_000n).payment;
    expect((await new Waypoint({ url }).listPayments({ status: "review" })).map((x) => x.eventId)).toContain(p.event_id);

    process.env.DASHBOARD_TOKEN = "t0ken";
    await expect(new Waypoint({ url }).refundPayment(p.event_id)).rejects.toMatchObject({ status: 401 });
    const refund = await new Waypoint({ url, token: "t0ken" }).refundPayment(p.event_id, "1");
    expect(refund.payment.refunded).toBe("1");
    expect(calls.at(-1)).toMatchObject({ fn: "refund", args: [operator.publicKey(), DUSD_SAC, PAYER, 10_000_000n, 0n] });
  });

  it("reports the server's validation errors", async () => {
    await expect(new Waypoint({ url }).createInvoice({ amount: "1", asset: "BTC" })).rejects.toMatchObject({
      status: 400,
      message: expect.stringMatching(/Unknown asset/),
    });
  });
});

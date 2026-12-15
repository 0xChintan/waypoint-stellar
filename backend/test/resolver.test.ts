import { Keypair, scValToNative, type xdr } from "@stellar/stellar-sdk";
import { beforeEach, describe, expect, it } from "vitest";
import type { Chain } from "../src/chain.js";
import type { Config } from "../src/config.js";
import { openDb, type DB } from "../src/db.js";
import type { Transfer } from "../src/decode.js";
import { Resolver } from "../src/resolver.js";
import { applyTransfer, createInvoice, getInvoice, getPayment, listOutflows } from "../src/store.js";

const VAULT = "CC4VFVNM3FLJOYKCPTXNQ3AP4UKUG4C3DU3O33AOVT46DS3EZKNFOQMC";
const DUSD_SAC = "CDPAWH7QL3ZWF42KL5ZLCGCYRJY5MOW3Z2PSSZIUKIUYWE2BXMFJQOMS";
const XLM_SAC = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
const PAYER = "GAQQICMOT7GX7F7ZUCIETOA7NPOU76CJRXKGB36YXQL6ERSJGDUVIBO6";
const operator = Keypair.random();
const GRACE = 600; // seconds
const T0 = Date.parse("2026-12-15T10:00:00Z");

const cfg = {
  vaultId: VAULT,
  assets: [
    { code: "XLM", contractId: XLM_SAC, decimals: 7 },
    { code: "DUSD", contractId: DUSD_SAC, decimals: 7 },
  ],
  operatorSecret: operator.secret(),
} as Config;

/** Records refunds; can be told to fail like the contract would. */
class FakeChain {
  calls: Array<{ fn: string; args: unknown[] }> = [];
  failWith: string | null = null;
  async invoke(_contract: string, fn: string, args: xdr.ScVal[]) {
    if (this.failWith) throw new Error(this.failWith);
    this.calls.push({ fn, args: args.map((a) => scValToNative(a)) });
    return `hash${this.calls.length}`;
  }
}

let db: DB;
let chain: FakeChain;
let now: number;
let resolver: Resolver;
let seq = 0;

function pay(over: Partial<Transfer>) {
  seq++;
  return applyTransfer(
    db,
    {
      eventId: `evt-${seq}`,
      txHash: `tx-${seq}`,
      ledger: 100 + seq,
      closedAt: new Date(now).toISOString(),
      tokenContract: DUSD_SAC,
      from: PAYER,
      to: VAULT,
      asset: "DUSD:GISSUER",
      amount: 0n,
      muxId: null,
      ...over,
    },
    new Map([
      [XLM_SAC, "XLM"],
      [DUSD_SAC, "DUSD"],
    ]),
  ).payment;
}

const later = (seconds: number) => {
  now += seconds * 1000;
};

beforeEach(() => {
  db = openDb(":memory:");
  chain = new FakeChain();
  now = T0;
  resolver = new Resolver({ cfg, db, chain: chain as unknown as Chain }, { graceSeconds: GRACE, now: () => now });
});

describe("automatic refunds", () => {
  it("refunds a payment with no deposit id once the grace period is over", async () => {
    const p = pay({ amount: 30_000_000n });
    later(GRACE - 1);
    expect(await resolver.tick()).toBe(0);

    later(1);
    const events: unknown[] = [];
    resolver.on("refund", (r) => events.push(r));
    expect(await resolver.tick()).toBe(1);
    expect(chain.calls[0]).toEqual({
      fn: "refund",
      args: [operator.publicKey(), DUSD_SAC, PAYER, 30_000_000n, 0n],
    });
    expect(getPayment(db, p.event_id)?.refunded).toBe("30000000");
    expect(listOutflows(db)[0]).toMatchObject({ kind: "refund", reference: `auto · ${p.event_id}` });
    expect(events).toHaveLength(1);

    // Nothing left: never refunded twice.
    later(GRACE);
    expect(await resolver.tick()).toBe(0);
    expect(chain.calls).toHaveLength(1);
  });

  it("refunds an unknown id and a wrong-asset payment, keeping the id as reference", async () => {
    const inv = createInvoice(db, { asset: "DUSD", amount: 100n });
    pay({ amount: 5n, muxId: 999_999n });
    pay({ amount: 7n, muxId: BigInt(inv.mux_id), tokenContract: XLM_SAC });
    later(GRACE);
    expect(await resolver.tick()).toBe(2);
    expect(chain.calls.map((c) => c.args.slice(1))).toEqual([
      [DUSD_SAC, PAYER, 5n, 999_999n],
      [XLM_SAC, PAYER, 7n, BigInt(inv.mux_id)],
    ]);
    expect(getInvoice(db, inv.id)?.status).toBe("pending");
  });

  it("sends back only the excess of an overpaid invoice, which then counts as paid", async () => {
    const inv = createInvoice(db, { asset: "DUSD", amount: 100n });
    const mux = BigInt(inv.mux_id);
    pay({ amount: 60n, muxId: mux });
    later(60);
    const second = pay({ amount: 70n, muxId: mux });
    expect(getInvoice(db, inv.id)?.status).toBe("overpaid");

    later(GRACE);
    expect(await resolver.tick()).toBe(1);
    // 30 back, from the payment that went over.
    expect(chain.calls[0].args.slice(2)).toEqual([PAYER, 30n, mux]);
    expect(getPayment(db, second.event_id)?.refunded).toBe("30");
    expect(getInvoice(db, inv.id)).toMatchObject({ status: "paid", received: "130", refunded: "30" });

    later(GRACE);
    expect(await resolver.tick()).toBe(0);
  });

  it("waits for the latest payment's grace period before touching an overpaid invoice", async () => {
    const inv = createInvoice(db, { asset: "DUSD", amount: 100n });
    pay({ amount: 150n, muxId: BigInt(inv.mux_id) });
    later(GRACE / 2);
    expect(await resolver.tick()).toBe(0);
  });

  it("leaves credited payments alone", async () => {
    const inv = createInvoice(db, { asset: "DUSD", amount: 100n });
    pay({ amount: 100n, muxId: BigInt(inv.mux_id) });
    later(GRACE * 10);
    expect(await resolver.tick()).toBe(0);
    expect(chain.calls).toHaveLength(0);
  });

  it("when the on-chain cap is used up, keeps the payment in review until the next UTC day", async () => {
    const p = pay({ amount: 10n });
    later(GRACE);
    chain.failWith = "HostError: Error(Contract, #4)";
    const failures: Array<{ error: string }> = [];
    resolver.on("failed", (f) => failures.push(f));
    expect(await resolver.tick()).toBe(0);
    expect(failures[0].error).toMatch(/CapExceeded/);
    const stored = getPayment(db, p.event_id)!;
    expect(stored.auto_error).toMatch(/CapExceeded/);
    expect(stored.auto_retry_at).toBe("2026-12-16T00:00:00.000Z");

    // Still the same day: no retry, even if the chain would accept it now.
    chain.failWith = null;
    later(3600);
    expect(await resolver.tick()).toBe(0);

    now = Date.parse("2026-12-16T00:00:01Z");
    expect(await resolver.tick()).toBe(1);
    expect(getPayment(db, p.event_id)).toMatchObject({ refunded: "10", auto_error: null, auto_retry_at: null });
  });

  it("retries other failures after ten minutes", async () => {
    const p = pay({ amount: 10n });
    later(GRACE);
    chain.failWith = "Submit failed: TRY_AGAIN_LATER";
    await resolver.tick();
    expect(getPayment(db, p.event_id)?.auto_retry_at).toBe(new Date(now + 600_000).toISOString());
  });
});

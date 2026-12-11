import { beforeEach, describe, expect, it } from "vitest";
import { openDb, type DB } from "../src/db.js";
import type { Transfer } from "../src/decode.js";
import {
  applyTransfer,
  createCustomer,
  createInvoice,
  customerTotals,
  getInvoice,
  listPayments,
} from "../src/store.js";

const XLM_SAC = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
const DUSD_SAC = "CDPAWH7QL3ZWF42KL5ZLCGCYRJY5MOW3Z2PSSZIUKIUYWE2BXMFJQOMS";
const assets = new Map([
  [XLM_SAC, "XLM"],
  [DUSD_SAC, "DUSD"],
]);

let seq = 0;
function transfer(over: Partial<Transfer>): Transfer {
  seq++;
  return {
    eventId: `evt-${seq}`,
    txHash: `tx-${seq}`,
    ledger: 1000 + seq,
    closedAt: "2026-12-14T16:00:00Z",
    tokenContract: DUSD_SAC,
    from: "GPAYER",
    to: "CVAULT",
    asset: "DUSD:GISSUER",
    amount: 10n,
    muxId: null,
    ...over,
  };
}

let db: DB;
beforeEach(() => {
  db = openDb(":memory:");
});

describe("invoices", () => {
  it("allocates unique deposit ids shared with customers", () => {
    const a = createInvoice(db, { asset: "DUSD", amount: 100n });
    const c = createCustomer(db, "Acme");
    const b = createInvoice(db, { asset: "XLM", amount: 5n });
    expect([a.mux_id, c.mux_id, b.mux_id]).toEqual([1000, 1001, 1002]);
    expect(a.id).toBe("INV-1000");
    expect(c.id).toBe("CUS-1001");
  });

  it("moves pending -> partial -> paid -> overpaid", () => {
    const inv = createInvoice(db, { asset: "DUSD", amount: 100n });
    const muxId = BigInt(inv.mux_id);
    expect(applyTransfer(db, transfer({ muxId, amount: 40n }), assets).invoice?.status).toBe("partial");
    const paid = applyTransfer(db, transfer({ muxId, amount: 60n }), assets).invoice!;
    expect(paid.status).toBe("paid");
    expect(paid.received).toBe("100");
    expect(paid.paid_at).not.toBeNull();
    expect(applyTransfer(db, transfer({ muxId, amount: 1n }), assets).invoice?.status).toBe("overpaid");
  });

  it("is idempotent: replaying an event changes nothing", () => {
    const inv = createInvoice(db, { asset: "DUSD", amount: 100n });
    const t = transfer({ muxId: BigInt(inv.mux_id), amount: 100n });
    expect(applyTransfer(db, t, assets).isNew).toBe(true);
    expect(applyTransfer(db, t, assets).isNew).toBe(false);
    expect(getInvoice(db, inv.id)?.received).toBe("100");
    expect(listPayments(db)).toHaveLength(1);
  });

  it("flags a payment in the wrong asset instead of crediting it", () => {
    const inv = createInvoice(db, { asset: "DUSD", amount: 100n });
    const r = applyTransfer(db, transfer({ muxId: BigInt(inv.mux_id), tokenContract: XLM_SAC, amount: 100n }), assets);
    expect(r.payment.status).toBe("wrong_asset");
    expect(r.payment.invoice_id).toBe(inv.id);
    expect(getInvoice(db, inv.id)?.status).toBe("pending");
  });
});

describe("customers and the unattributed queue", () => {
  it("credits a customer's permanent address", () => {
    const c = createCustomer(db, "Acme");
    applyTransfer(db, transfer({ muxId: BigInt(c.mux_id), amount: 7n }), assets);
    applyTransfer(db, transfer({ muxId: BigInt(c.mux_id), amount: 3n, tokenContract: XLM_SAC }), assets);
    expect(customerTotals(db).get(c.id)).toEqual({ DUSD: 7n, XLM: 3n });
  });

  it("queues payments with no id or an unknown id", () => {
    const none = applyTransfer(db, transfer({ muxId: null }), assets);
    const unknown = applyTransfer(db, transfer({ muxId: 424242n }), assets);
    expect(none.payment.status).toBe("unattributed");
    expect(none.payment.reason).toMatch(/plain contract address/);
    expect(unknown.payment.status).toBe("unattributed");
    expect(unknown.payment.reason).toMatch(/424242/);
    expect(listPayments(db, { status: "review" })).toHaveLength(2);
    expect(listPayments(db, { status: "credited" })).toHaveLength(0);
  });

  it("keeps ids above 2^53 as exact text and queues them", () => {
    const huge = (1n << 64n) - 1n;
    const r = applyTransfer(db, transfer({ muxId: huge }), assets);
    expect(r.payment.mux_id).toBe(huge.toString());
    expect(r.payment.status).toBe("unattributed");
  });
});

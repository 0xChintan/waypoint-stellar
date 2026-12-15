import { describe, expect, it } from "vitest";
import { type Invoice, Waypoint, WaypointError } from "../src/index.js";

interface Call {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: unknown;
}

/** A fetch that records requests and answers from a queue. */
function fakeFetch(...responses: Array<[number, unknown]>) {
  const calls: Call[] = [];
  const fetch = (async (url: string, init: RequestInit) => {
    calls.push({
      method: init.method ?? "GET",
      url,
      headers: init.headers as Record<string, string>,
      body: init.body ? JSON.parse(init.body as string) : undefined,
    });
    const [status, body] = responses.shift() ?? [500, { error: "no response queued" }];
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  }) as typeof globalThis.fetch;
  return { fetch, calls };
}

const invoice = (status: Invoice["status"]): Invoice => ({
  id: "INV-1000",
  muxId: "1000",
  depositAddress: "WDSO4ZQJ6OM3W2HR7SPVHW5J6LICOC6UZZUNRZ3ZBHXWOAQS5KLM4AAAAAAAAAAD5AXPG",
  asset: "DUSD",
  amount: "12.5",
  received: status === "pending" ? "0" : "12.5",
  refunded: "0",
  status,
  description: "Order #42",
  createdAt: "2026-12-15T12:00:00Z",
  paidAt: null,
  checkoutPath: "/pay/INV-1000",
});

describe("Waypoint client", () => {
  it("creates an invoice and sends the token", async () => {
    const { fetch, calls } = fakeFetch([201, invoice("pending")]);
    const wp = new Waypoint({ url: "http://shop.test:8787/", token: "s3cret", fetch });
    const inv = await wp.createInvoice({ amount: "12.5", asset: "DUSD", description: "Order #42" });
    expect(inv.depositAddress).toMatch(/^W/);
    expect(calls[0]).toMatchObject({
      method: "POST",
      url: "http://shop.test:8787/api/invoices",
      body: { amount: "12.5", asset: "DUSD", description: "Order #42" },
      headers: { authorization: "Bearer s3cret", "content-type": "application/json" },
    });
    expect(wp.checkoutUrl(inv)).toBe("http://shop.test:8787/pay/INV-1000");
    expect(wp.checkoutUrl("INV 7")).toBe("http://shop.test:8787/pay/INV%207");
  });

  it("builds the review, refund and customer requests", async () => {
    const { fetch, calls } = fakeFetch([200, []], [200, {}], [200, {}], [201, {}]);
    const wp = new Waypoint({ url: "http://w", fetch });
    await wp.listPayments({ status: "review" });
    await wp.refundPayment("evt/1", "2");
    await wp.refundPayment("evt-2");
    await wp.createCustomer("Acme Cafe");
    expect(calls.map((c) => `${c.method} ${c.url} ${JSON.stringify(c.body ?? null)}`)).toEqual([
      "GET http://w/api/payments?status=review null",
      'POST http://w/api/payments/evt%2F1/refund {"amount":"2"}',
      "POST http://w/api/payments/evt-2/refund {}",
      'POST http://w/api/customers {"label":"Acme Cafe"}',
    ]);
    expect(calls[0].headers.authorization).toBeUndefined();
  });

  it("turns API errors into WaypointError with the server's message", async () => {
    const { fetch } = fakeFetch([400, { error: 'Unknown asset "BTC". Use one of: XLM, DUSD' }]);
    const err = await new Waypoint({ url: "http://w", fetch }).createInvoice({ amount: "1", asset: "BTC" }).catch((e) => e);
    expect(err).toBeInstanceOf(WaypointError);
    expect(err).toMatchObject({ status: 400, message: expect.stringMatching(/Unknown asset/) });
  });

  it("reports an unreachable server as status 0", async () => {
    const fetch = (async () => {
      throw new TypeError("fetch failed");
    }) as typeof globalThis.fetch;
    await expect(new Waypoint({ url: "http://w", fetch }).listInvoices()).rejects.toMatchObject({ status: 0 });
  });

  it("waits until the invoice is paid", async () => {
    const { fetch, calls } = fakeFetch([200, invoice("pending")], [200, invoice("partial")], [200, invoice("paid")]);
    const paid = await new Waypoint({ url: "http://w", fetch }).waitForInvoice("INV-1000", { intervalMs: 1 });
    expect(paid.status).toBe("paid");
    expect(calls).toHaveLength(3);
  });

  it("gives up after the timeout, and stops when aborted", async () => {
    const pending = Array.from({ length: 50 }, () => [200, invoice("pending")] as [number, unknown]);
    const wp = new Waypoint({ url: "http://w", fetch: fakeFetch(...pending).fetch });
    await expect(wp.waitForInvoice("INV-1000", { intervalMs: 5, timeoutMs: 20 })).rejects.toMatchObject({ status: 408 });
    const ctrl = new AbortController();
    const waiting = wp.waitForInvoice("INV-1000", { intervalMs: 1000, signal: ctrl.signal });
    ctrl.abort(new Error("shop closed"));
    await expect(waiting).rejects.toThrow("shop closed");
  });
});

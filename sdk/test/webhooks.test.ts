import { describe, expect, it } from "vitest";
import { sign, verifyWebhook, WebhookVerificationError } from "../src/index.js";

const SECRET = "test-secret";
const NOW = Date.parse("2026-12-15T12:00:00Z");
const T = NOW / 1000;
const BODY = JSON.stringify({ type: "invoice.paid", createdAt: "2026-12-15T12:00:00Z", data: { payment: {}, invoice: { id: "INV-1000" } } });

const header = async (body = BODY, t = T, secret = SECRET) => `t=${t},v1=${await sign(secret, t, body)}`;

describe("verifyWebhook", () => {
  it("accepts a correctly signed body and returns the event", async () => {
    const event = await verifyWebhook(SECRET, await header(), BODY, { now: NOW });
    expect(event.type).toBe("invoice.paid");
    if (event.type === "invoice.paid") expect(event.data.invoice?.id).toBe("INV-1000");
  });

  it("accepts the body as bytes", async () => {
    const event = await verifyWebhook(SECRET, await header(), new TextEncoder().encode(BODY), { now: NOW });
    expect(event.type).toBe("invoice.paid");
  });

  it("produces the HMAC-SHA256 of `${t}.${body}`", async () => {
    // Cross-checked against the server's signer in backend/test/sdk.test.ts.
    expect(await sign("key", 1, "{}")).toMatch(/^[0-9a-f]{64}$/);
    expect(await sign("key", 1, "{}")).not.toBe(await sign("key", 2, "{}"));
  });

  it("rejects a tampered body, a wrong secret, and a stale or future timestamp", async () => {
    const cases: Array<[string, string | undefined, string, number]> = [
      ["tampered", await header(), BODY.replace("INV-1000", "INV-1001"), NOW],
      ["wrong secret", await header(BODY, T, "other"), BODY, NOW],
      ["stale", await header(BODY, T - 301), BODY, NOW],
      ["future", await header(BODY, T + 301), BODY, NOW],
      ["missing", undefined, BODY, NOW],
      ["malformed", "v1=abc", BODY, NOW],
    ];
    for (const [name, h, body, now] of cases) {
      await expect(verifyWebhook(SECRET, h, body, { now }), name).rejects.toBeInstanceOf(WebhookVerificationError);
    }
  });

  it("honours a custom tolerance", async () => {
    const old = await header(BODY, T - 600);
    await expect(verifyWebhook(SECRET, old, BODY, { now: NOW })).rejects.toThrow(/tolerance/);
    await expect(verifyWebhook(SECRET, old, BODY, { now: NOW, toleranceSec: 900 })).resolves.toMatchObject({ type: "invoice.paid" });
  });

  it("refuses to verify without a secret", async () => {
    await expect(verifyWebhook("", await header(), BODY, { now: NOW })).rejects.toThrow(/secret/);
  });
});

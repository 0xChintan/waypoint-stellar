import { describe, expect, it } from "vitest";
import fixtures from "./fixtures/transfer-events.json" with { type: "json" };
import { depositAddress, isDepositAddress, parseDepositAddress } from "../src/addresses.js";
import { fromUnits, toUnits } from "../src/amount.js";
import { decodeTransfer, type EventLike } from "../src/decode.js";
import { signatureHeader, verifySignature } from "../src/webhooks.js";

const ev = fixtures.events as Record<string, EventLike>;

describe("amounts", () => {
  it("converts decimals to token units and back", () => {
    expect(toUnits("12.5", 7)).toBe(125_000_000n);
    expect(toUnits("0.0000001", 7)).toBe(1n);
    expect(toUnits("1000", 7)).toBe(10_000_000_000n);
    expect(fromUnits(125_000_000n, 7)).toBe("12.5");
    expect(fromUnits(1n, 7)).toBe("0.0000001");
    expect(fromUnits(10_000_000_000n, 7)).toBe("1000");
    expect(fromUnits(0n, 7)).toBe("0");
  });

  it("rejects bad input instead of rounding", () => {
    expect(() => toUnits("1.00000001", 7)).toThrow(/decimal places/);
    expect(() => toUnits("-1", 7)).toThrow(/Invalid/);
    expect(() => toUnits("1e3", 7)).toThrow(/Invalid/);
    expect(() => toUnits("", 7)).toThrow(/Invalid/);
  });
});

describe("W deposit addresses", () => {
  // Vector from the Dec 11 testnet feasibility test (see plan section 6b).
  const contract = "CBVI3F5LKD3T2EY3YPJCU4HPMUWCOYS37CKLAFWV54CUXUASRCZIZ5GB";
  const w = "WBVI3F5LKD3T2EY3YPJCU4HPMUWCOYS37CKLAFWV54CUXUASRCZIYAAAAAAAAAAECLCMS";

  it("encodes the known testnet vector", () => {
    expect(depositAddress(contract, 1042n)).toBe(w);
  });

  it("round-trips contract and id", () => {
    expect(parseDepositAddress(w)).toEqual({ contractId: contract, muxId: 1042n });
    const big = (1n << 64n) - 1n;
    expect(parseDepositAddress(depositAddress(contract, big)).muxId).toBe(big);
    expect(isDepositAddress(w)).toBe(true);
    expect(isDepositAddress(contract)).toBe(false);
  });

  it("rejects ids outside u64 and non-contract bases", () => {
    expect(() => depositAddress(contract, -1n)).toThrow(RangeError);
    expect(() => depositAddress(contract, 1n << 64n)).toThrow(RangeError);
    expect(() => depositAddress("GDVBRI7BDLPQRM2QFFPPKBF4U3WHMJN44LOJFEAIWCXG6BDERRV2P3FK", 1n)).toThrow();
  });
});

describe("decodeTransfer (real testnet events)", () => {
  it("reads to_muxed_id from a payment to a W address", () => {
    const t = decodeTransfer(ev.xlm_to_w_muxed_1042)!;
    expect(t.muxId).toBe(1042n);
    expect(t.amount).toBe(10_000_000n);
    expect(t.to).toBe("CBVI3F5LKD3T2EY3YPJCU4HPMUWCOYS37CKLAFWV54CUXUASRCZIZ5GB");
    expect(t.from).toBe("GDVBRI7BDLPQRM2QFFPPKBF4U3WHMJN44LOJFEAIWCXG6BDERRV2P3FK");
    expect(t.asset).toBe("native");
    expect(t.tokenContract).toBe("CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC");
  });

  it("handles the bare-amount shape for a payment without an id", () => {
    const t = decodeTransfer(ev.xlm_to_plain_c)!;
    expect(t.muxId).toBeNull();
    expect(t.amount).toBe(5_000_000n);
  });

  it("decodes a classic-asset (DUSD) payment", () => {
    const t = decodeTransfer(ev.dusd_to_w_muxed_5001)!;
    expect(t.muxId).toBe(5001n);
    expect(t.amount).toBe(250_000_000n);
    expect(t.asset).toMatch(/^DUSD:G/);
  });

  it("ignores events that are not transfers", () => {
    const notTransfer = { ...ev.xlm_to_plain_c, topic: ["AAAADwAAAARtaW50", ...ev.xlm_to_plain_c.topic!.slice(1)] };
    expect(decodeTransfer(notTransfer)).toBeNull();
  });
});

describe("webhook signatures", () => {
  const secret = "s3cret";
  const body = JSON.stringify({ type: "invoice.paid", data: { id: "INV-1000" } });

  it("verifies its own signature", () => {
    const now = Date.now();
    expect(verifySignature(secret, signatureHeader(secret, body, now), body, 300, now)).toBe(true);
  });

  it("rejects a tampered body, a wrong secret and a stale timestamp", () => {
    const now = Date.now();
    const header = signatureHeader(secret, body, now);
    expect(verifySignature(secret, header, body.replace("1000", "1001"), 300, now)).toBe(false);
    expect(verifySignature("other", header, body, 300, now)).toBe(false);
    expect(verifySignature(secret, header, body, 300, now + 10 * 60_000)).toBe(false);
    expect(verifySignature(secret, undefined, body)).toBe(false);
  });
});

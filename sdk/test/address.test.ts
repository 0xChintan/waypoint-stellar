import { describe, expect, it } from "vitest";
import { depositAddress, isDepositAddress, MAX_DEPOSIT_ID, parseDepositAddress } from "../src/index.js";

// The testnet vault from the README, and invoice addresses it handed out.
// W[VAULT, 1000] was paid on-chain in tx d1eecbfe…e34c.
const VAULT = "CDSO4ZQJ6OM3W2HR7SPVHW5J6LICOC6UZZUNRZ3ZBHXWOAQS5KLM536L";
const KNOWN: Array<[bigint, string]> = [
  [1000n, "WDSO4ZQJ6OM3W2HR7SPVHW5J6LICOC6UZZUNRZ3ZBHXWOAQS5KLM4AAAAAAAAAAD5AXPG"],
  [1001n, "WDSO4ZQJ6OM3W2HR7SPVHW5J6LICOC6UZZUNRZ3ZBHXWOAQS5KLM4AAAAAAAAAAD5EH6G"],
  [1002n, "WDSO4ZQJ6OM3W2HR7SPVHW5J6LICOC6UZZUNRZ3ZBHXWOAQS5KLM4AAAAAAAAAAD5JWNG"],
];

describe("deposit addresses", () => {
  it("matches the addresses the testnet vault handed out", () => {
    for (const [id, w] of KNOWN) {
      expect(depositAddress(VAULT, id)).toBe(w);
      expect(parseDepositAddress(w)).toEqual({ contractId: VAULT, id });
      expect(isDepositAddress(w)).toBe(true);
    }
  });

  it("round-trips the edges of the u64 range", () => {
    for (const id of [0n, 1n, 2n ** 53n + 1n, MAX_DEPOSIT_ID]) {
      expect(parseDepositAddress(depositAddress(VAULT, id))).toEqual({ contractId: VAULT, id });
    }
    expect(depositAddress(VAULT, 1000)).toBe(KNOWN[0][1]);
    expect(depositAddress(VAULT, "1000")).toBe(KNOWN[0][1]);
  });

  it("rejects ids outside u64", () => {
    expect(() => depositAddress(VAULT, -1n)).toThrow(RangeError);
    expect(() => depositAddress(VAULT, MAX_DEPOSIT_ID + 1n)).toThrow(RangeError);
  });

  it("rejects anything that is not a valid W address", () => {
    const [, w] = KNOWN[0];
    const badChecksum = w.slice(0, -1) + (w.endsWith("A") ? "B" : "A");
    for (const bad of [
      badChecksum,
      w.toLowerCase(),
      w.slice(0, -1),
      VAULT, // a plain contract id
      "GAQQICMOT7GX7F7ZUCIETOA7NPOU76CJRXKGB36YXQL6ERSJGDUVIBO6", // an account
      "",
    ]) {
      expect(isDepositAddress(bad)).toBe(false);
      expect(() => parseDepositAddress(bad)).toThrow();
    }
  });

  it("only builds addresses on a contract id", () => {
    expect(() => depositAddress("GAQQICMOT7GX7F7ZUCIETOA7NPOU76CJRXKGB36YXQL6ERSJGDUVIBO6", 1n)).toThrow(/contract id/);
    expect(() => depositAddress(KNOWN[0][1], 1n)).toThrow(/contract id/);
  });
});

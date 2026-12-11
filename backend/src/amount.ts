/**
 * Token amounts on Stellar are integers in the asset's smallest unit
 * (7 decimals for XLM, USDC and classic assets). Never use floats for money.
 */

/** "12.5" with 7 decimals -> 125000000n */
export function toUnits(value: string, decimals: number): bigint {
  const s = String(value).trim();
  if (!/^\d+(\.\d+)?$/.test(s)) throw new Error(`Invalid amount: "${value}"`);
  const [whole, frac = ""] = s.split(".");
  if (frac.length > decimals) {
    throw new Error(`Too many decimal places in "${value}" (max ${decimals})`);
  }
  const base = 10n ** BigInt(decimals);
  return BigInt(whole) * base + BigInt(frac.padEnd(decimals, "0") || "0");
}

/** 125000000n with 7 decimals -> "12.5" */
export function fromUnits(units: bigint, decimals: number): string {
  const negative = units < 0n;
  const abs = negative ? -units : units;
  const base = 10n ** BigInt(decimals);
  const whole = abs / base;
  const frac = decimals === 0 ? "" : (abs % base).toString().padStart(decimals, "0").replace(/0+$/, "");
  return `${negative ? "-" : ""}${whole}${frac ? `.${frac}` : ""}`;
}

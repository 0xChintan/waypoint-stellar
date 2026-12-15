import { type Chain, ChainError, keypair, scAddress, scI128, scU64 } from "./chain.js";
import type { Config } from "./config.js";
import type { DB } from "./db.js";
import { addRefunded, type InvoiceRow, type OutflowRow, type PaymentRow, recordOutflow } from "./store.js";

export interface RefundDeps {
  cfg: Config;
  db: DB;
  chain: Chain;
}

export interface RefundResult {
  payment: PaymentRow;
  invoice?: InvoiceRow;
  outflow: OutflowRow;
}

/**
 * Send `amount` of a payment back to whoever sent it, through the vault's
 * `refund` with the operator key, so the on-chain daily cap applies. The
 * reference is the payment's deposit id (0 when it had none).
 */
export async function refundPayment(
  { cfg, db, chain }: RefundDeps,
  p: PaymentRow,
  amount: bigint,
  label?: string,
): Promise<RefundResult> {
  const asset = cfg.assets.find((a) => a.code === p.asset);
  if (!asset) throw new ChainError(`Unknown asset ${p.asset}`);
  if (!cfg.operatorSecret) throw new ChainError("OPERATOR_SECRET is not set, so the operator cannot sign");
  const left = BigInt(p.amount) - BigInt(p.refunded);
  if (amount <= 0n || amount > left) throw new ChainError("Refund is larger than what is left of the payment");
  const operator = keypair(cfg.operatorSecret);
  const reference = BigInt(p.mux_id && /^\d+$/.test(p.mux_id) ? p.mux_id : "0");
  const hash = await chain.invoke(
    cfg.vaultId,
    "refund",
    [scAddress(operator.publicKey()), scAddress(asset.contractId), scAddress(p.from_address), scI128(amount), scU64(reference)],
    operator,
  );
  const { payment, invoice } = addRefunded(db, p.event_id, amount);
  const ref = p.invoice_id ?? p.mux_id ?? p.event_id;
  const outflow = recordOutflow(db, {
    kind: "refund",
    asset: asset.code,
    amount: amount.toString(),
    to_address: p.from_address,
    reference: label ? `${label} · ${ref}` : ref,
    tx_hash: hash,
  });
  return { payment, invoice, outflow };
}

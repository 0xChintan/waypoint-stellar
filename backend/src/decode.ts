import { scValToNative, xdr } from "@stellar/stellar-sdk";

/** Base64 XDR of the `transfer` symbol, the first topic of token transfer events. */
export const TRANSFER_TOPIC = xdr.ScVal.scvSymbol("transfer").toXDR("base64");

/** An event as returned by RPC getEvents, either raw (base64) or parsed by the SDK. */
export interface EventLike {
  id: string;
  ledger: number;
  ledgerClosedAt: string;
  txHash: string;
  contractId?: string | { contractId(): string };
  topic?: Array<string | xdr.ScVal>;
  value: string | xdr.ScVal;
}

export interface Transfer {
  eventId: string;
  txHash: string;
  ledger: number;
  closedAt: string;
  /** The token's contract (the Stellar Asset Contract that emitted the event). */
  tokenContract: string;
  from: string;
  /** Base address. For a payment to `W...` this is the `C...` contract. */
  to: string;
  /** SEP-11 asset string, e.g. "native" or "DUSD:G...". */
  asset: string;
  amount: bigint;
  /** The deposit id from `to_muxed_id`, or null for a payment without one. */
  muxId: bigint | null;
}

const asScVal = (v: string | xdr.ScVal): xdr.ScVal =>
  typeof v === "string" ? xdr.ScVal.fromXDR(v, "base64") : v;

/**
 * Decode a token `transfer` event. Since CAP-67 the data is either a bare
 * i128 amount, or a map `{ amount, to_muxed_id }` when the payment was sent to
 * a muxed address (`M...` or, since Protocol 30, `W...`).
 * Returns null for anything that is not a transfer.
 */
export function decodeTransfer(e: EventLike): Transfer | null {
  const topics = (e.topic ?? []).map(asScVal);
  if (topics.length < 3) return null;
  // SDK 17's XDR objects changed shape; scValToNative is the stable way to read them.
  if (scValToNative(topics[0]) !== "transfer") return null;

  const from = scValToNative(topics[1]);
  const to = scValToNative(topics[2]);
  if (typeof from !== "string" || typeof to !== "string") return null;
  const asset = topics[3] ? String(scValToNative(topics[3])) : "";

  const data: unknown = scValToNative(asScVal(e.value));
  let amount: bigint;
  let muxId: bigint | null = null;
  if (typeof data === "bigint") {
    amount = data;
  } else if (data && typeof data === "object" && typeof (data as { amount?: unknown }).amount === "bigint") {
    amount = (data as { amount: bigint }).amount;
    const id = (data as { to_muxed_id?: unknown }).to_muxed_id;
    // to_muxed_id can also be a string or bytes (classic memos); only u64 ids are deposit ids.
    if (typeof id === "bigint") muxId = id;
    else if (typeof id === "number") muxId = BigInt(id);
  } else {
    return null;
  }

  const tokenContract =
    typeof e.contractId === "string" ? e.contractId : (e.contractId?.contractId() ?? "");

  return {
    eventId: e.id,
    txHash: e.txHash,
    ledger: e.ledger,
    closedAt: e.ledgerClosedAt,
    tokenContract,
    from,
    to,
    asset,
    amount,
    muxId,
  };
}

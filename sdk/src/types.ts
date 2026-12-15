// The shapes the Waypoint API returns (backend/src/app.ts). Amounts are decimal
// strings in whole units ("12.5"), never floats.

export type InvoiceStatus = "pending" | "partial" | "paid" | "overpaid";

export interface Invoice {
  id: string;
  /** The 64-bit id inside the deposit address, as a string. */
  muxId: string;
  /** The invoice's own `W…` address: the vault contract plus `muxId`. */
  depositAddress: string;
  asset: string;
  amount: string;
  received: string;
  /** Sent back from this invoice's payments, e.g. the excess of an overpayment. */
  refunded: string;
  status: InvoiceStatus;
  /** Overpaid invoices: the excess the automatic refund policy will send back, and when. */
  autoRefund?: { amount: string; dueAt: string; error: string | null } | null;
  description: string;
  createdAt: string;
  paidAt: string | null;
  /** Path of the hosted checkout page, relative to the Waypoint server. */
  checkoutPath: string;
  /** Present on `getInvoice`. */
  payments?: Payment[];
}

export type PaymentStatus = "credited" | "unattributed" | "wrong_asset";

export interface Payment {
  /** The transfer event's id: unique, and the key for refunds. */
  eventId: string;
  txHash: string;
  txUrl: string;
  ledger: number;
  closedAt: string;
  asset: string;
  amount: string;
  refunded: string;
  /** The address that sent it; refunds go back here. */
  from: string;
  muxId: string | null;
  invoiceId: string | null;
  customerId: string | null;
  status: PaymentStatus;
  /** Why it needs review, when it does. */
  reason: string | null;
  /** When the automatic refund policy will send it back, and its last error. */
  autoRefund: { dueAt: string; error: string | null } | null;
}

export interface Customer {
  id: string;
  muxId: string;
  label: string;
  /** A permanent `W…` address: every payment to it is credited to this customer. */
  depositAddress: string;
  createdAt: string;
  /** Total received per asset code. */
  totals: Record<string, string>;
}

export interface Outflow {
  id: number;
  kind: "sweep" | "refund" | "payout";
  asset: string;
  amount: string;
  to_address: string;
  reference: string | null;
  tx_hash: string;
  txUrl: string;
  created_at: string;
}

export interface Refund {
  payment: Payment;
  outflow: Outflow;
  invoice?: Invoice;
}

/** A payment was matched (or not): the invoice and payment as they are now. */
export interface PaymentEventData {
  payment: Payment;
  invoice?: Invoice;
  customerId?: string;
}

/** Money went back to a payer, by hand or by the automatic refund policy. */
export interface RefundEventData extends Refund {
  /** Automatic refunds: why the payment was sent back. */
  why?: string;
}

/** The body of a webhook, after `verifyWebhook` has checked its signature. */
export type WebhookEvent = { createdAt: string } & (
  | { type: "invoice.created"; data: Invoice }
  | {
      type:
        | "invoice.paid"
        | "invoice.partial"
        | "invoice.overpaid"
        | "customer.credited"
        | "payment.unattributed"
        | "payment.wrong_asset";
      data: PaymentEventData;
    }
  | { type: "payment.refunded" | "payment.auto_refunded"; data: RefundEventData }
  | { type: "vault.swept"; data: Outflow }
);

export type WebhookEventType = WebhookEvent["type"];

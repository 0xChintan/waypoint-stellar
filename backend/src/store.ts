import { type DB, nextMuxId, transaction } from "./db.js";
import type { Transfer } from "./decode.js";

export type InvoiceStatus = "pending" | "partial" | "paid" | "overpaid";
export type PaymentStatus = "credited" | "unattributed" | "wrong_asset";

export interface InvoiceRow {
  id: string;
  mux_id: number;
  asset: string;
  amount: string;
  received: string;
  /** Credited payments sent back (overpaid excess, refunds); status uses received - refunded. */
  refunded: string;
  status: InvoiceStatus;
  description: string;
  created_at: string;
  paid_at: string | null;
}

export interface CustomerRow {
  id: string;
  mux_id: number;
  label: string;
  created_at: string;
}

export interface PaymentRow {
  event_id: string;
  tx_hash: string;
  ledger: number;
  closed_at: string;
  asset: string;
  amount: string;
  from_address: string;
  mux_id: string | null;
  invoice_id: string | null;
  customer_id: string | null;
  status: PaymentStatus;
  reason: string | null;
  refunded: string;
  auto_error: string | null;
  auto_retry_at: string | null;
}

export interface OutflowRow {
  id: number;
  kind: "sweep" | "refund" | "payout";
  asset: string;
  amount: string;
  to_address: string;
  reference: string | null;
  tx_hash: string;
  created_at: string;
}

const now = () => new Date().toISOString();

// ---------------------------------------------------------------- invoices

export function createInvoice(db: DB, input: { asset: string; amount: bigint; description?: string }): InvoiceRow {
  if (input.amount <= 0n) throw new Error("Amount must be greater than zero");
  return transaction(db, () => {
    const muxId = nextMuxId(db);
    const id = `INV-${muxId}`;
    db.prepare(
      "INSERT INTO invoices (id, mux_id, asset, amount, status, description, created_at) VALUES (?, ?, ?, ?, 'pending', ?, ?)",
    ).run(id, muxId, input.asset, input.amount.toString(), (input.description ?? "").slice(0, 200), now());
    return getInvoice(db, id)!;
  });
}

export function getInvoice(db: DB, id: string): InvoiceRow | undefined {
  return db.prepare("SELECT * FROM invoices WHERE id = ?").get(id) as InvoiceRow | undefined;
}

export function listInvoices(db: DB): InvoiceRow[] {
  return db.prepare("SELECT * FROM invoices ORDER BY mux_id DESC").all() as unknown as InvoiceRow[];
}

// ---------------------------------------------------------------- customers

export function createCustomer(db: DB, label: string): CustomerRow {
  const clean = label.trim().slice(0, 80);
  if (!clean) throw new Error("Label is required");
  return transaction(db, () => {
    const muxId = nextMuxId(db);
    const id = `CUS-${muxId}`;
    db.prepare("INSERT INTO customers (id, mux_id, label, created_at) VALUES (?, ?, ?, ?)").run(id, muxId, clean, now());
    return db.prepare("SELECT * FROM customers WHERE id = ?").get(id) as unknown as CustomerRow;
  });
}

export function listCustomers(db: DB): CustomerRow[] {
  return db.prepare("SELECT * FROM customers ORDER BY mux_id DESC").all() as unknown as CustomerRow[];
}

/** Credited totals per asset for each customer, as token units. */
export function customerTotals(db: DB): Map<string, Record<string, bigint>> {
  const rows = db
    .prepare("SELECT customer_id, asset, amount FROM payments WHERE customer_id IS NOT NULL AND status = 'credited'")
    .all() as { customer_id: string; asset: string; amount: string }[];
  const totals = new Map<string, Record<string, bigint>>();
  for (const r of rows) {
    const t = totals.get(r.customer_id) ?? {};
    t[r.asset] = (t[r.asset] ?? 0n) + BigInt(r.amount);
    totals.set(r.customer_id, t);
  }
  return totals;
}

// ---------------------------------------------------------------- payments

export function listPayments(db: DB, filter: { status?: string; invoiceId?: string; limit?: number } = {}): PaymentRow[] {
  const where: string[] = [];
  const params: string[] = [];
  if (filter.status === "review") where.push("status != 'credited'");
  else if (filter.status) {
    where.push("status = ?");
    params.push(filter.status);
  }
  if (filter.invoiceId) {
    where.push("invoice_id = ?");
    params.push(filter.invoiceId);
  }
  const sql = `SELECT * FROM payments ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY ledger DESC, event_id DESC LIMIT ${Math.min(filter.limit ?? 100, 500)}`;
  return db.prepare(sql).all(...params) as unknown as PaymentRow[];
}

export function getPayment(db: DB, eventId: string): PaymentRow | undefined {
  return db.prepare("SELECT * FROM payments WHERE event_id = ?").get(eventId) as PaymentRow | undefined;
}

/**
 * Record a refund of `amount` from a payment. A refund of a credited invoice
 * payment also lowers what the invoice counts as received, so an overpaid
 * invoice whose excess went back becomes `paid` again.
 */
export function addRefunded(db: DB, eventId: string, amount: bigint): { payment: PaymentRow; invoice?: InvoiceRow } {
  return transaction(db, () => {
    const p = getPayment(db, eventId);
    if (!p) throw new Error(`Unknown payment ${eventId}`);
    db.prepare("UPDATE payments SET refunded = ?, auto_error = NULL, auto_retry_at = NULL WHERE event_id = ?").run(
      (BigInt(p.refunded) + amount).toString(),
      eventId,
    );
    let invoice: InvoiceRow | undefined;
    if (p.status === "credited" && p.invoice_id) {
      const inv = getInvoice(db, p.invoice_id)!;
      const refunded = BigInt(inv.refunded) + amount;
      db.prepare("UPDATE invoices SET refunded = ?, status = ? WHERE id = ?").run(
        refunded.toString(),
        statusFor(BigInt(inv.received) - refunded, BigInt(inv.amount)),
        inv.id,
      );
      invoice = getInvoice(db, inv.id);
    }
    return { payment: getPayment(db, eventId)!, invoice };
  });
}

/** Remember why an automatic refund failed and when to try again. */
export function setAutoError(db: DB, eventId: string, error: string, retryAt: string): PaymentRow {
  db.prepare("UPDATE payments SET auto_error = ?, auto_retry_at = ? WHERE event_id = ?").run(error.slice(0, 300), retryAt, eventId);
  return getPayment(db, eventId)!;
}

export interface DueRefund {
  payment: PaymentRow;
  amount: bigint;
  why: string;
}

/**
 * Refunds the automatic policy should send now (`nowMs`), once a payment is
 * `graceMs` old:
 * - payments nobody can match (no id, unknown id) or in the wrong asset: what is left of them;
 * - overpaid invoices: the excess, from the latest payment that still has room.
 * Payments whose last attempt failed wait until their `auto_retry_at`.
 */
export function dueRefunds(db: DB, nowMs: number, graceMs: number): DueRefund[] {
  const ready = (p: PaymentRow) =>
    Date.parse(p.closed_at) + graceMs <= nowMs && (!p.auto_retry_at || Date.parse(p.auto_retry_at) <= nowMs);
  const left = (p: PaymentRow) => BigInt(p.amount) - BigInt(p.refunded);
  const due: DueRefund[] = [];

  const unmatched = db
    .prepare("SELECT * FROM payments WHERE status IN ('unattributed', 'wrong_asset') ORDER BY ledger, event_id")
    .all() as unknown as PaymentRow[];
  for (const p of unmatched) {
    if (left(p) > 0n && ready(p)) due.push({ payment: p, amount: left(p), why: p.reason ?? "Could not be matched" });
  }

  const overpaid = db.prepare("SELECT * FROM invoices WHERE status = 'overpaid'").all() as unknown as InvoiceRow[];
  for (const inv of overpaid) {
    let excess = BigInt(inv.received) - BigInt(inv.refunded) - BigInt(inv.amount);
    const payments = db
      .prepare("SELECT * FROM payments WHERE invoice_id = ? AND status = 'credited' ORDER BY ledger DESC, event_id DESC")
      .all(inv.id) as unknown as PaymentRow[];
    for (const p of payments) {
      if (excess <= 0n) break;
      if (left(p) <= 0n) continue;
      if (!ready(p)) break; // wait for the latest payment's grace period
      const amount = left(p) < excess ? left(p) : excess;
      due.push({ payment: p, amount, why: `${inv.id} was overpaid: sending back the excess` });
      excess -= amount;
    }
  }
  return due;
}

export interface ApplyResult {
  isNew: boolean;
  payment: PaymentRow;
  invoice?: InvoiceRow;
  customer?: CustomerRow;
}

const statusFor = (received: bigint, amount: bigint): InvoiceStatus =>
  received === 0n ? "pending" : received < amount ? "partial" : received === amount ? "paid" : "overpaid";

/**
 * Record one on-chain transfer into the vault and match it to a customer.
 *
 * - `to_muxed_id` names an invoice paid in the right asset: credit the invoice.
 * - It names an invoice but the asset is wrong: keep the link, flag for review.
 * - It names a customer: credit the customer.
 * - No id, or an id nobody was given: the unattributed queue.
 *
 * Idempotent on the event id, so re-reading events after a restart is harmless.
 */
export function applyTransfer(db: DB, t: Transfer, assetCodeBySac: ReadonlyMap<string, string>): ApplyResult {
  return transaction(db, () => {
    const existing = getPayment(db, t.eventId);
    if (existing) return { isNew: false, payment: existing };

    const asset = assetCodeBySac.get(t.tokenContract) ?? t.asset;
    let status: PaymentStatus = "unattributed";
    let reason: string | null = t.muxId === null ? "No deposit id: paid to the plain contract address" : `Unknown deposit id ${t.muxId}`;
    let invoice: InvoiceRow | undefined;
    let customer: CustomerRow | undefined;

    if (t.muxId !== null && t.muxId <= BigInt(Number.MAX_SAFE_INTEGER)) {
      invoice = db.prepare("SELECT * FROM invoices WHERE mux_id = ?").get(t.muxId) as InvoiceRow | undefined;
      if (invoice) {
        if (invoice.asset !== asset) {
          status = "wrong_asset";
          reason = `Invoice ${invoice.id} expects ${invoice.asset}, received ${asset}`;
        } else {
          const received = BigInt(invoice.received) + t.amount;
          const next = statusFor(received - BigInt(invoice.refunded), BigInt(invoice.amount));
          const paidAt = invoice.paid_at ?? (next === "paid" || next === "overpaid" ? t.closedAt : null);
          db.prepare("UPDATE invoices SET received = ?, status = ?, paid_at = ? WHERE id = ?").run(
            received.toString(),
            next,
            paidAt,
            invoice.id,
          );
          invoice = getInvoice(db, invoice.id);
          status = "credited";
          reason = null;
        }
      } else {
        customer = db.prepare("SELECT * FROM customers WHERE mux_id = ?").get(t.muxId) as CustomerRow | undefined;
        if (customer) {
          status = "credited";
          reason = null;
        }
      }
    }

    db.prepare(
      `INSERT INTO payments (event_id, tx_hash, ledger, closed_at, asset, amount, from_address, mux_id,
                             invoice_id, customer_id, status, reason)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      t.eventId,
      t.txHash,
      t.ledger,
      t.closedAt,
      asset,
      t.amount.toString(),
      t.from,
      t.muxId === null ? null : t.muxId.toString(),
      invoice?.id ?? null,
      customer?.id ?? null,
      status,
      reason,
    );
    return { isNew: true, payment: getPayment(db, t.eventId)!, invoice, customer };
  });
}

// ---------------------------------------------------------------- outflows

export function recordOutflow(db: DB, o: Omit<OutflowRow, "id" | "created_at">): OutflowRow {
  const r = db
    .prepare("INSERT INTO outflows (kind, asset, amount, to_address, reference, tx_hash, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .run(o.kind, o.asset, o.amount, o.to_address, o.reference, o.tx_hash, now());
  return db.prepare("SELECT * FROM outflows WHERE id = ?").get(r.lastInsertRowid) as unknown as OutflowRow;
}

export function listOutflows(db: DB, limit = 50): OutflowRow[] {
  return db.prepare("SELECT * FROM outflows ORDER BY id DESC LIMIT ?").all(limit) as unknown as OutflowRow[];
}

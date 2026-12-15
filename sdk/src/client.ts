import type { Customer, Invoice, InvoiceStatus, Payment, PaymentStatus, Refund } from "./types.js";

export interface WaypointOptions {
  /** Base URL of the Waypoint server, e.g. `http://127.0.0.1:8787`. */
  url: string;
  /** The server's `DASHBOARD_TOKEN`, if it has one. Needed for refunds. */
  token?: string;
  /** A custom `fetch`, e.g. for tests or retries. */
  fetch?: typeof fetch;
}

export class WaypointError extends Error {
  override name = "WaypointError";
  constructor(
    message: string,
    /** HTTP status, or 0 when the server could not be reached. */
    readonly status: number,
  ) {
    super(message);
  }
}

export interface WaitOptions {
  /** Statuses that end the wait. Default: paid or overpaid. */
  until?: InvoiceStatus[];
  /** Give up after this many ms. Default 15 minutes. */
  timeoutMs?: number;
  /** Poll interval in ms. Default 3000. */
  intervalMs?: number;
  signal?: AbortSignal;
}

/**
 * A client for one Waypoint server, for use on the merchant's own server.
 *
 * ```ts
 * const waypoint = new Waypoint({ url: "http://127.0.0.1:8787" });
 * const invoice = await waypoint.createInvoice({ amount: "12.5", asset: "USDC", description: "Order #42" });
 * // show invoice.depositAddress, or send the buyer to waypoint.checkoutUrl(invoice)
 * ```
 */
export class Waypoint {
  private readonly base: string;
  private readonly doFetch: typeof fetch;

  constructor(private readonly opts: WaypointOptions) {
    this.base = opts.url.replace(/\/+$/, "");
    this.doFetch = opts.fetch ?? ((...args) => fetch(...args));
  }

  /** Create an invoice with its own `W…` deposit address. */
  createInvoice(input: { amount: string; asset: string; description?: string }): Promise<Invoice> {
    return this.request("POST", "/api/invoices", input);
  }

  /** An invoice and the payments made to it. */
  getInvoice(id: string): Promise<Invoice> {
    return this.request("GET", `/api/invoices/${encodeURIComponent(id)}`);
  }

  listInvoices(): Promise<Invoice[]> {
    return this.request("GET", "/api/invoices");
  }

  /** Give a customer a permanent deposit address. */
  createCustomer(label: string): Promise<Customer> {
    return this.request("POST", "/api/customers", { label });
  }

  listCustomers(): Promise<Customer[]> {
    return this.request("GET", "/api/customers");
  }

  /** Payments into the vault. `review` lists the ones that could not be matched. */
  listPayments(filter: { status?: PaymentStatus | "review" } = {}): Promise<Payment[]> {
    const q = filter.status ? `?status=${encodeURIComponent(filter.status)}` : "";
    return this.request("GET", `/api/payments${q}`);
  }

  /**
   * Send a payment back to the address it came from, through the vault (the
   * contract enforces the operator's daily cap). Omit `amount` to refund all that is left.
   */
  refundPayment(eventId: string, amount?: string): Promise<Refund> {
    return this.request("POST", `/api/payments/${encodeURIComponent(eventId)}/refund`, amount ? { amount } : {});
  }

  /** The hosted checkout page for an invoice. */
  checkoutUrl(invoice: Invoice | string): string {
    const path = typeof invoice === "string" ? `/pay/${encodeURIComponent(invoice)}` : invoice.checkoutPath;
    return `${this.base}${path}`;
  }

  /**
   * Poll until the invoice reaches one of `until` (default: paid or overpaid).
   * Webhooks are the better fit on a server; this suits scripts and tests.
   */
  async waitForInvoice(id: string, opts: WaitOptions = {}): Promise<Invoice> {
    const until = opts.until ?? ["paid", "overpaid"];
    const deadline = Date.now() + (opts.timeoutMs ?? 15 * 60_000);
    for (;;) {
      opts.signal?.throwIfAborted();
      const invoice = await this.getInvoice(id);
      if (until.includes(invoice.status)) return invoice;
      if (Date.now() >= deadline) throw new WaypointError(`Timed out waiting for ${id} (still ${invoice.status})`, 408);
      await sleep(Math.min(opts.intervalMs ?? 3000, Math.max(0, deadline - Date.now())), opts.signal);
    }
  }

  private async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const headers: Record<string, string> = { accept: "application/json" };
    if (body !== undefined) headers["content-type"] = "application/json";
    if (this.opts.token) headers.authorization = `Bearer ${this.opts.token}`;
    let res: Response;
    try {
      res = await this.doFetch(`${this.base}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch (err) {
      throw new WaypointError(`Could not reach Waypoint at ${this.base}: ${(err as Error).message}`, 0);
    }
    const data = (await res.json().catch(() => null)) as { error?: string } | null;
    if (!res.ok) throw new WaypointError(data?.error ?? `${method} ${path} failed with HTTP ${res.status}`, res.status);
    return data as T;
  }
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        reject(signal.reason);
      },
      { once: true },
    );
  });
}

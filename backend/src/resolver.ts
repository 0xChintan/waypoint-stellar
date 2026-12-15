import { EventEmitter } from "node:events";
import { explainError } from "./chain.js";
import { type RefundDeps, type RefundResult, refundPayment } from "./refunds.js";
import { dueRefunds, type PaymentRow, setAutoError } from "./store.js";

export interface ResolverOptions {
  /** How long a payment waits (seconds) before it is refunded automatically. */
  graceSeconds: number;
  intervalMs?: number;
  now?: () => number;
  log?: (msg: string) => void;
}

const DAY_MS = 86_400_000;
const RETRY_MS = 10 * 60_000;

/**
 * The automatic refund policy: nothing sent to the vault stays stuck.
 * Payments that can't be matched (or arrived in the wrong asset) and the
 * excess of overpaid invoices go back to the sender once they are
 * `graceSeconds` old, giving the merchant time to sort them out by hand.
 *
 * Every refund goes through the vault with the operator key, so the on-chain
 * daily cap still applies. When the cap is used up, the payment stays in
 * review and is retried on the next UTC day.
 *
 * Emits `refund` (RefundResult & { why }) and `failed` ({ payment, error }).
 */
export class Resolver extends EventEmitter {
  private timer?: NodeJS.Timeout;
  private running = false;

  constructor(
    private deps: RefundDeps,
    private opts: ResolverOptions,
  ) {
    super();
  }

  get graceSeconds() {
    return this.opts.graceSeconds;
  }

  start() {
    this.timer = setInterval(() => void this.tick(), this.opts.intervalMs ?? 15_000);
  }

  stop() {
    clearInterval(this.timer);
  }

  /** Send every refund that is due. Returns how many went out. */
  async tick(): Promise<number> {
    if (this.running) return 0;
    this.running = true;
    let sent = 0;
    try {
      const now = this.opts.now?.() ?? Date.now();
      for (const due of dueRefunds(this.deps.db, now, this.opts.graceSeconds * 1000)) {
        try {
          const result: RefundResult = await refundPayment(this.deps, due.payment, due.amount, "auto");
          sent++;
          this.opts.log?.(`auto-refunded ${due.amount} ${due.payment.asset} to ${due.payment.from_address}: ${due.why}`);
          this.emit("refund", { ...result, why: due.why });
        } catch (err) {
          const error = explainError(err);
          const retryAt = /CapExceeded/.test(error) ? Math.floor(now / DAY_MS + 1) * DAY_MS : now + RETRY_MS;
          const payment: PaymentRow = setAutoError(this.deps.db, due.payment.event_id, error, new Date(retryAt).toISOString());
          this.opts.log?.(`auto-refund of ${due.payment.event_id} failed: ${error}`);
          this.emit("failed", { payment, error });
        }
      }
    } finally {
      this.running = false;
    }
    return sent;
  }
}

import { createHmac, timingSafeEqual } from "node:crypto";
import type { DB } from "./db.js";

/**
 * Webhook signatures: header `Waypoint-Signature: t=<unix>,v1=<hex>` where
 * v1 = HMAC-SHA256(secret, `${t}.${rawBody}`). Receivers recompute it and
 * reject stale timestamps to block replays.
 */
export const SIGNATURE_HEADER = "waypoint-signature";

export function sign(secret: string, timestamp: number, body: string): string {
  return createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex");
}

export function signatureHeader(secret: string, body: string, nowMs = Date.now()): string {
  const t = Math.floor(nowMs / 1000);
  return `t=${t},v1=${sign(secret, t, body)}`;
}

export function verifySignature(
  secret: string,
  header: string | undefined,
  body: string,
  toleranceSec = 300,
  nowMs = Date.now(),
): boolean {
  if (!header) return false;
  const parts = Object.fromEntries(
    header.split(",").map((p) => {
      const i = p.indexOf("=");
      return [p.slice(0, i).trim(), p.slice(i + 1).trim()];
    }),
  );
  const t = Number(parts.t);
  if (!Number.isFinite(t) || !parts.v1) return false;
  if (Math.abs(nowMs / 1000 - t) > toleranceSec) return false;
  const expected = Buffer.from(sign(secret, t, body), "hex");
  const given = Buffer.from(parts.v1, "hex");
  return expected.length === given.length && timingSafeEqual(expected, given);
}

export interface WebhookOptions {
  url?: string;
  secret: string;
  attempts?: number;
  baseDelayMs?: number;
  fetchImpl?: typeof fetch;
  log?: (msg: string) => void;
}

/** Sends signed webhooks with exponential backoff and records each delivery. */
export class WebhookSender {
  constructor(
    private db: DB,
    private opts: WebhookOptions,
  ) {}

  /** Fire and forget: returns immediately, retries in the background. */
  send(type: string, data: unknown): void {
    void this.deliver(type, data);
  }

  async deliver(type: string, data: unknown): Promise<"delivered" | "failed" | "skipped"> {
    const body = JSON.stringify({ type, createdAt: new Date().toISOString(), data });
    const row = this.db
      .prepare("INSERT INTO webhook_deliveries (type, payload, status, attempts, created_at) VALUES (?, ?, ?, 0, ?)")
      .run(type, body, this.opts.url ? "pending" : "skipped", new Date().toISOString());
    const id = Number(row.lastInsertRowid);
    if (!this.opts.url) return "skipped";

    const attempts = this.opts.attempts ?? 5;
    const baseDelay = this.opts.baseDelayMs ?? 500;
    const doFetch = this.opts.fetchImpl ?? fetch;
    let lastError = "";
    for (let attempt = 1; attempt <= attempts; attempt++) {
      try {
        const res = await doFetch(this.opts.url, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            [SIGNATURE_HEADER]: signatureHeader(this.opts.secret, body),
          },
          body,
          signal: AbortSignal.timeout(5_000),
        });
        if (res.ok) {
          this.update(id, "delivered", attempt, null);
          return "delivered";
        }
        lastError = `HTTP ${res.status}`;
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
      }
      this.update(id, "retrying", attempt, lastError);
      if (attempt < attempts) await new Promise((r) => setTimeout(r, baseDelay * 2 ** (attempt - 1)));
    }
    this.update(id, "failed", attempts, lastError);
    this.opts.log?.(`webhook ${type} failed after ${attempts} attempts: ${lastError}`);
    return "failed";
  }

  private update(id: number, status: string, attempts: number, error: string | null) {
    this.db
      .prepare("UPDATE webhook_deliveries SET status = ?, attempts = ?, last_error = ? WHERE id = ?")
      .run(status, attempts, error, id);
  }
}

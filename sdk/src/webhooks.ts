import type { WebhookEvent } from "./types.js";

/** The header Waypoint signs each webhook with: `t=<unix seconds>,v1=<hex HMAC-SHA256>`. */
export const SIGNATURE_HEADER = "waypoint-signature";

export class WebhookVerificationError extends Error {
  override name = "WebhookVerificationError";
}

export interface VerifyOptions {
  /** Reject signatures older (or newer) than this many seconds. Default 300. */
  toleranceSec?: number;
  /** Current time in ms, for tests. */
  now?: number;
}

/**
 * Check a webhook's signature and return its event. Throws
 * `WebhookVerificationError` when the signature is missing, wrong or stale.
 *
 * Pass the body exactly as received (the raw string or bytes), not re-serialized JSON.
 * Uses Web Crypto, so it runs in Node 20+, Deno, Bun and edge runtimes.
 */
export async function verifyWebhook(
  secret: string,
  header: string | null | undefined,
  rawBody: string | Uint8Array,
  opts: VerifyOptions = {},
): Promise<WebhookEvent> {
  if (!secret) throw new WebhookVerificationError("No webhook secret configured");
  if (!header) throw new WebhookVerificationError(`Missing ${SIGNATURE_HEADER} header`);
  const parts = new Map(
    header.split(",").map((part) => {
      const i = part.indexOf("=");
      return [part.slice(0, i).trim(), part.slice(i + 1).trim()] as const;
    }),
  );
  const t = Number(parts.get("t"));
  const given = parts.get("v1")?.toLowerCase();
  if (!Number.isInteger(t) || !given) throw new WebhookVerificationError("Malformed signature header");
  const now = opts.now ?? Date.now();
  if (Math.abs(now / 1000 - t) > (opts.toleranceSec ?? 300)) {
    throw new WebhookVerificationError("Signature timestamp is outside the tolerance (replayed or clock skew)");
  }

  const body = typeof rawBody === "string" ? new TextEncoder().encode(rawBody) : rawBody;
  const expected = await sign(secret, t, body);
  if (!constantTimeEqual(expected, given)) throw new WebhookVerificationError("Signature does not match");

  try {
    return JSON.parse(new TextDecoder().decode(body)) as WebhookEvent;
  } catch {
    throw new WebhookVerificationError("Body is not JSON");
  }
}

/** HMAC-SHA256(secret, `${t}.${body}`) as lowercase hex. */
export async function sign(secret: string, t: number, body: string | Uint8Array): Promise<string> {
  const enc = new TextEncoder();
  const bytes = typeof body === "string" ? enc.encode(body) : body;
  const prefix = enc.encode(`${t}.`);
  const message = new Uint8Array(prefix.length + bytes.length);
  message.set(prefix);
  message.set(bytes, prefix.length);
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, message));
  return Array.from(mac, (b) => b.toString(16).padStart(2, "0")).join("");
}

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

import { useEffect, useRef, useState } from "react";

/** "12.5" -> 125000000n for 7 decimals. Mirrors backend/src/amount.ts. */
export function toUnits(value: string, decimals: number): bigint {
  const s = value.trim();
  if (!/^\d+(\.\d+)?$/.test(s)) throw new Error(`Invalid amount: "${value}"`);
  const [whole, frac = ""] = s.split(".");
  if (frac.length > decimals) throw new Error(`Max ${decimals} decimal places`);
  return BigInt(whole) * 10n ** BigInt(decimals) + BigInt(frac.padEnd(decimals, "0") || "0");
}

export function short(address: string, head = 6, tail = 6): string {
  return address.length > head + tail + 1 ? `${address.slice(0, head)}…${address.slice(-tail)}` : address;
}

export function money(amount: string): string {
  const [w, f] = amount.split(".");
  return `${Number(w).toLocaleString("en-US")}${f ? `.${f}` : ""}`;
}

export function ago(iso: string | null | undefined): string {
  if (!iso) return "";
  const s = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return new Date(iso).toLocaleDateString();
}

export type StreamHandler = (event: string, data: unknown) => void;

/** Subscribe to the backend's server-sent events; reconnects automatically. */
export function useStream(onEvent: StreamHandler): boolean {
  const handler = useRef(onEvent);
  handler.current = onEvent;
  const [connected, setConnected] = useState(false);
  useEffect(() => {
    const es = new EventSource("/api/stream");
    const types = ["hello", "invoice", "payment", "customer", "outflow", "webhook"];
    const listeners = types.map((t) => {
      const fn = (e: MessageEvent) => handler.current(t, JSON.parse(e.data));
      es.addEventListener(t, fn);
      return [t, fn] as const;
    });
    es.onopen = () => setConnected(true);
    es.onerror = () => setConnected(false);
    return () => {
      for (const [t, fn] of listeners) es.removeEventListener(t, fn);
      es.close();
    };
  }, []);
  return connected;
}

/** Re-render every `ms` so relative times stay fresh. */
export function useTick(ms = 10_000) {
  const [, set] = useState(0);
  useEffect(() => {
    const id = setInterval(() => set((n) => n + 1), ms);
    return () => clearInterval(id);
  }, [ms]);
}

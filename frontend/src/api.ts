// Types mirror the DTOs in backend/src/app.ts.

export interface Asset {
  code: string;
  contractId: string;
  decimals: number;
}

export interface AppConfig {
  network: string;
  networkPassphrase: string;
  rpcUrl: string;
  vaultId: string;
  explorer: string;
  assets: Asset[];
  roles: { admin: string; operator: string; treasury: string };
  demo: { payer: boolean; webhookInbox: boolean };
  tokenRequired: boolean;
}

export type InvoiceStatus = "pending" | "partial" | "paid" | "overpaid";

export interface Invoice {
  id: string;
  muxId: string;
  depositAddress: string;
  asset: string;
  amount: string;
  received: string;
  /** Sent back from this invoice's payments, e.g. the excess of an overpayment. */
  refunded: string;
  status: InvoiceStatus;
  /** Overpaid: the excess the automatic refund policy will send back, and when. */
  autoRefund?: { amount: string; dueAt: string; error: string | null } | null;
  description: string;
  createdAt: string;
  paidAt: string | null;
  checkoutPath: string;
  payments?: Payment[];
}

export interface Payment {
  eventId: string;
  txHash: string;
  txUrl: string;
  ledger: number;
  closedAt: string;
  asset: string;
  amount: string;
  refunded: string;
  from: string;
  muxId: string | null;
  invoiceId: string | null;
  customerId: string | null;
  status: "credited" | "unattributed" | "wrong_asset";
  reason: string | null;
  /** When the automatic refund policy will send it back, and its last error. Null when off or done. */
  autoRefund: { dueAt: string; error: string | null } | null;
}

export interface Customer {
  id: string;
  muxId: string;
  label: string;
  depositAddress: string;
  createdAt: string;
  totals: Record<string, string>;
}

export interface VaultAsset {
  code: string;
  contractId: string;
  balance: string;
  cap: string;
  spentToday: string;
}

/** Which code the vault runs (see contracts/factory: fleet upgrades). */
export interface VaultCode {
  version: number | null;
  mode: "fleet" | "pinned" | "builtin";
  wasmHash: string | null;
  fleet: {
    factory: string;
    wasmHash: string;
    delaySeconds: number;
    pending: { wasmHash: string; eta: string } | null;
  } | null;
}

export interface VaultStatus {
  vaultId: string;
  paused: boolean;
  roles: AppConfig["roles"];
  assets: VaultAsset[];
  code: VaultCode | null;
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

export interface WebhookEntry {
  receivedAt: string;
  type: string;
  valid: boolean;
  subject: string;
}

export interface IndexerStatus {
  running: boolean;
  latestLedger: number | null;
  lastPollAt: string | null;
  lastError: string | null;
}

const TOKEN_KEY = "waypoint.dashboardToken";

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  const headers: Record<string, string> = {};
  if (body !== undefined) headers["content-type"] = "application/json";
  const token = localStorage.getItem(TOKEN_KEY);
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetch(`/api${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401) {
    const t = window.prompt("This action needs the dashboard token (DASHBOARD_TOKEN):");
    if (t) {
      localStorage.setItem(TOKEN_KEY, t);
      return request(method, path, body);
    }
  }
  if (!res.ok) throw new Error((data as { error?: string }).error ?? `HTTP ${res.status}`);
  return data as T;
}

export const api = {
  config: () => request<AppConfig>("GET", "/config"),
  status: () => request<{ indexer: IndexerStatus | null }>("GET", "/status"),
  vault: () => request<VaultStatus>("GET", "/vault"),
  invoices: () => request<Invoice[]>("GET", "/invoices"),
  invoice: (id: string) => request<Invoice>("GET", `/invoices/${encodeURIComponent(id)}`),
  createInvoice: (b: { amount: string; asset: string; description: string }) => request<Invoice>("POST", "/invoices", b),
  customers: () => request<Customer[]>("GET", "/customers"),
  createCustomer: (label: string) => request<Customer>("POST", "/customers", { label }),
  payments: (status?: string) => request<Payment[]>("GET", `/payments${status ? `?status=${status}` : ""}`),
  outflows: () => request<Outflow[]>("GET", "/outflows"),
  webhooks: () => request<{ inbox: WebhookEntry[] }>("GET", "/demo/webhooks"),
  sweep: (asset: string, amount?: string) => request<Outflow>("POST", "/vault/sweep", { asset, amount }),
  refund: (eventId: string, amount?: string) =>
    request<{ payment: Payment; outflow: Outflow }>("POST", `/payments/${encodeURIComponent(eventId)}/refund`, { amount }),
  demoPay: (b: { invoiceId?: string; to?: string; asset?: string; amount?: string }) =>
    request<{ txHash: string; txUrl: string; amount: string; asset: string }>("POST", "/demo/pay", b),
};

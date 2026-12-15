import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export interface Asset {
  code: string;
  contractId: string;
  decimals: number;
}

export interface Config {
  network: string;
  rpcUrl: string;
  networkPassphrase: string;
  vaultId: string;
  /** Platform factory the vault was created by (fleet mode), if any. */
  factoryId?: string;
  assets: Asset[];
  startLedger: number;
  roles: { admin: string; operator: string; treasury: string };
  operatorSecret?: string;
  demoPayerSecret?: string;
  webhookUrl?: string;
  webhookSecret: string;
  /** Seconds before unmatched payments and overpaid excess are refunded automatically; null = off. */
  autoRefundAfter: number | null;
  port: number;
  dbPath: string;
  pollMs: number;
  explorer: string;
  frontendDist: string;
}

const here = path.dirname(fileURLToPath(import.meta.url));
const backendRoot = path.resolve(here, "..");

function required(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`Missing ${name}. Run scripts/deploy.sh (or npm run demo) to create backend/.env.`);
  return v;
}

/** ASSETS="XLM:C...:7,DUSD:C...:7" */
export function parseAssets(spec: string): Asset[] {
  return spec
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => {
      const [code, contractId, decimals = "7"] = s.split(":");
      if (!code || !contractId?.startsWith("C")) throw new Error(`Bad ASSETS entry: ${s}`);
      return { code, contractId, decimals: Number(decimals) };
    });
}

/** AUTO_REFUND_AFTER: seconds (default 900), or "off". */
export function parseAutoRefund(value: string | undefined): number | null {
  if (value === undefined || value === "") return 900;
  if (/^(off|false|no|0)$/i.test(value)) return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) throw new Error(`Bad AUTO_REFUND_AFTER: ${value} (seconds, or "off")`);
  return n;
}

export function loadConfig(): Config {
  const envFile = path.join(backendRoot, ".env");
  if (existsSync(envFile)) process.loadEnvFile(envFile);

  const vaultId = required("VAULT_ID");
  const network = process.env.NETWORK ?? "testnet";
  const port = Number(process.env.PORT ?? 8787);
  const dataDir = path.join(backendRoot, ".data");
  mkdirSync(dataDir, { recursive: true });

  return {
    network,
    rpcUrl: process.env.RPC_URL ?? "https://soroban-testnet.stellar.org",
    networkPassphrase: process.env.NETWORK_PASSPHRASE ?? "Test SDF Network ; September 2015",
    vaultId,
    factoryId: process.env.FACTORY_ID || undefined,
    assets: parseAssets(required("ASSETS")),
    startLedger: Number(required("START_LEDGER")),
    roles: { admin: required("ADMIN"), operator: required("OPERATOR"), treasury: required("TREASURY") },
    operatorSecret: process.env.OPERATOR_SECRET || undefined,
    demoPayerSecret: process.env.DEMO_PAYER_SECRET || undefined,
    // Default: deliver to the built-in demo inbox so the signed webhook is visible in the dashboard.
    webhookUrl: process.env.WEBHOOK_URL || `http://127.0.0.1:${port}/api/demo/webhook-inbox`,
    webhookSecret: required("WEBHOOK_SECRET"),
    autoRefundAfter: parseAutoRefund(process.env.AUTO_REFUND_AFTER),
    port,
    // One database per vault, so redeploying starts clean.
    dbPath: process.env.DB_PATH ?? path.join(dataDir, `${vaultId}.db`),
    pollMs: Number(process.env.POLL_MS ?? 2000),
    explorer: network === "testnet" ? "https://stellar.expert/explorer/testnet" : "https://stellar.expert/explorer/public",
    frontendDist: path.resolve(backendRoot, "../frontend/dist"),
  };
}

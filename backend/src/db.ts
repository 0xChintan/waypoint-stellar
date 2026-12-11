import { DatabaseSync } from "node:sqlite";

export type DB = DatabaseSync;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS kv (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS invoices (
  id          TEXT PRIMARY KEY,
  mux_id      INTEGER NOT NULL UNIQUE,
  asset       TEXT NOT NULL,
  amount      TEXT NOT NULL,             -- token units (integer string)
  received    TEXT NOT NULL DEFAULT '0', -- token units credited so far
  status      TEXT NOT NULL,             -- pending | partial | paid | overpaid
  description TEXT NOT NULL DEFAULT '',
  created_at  TEXT NOT NULL,
  paid_at     TEXT
);

CREATE TABLE IF NOT EXISTS customers (
  id         TEXT PRIMARY KEY,
  mux_id     INTEGER NOT NULL UNIQUE,
  label      TEXT NOT NULL,
  created_at TEXT NOT NULL
);

-- One row per on-chain transfer into the vault. event_id makes replays harmless.
CREATE TABLE IF NOT EXISTS payments (
  event_id     TEXT PRIMARY KEY,
  tx_hash      TEXT NOT NULL,
  ledger       INTEGER NOT NULL,
  closed_at    TEXT NOT NULL,
  asset        TEXT NOT NULL,
  amount       TEXT NOT NULL,
  from_address TEXT NOT NULL,
  mux_id       TEXT,                     -- u64 as text; NULL when paid to the plain C... address
  invoice_id   TEXT,
  customer_id  TEXT,
  status       TEXT NOT NULL,            -- credited | unattributed | wrong_asset
  reason       TEXT,
  refunded     TEXT NOT NULL DEFAULT '0'
);
CREATE INDEX IF NOT EXISTS payments_invoice ON payments (invoice_id);
CREATE INDEX IF NOT EXISTS payments_customer ON payments (customer_id);
CREATE INDEX IF NOT EXISTS payments_status ON payments (status);

CREATE TABLE IF NOT EXISTS outflows (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  kind       TEXT NOT NULL,              -- sweep | refund | payout
  asset      TEXT NOT NULL,
  amount     TEXT NOT NULL,
  to_address TEXT NOT NULL,
  reference  TEXT,
  tx_hash    TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS webhook_deliveries (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  type       TEXT NOT NULL,
  payload    TEXT NOT NULL,
  status     TEXT NOT NULL,              -- pending | retrying | delivered | failed | skipped
  attempts   INTEGER NOT NULL,
  last_error TEXT,
  created_at TEXT NOT NULL
);
`;

export function openDb(path: string): DB {
  const db = new DatabaseSync(path);
  if (path !== ":memory:") db.exec("PRAGMA journal_mode = WAL;");
  db.exec(SCHEMA);
  return db;
}

export function kvGet(db: DB, key: string): string | undefined {
  const row = db.prepare("SELECT value FROM kv WHERE key = ?").get(key) as { value: string } | undefined;
  return row?.value;
}

export function kvSet(db: DB, key: string, value: string): void {
  db.prepare("INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(
    key,
    value,
  );
}

/** Run `fn` in a write transaction. */
export function transaction<T>(db: DB, fn: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

/** Allocate the next deposit id. Invoices and customers share one sequence. */
export function nextMuxId(db: DB): bigint {
  const current = BigInt(kvGet(db, "next_mux_id") ?? "1000");
  kvSet(db, "next_mux_id", (current + 1n).toString());
  return current;
}

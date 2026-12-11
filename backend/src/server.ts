import { buildApp } from "./app.js";
import { Chain } from "./chain.js";
import { loadConfig } from "./config.js";
import { openDb } from "./db.js";
import { Indexer } from "./indexer.js";
import { WebhookSender } from "./webhooks.js";

const cfg = loadConfig();
const log = (msg: string) => console.log(`[waypoint] ${msg}`);

const db = openDb(cfg.dbPath);
const chain = new Chain(cfg.rpcUrl, cfg.networkPassphrase);
const indexer = new Indexer({
  server: chain.server,
  db,
  vaultId: cfg.vaultId,
  assets: cfg.assets,
  startLedger: cfg.startLedger,
  pollMs: cfg.pollMs,
  log,
});
const webhooks = new WebhookSender(db, { url: cfg.webhookUrl, secret: cfg.webhookSecret, log });

const app = await buildApp({ cfg, db, chain, indexer, webhooks });
const host = process.env.HOST ?? "127.0.0.1";
await app.listen({ port: cfg.port, host });
indexer.start();

log(`network   ${cfg.network}`);
log(`vault     ${cfg.vaultId}`);
log(`explorer  ${cfg.explorer}/contract/${cfg.vaultId}`);
log(`assets    ${cfg.assets.map((a) => a.code).join(", ")}`);
log(`dashboard http://${host === "0.0.0.0" ? "localhost" : host}:${cfg.port}`);

const shutdown = async () => {
  indexer.stop();
  await app.close();
  db.close();
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

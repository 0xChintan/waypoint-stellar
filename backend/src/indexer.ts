import { EventEmitter } from "node:events";
import { Address, type rpc } from "@stellar/stellar-sdk";
import { type DB, kvGet, kvSet } from "./db.js";
import { decodeTransfer, TRANSFER_TOPIC } from "./decode.js";
import { type ApplyResult, applyTransfer } from "./store.js";
import type { Asset } from "./config.js";

export interface IndexerDeps {
  server: Pick<rpc.Server, "getEvents" | "getLatestLedger">;
  db: DB;
  vaultId: string;
  assets: Asset[];
  startLedger: number;
  pollMs: number;
  log?: (msg: string) => void;
}

export interface IndexerStatus {
  running: boolean;
  latestLedger: number | null;
  lastPollAt: string | null;
  lastError: string | null;
}

/**
 * Polls RPC `getEvents` for token transfers into the vault and applies each
 * one to the ledger. Every transfer with `to == vault` matches, whether it was
 * sent to a `W...` deposit address or to the plain `C...` address.
 *
 * Emits "payment" with an ApplyResult for each new payment.
 */
export class Indexer extends EventEmitter {
  private timer: NodeJS.Timeout | undefined;
  private stopped = true;
  readonly status: IndexerStatus = { running: false, latestLedger: null, lastPollAt: null, lastError: null };
  private readonly assetBySac: Map<string, string>;

  constructor(private deps: IndexerDeps) {
    super();
    this.assetBySac = new Map(deps.assets.map((a) => [a.contractId, a.code]));
  }

  filters(): rpc.Api.EventFilter[] {
    const vault = new Address(this.deps.vaultId).toScVal().toXDR("base64");
    return [
      {
        type: "contract",
        contractIds: this.deps.assets.map((a) => a.contractId).slice(0, 5),
        topics: [[TRANSFER_TOPIC, "*", vault, "*"]],
      },
    ];
  }

  /** One poll. Returns the new payments it recorded. */
  async tick(): Promise<ApplyResult[]> {
    const { server, db } = this.deps;
    const cursor = kvGet(db, "events_cursor");
    const filters = this.filters();
    let res: rpc.Api.GetEventsResponse;
    try {
      res = cursor
        ? await server.getEvents({ filters, cursor, limit: 200 })
        : await server.getEvents({ filters, startLedger: this.startLedger(), limit: 200 });
    } catch (err) {
      // Our start point fell out of the RPC's retention window: resume from the oldest it has.
      if (!cursor && /startLedger|ledger range|out of range/i.test(String(err))) {
        const latest = (await server.getLatestLedger()).sequence;
        this.deps.log?.(`start ledger outside RPC retention; restarting near ledger ${latest}`);
        kvSet(db, "start_ledger", String(Math.max(latest - 100, 1)));
      }
      throw err;
    }

    const recorded: ApplyResult[] = [];
    for (const e of res.events) {
      const t = decodeTransfer(e);
      if (!t || t.to !== this.deps.vaultId) continue;
      const result = applyTransfer(db, t, this.assetBySac);
      if (result.isNew) {
        recorded.push(result);
        this.emit("payment", result);
      }
    }
    if (res.cursor) kvSet(db, "events_cursor", res.cursor);
    this.status.latestLedger = res.latestLedger;
    this.status.lastPollAt = new Date().toISOString();
    this.status.lastError = null;
    return recorded;
  }

  private startLedger(): number {
    return Number(kvGet(this.deps.db, "start_ledger") ?? this.deps.startLedger);
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.status.running = true;
    const loop = async () => {
      if (this.stopped) return;
      try {
        await this.tick();
      } catch (err) {
        this.status.lastError = err instanceof Error ? err.message : String(err);
        this.deps.log?.(`indexer: ${this.status.lastError}`);
      }
      if (!this.stopped) this.timer = setTimeout(loop, this.deps.pollMs);
    };
    void loop();
  }

  stop(): void {
    this.stopped = true;
    this.status.running = false;
    if (this.timer) clearTimeout(this.timer);
  }
}

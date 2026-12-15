import { useCallback, useEffect, useRef, useState } from "react";
import {
  type AppConfig,
  api,
  type Customer,
  type IndexerStatus,
  type Invoice,
  type Outflow,
  type Payment,
  type VaultCode,
  type VaultStatus,
  type WebhookEntry,
} from "./api";
import { ago, money, short, useStream, useTick } from "./lib";
import { ActionButton, Addr, Badge, Card, Empty } from "./ui";

export function Dashboard({ config }: { config: AppConfig }) {
  useTick();
  const [invoices, setInvoices] = useState<Invoice[]>([]);
  const [payments, setPayments] = useState<Payment[]>([]);
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [outflows, setOutflows] = useState<Outflow[]>([]);
  const [webhooks, setWebhooks] = useState<WebhookEntry[]>([]);
  const [vault, setVault] = useState<VaultStatus | null>(null);
  const [vaultError, setVaultError] = useState<string | null>(null);
  const [indexer, setIndexer] = useState<IndexerStatus | null>(null);
  const [flash, setFlash] = useState<string | null>(null);

  const loadVault = useCallback(async () => {
    try {
      setVault(await api.vault());
      setVaultError(null);
    } catch (err) {
      setVaultError((err as Error).message);
    }
  }, []);

  const loadAll = useCallback(async () => {
    const [i, p, c, o, w, s] = await Promise.all([
      api.invoices(),
      api.payments(),
      api.customers(),
      api.outflows(),
      config.demo.webhookInbox ? api.webhooks() : Promise.resolve({ inbox: [] }),
      api.status(),
    ]);
    setInvoices(i);
    setPayments(p);
    setCustomers(c);
    setOutflows(o);
    setWebhooks(w.inbox);
    setIndexer(s.indexer);
  }, [config.demo.webhookInbox]);

  useEffect(() => {
    void loadAll();
    void loadVault();
    const id = setInterval(() => api.status().then((s) => setIndexer(s.indexer)), 5_000);
    return () => clearInterval(id);
  }, [loadAll, loadVault]);

  // Coalesce bursts of events into one refresh.
  const pending = useRef<number | undefined>(undefined);
  const refreshSoon = () => {
    window.clearTimeout(pending.current);
    pending.current = window.setTimeout(() => {
      void loadAll();
      void loadVault();
    }, 300);
  };

  const live = useStream((event, data) => {
    if (event === "payment") {
      const p = data as Payment;
      if (p.status === "credited" && p.invoiceId) setFlash(`${p.invoiceId} received ${money(p.amount)} ${p.asset}`);
      else if (p.status === "credited") setFlash(`${p.customerId} received ${money(p.amount)} ${p.asset}`);
      else setFlash(`Payment needs review: ${money(p.amount)} ${p.asset}`);
      window.setTimeout(() => setFlash(null), 4_000);
    }
    if (event === "webhook") setWebhooks((w) => [data as WebhookEntry, ...w].slice(0, 30));
    if (event !== "hello" && event !== "webhook") refreshSoon();
  });

  const review = payments.filter((p) => p.status !== "credited");
  // Fully refunded ones stay listed for the record but no longer need anyone.
  const open = review.filter((p) => Number(p.refunded) < Number(p.amount)).length;
  const paidCount = invoices.filter((i) => i.status === "paid" || i.status === "overpaid").length;
  const volume = payments
    .filter((p) => p.status === "credited")
    .reduce<Record<string, number>>((acc, p) => ({ ...acc, [p.asset]: (acc[p.asset] ?? 0) + Number(p.amount) }), {});

  return (
    <div className="app">
      <header className="topbar">
        <div className="brand">
          <span className="logo-mark">W</span>
          <div>
            <div className="brand-name">Waypoint</div>
            <div className="brand-sub">One contract. Unlimited deposit addresses.</div>
          </div>
        </div>
        <div className="topbar-right">
          <span className="pill">{config.network}</span>
          <span className={`live ${live && indexer?.running && !indexer.lastError ? "on" : "off"}`}>
            <span className="dot" />
            {indexer?.lastError ? "Indexer error" : live ? `Live · ledger ${indexer?.latestLedger ?? "…"}` : "Connecting…"}
          </span>
          <a className="btn-ghost" href={`${config.explorer}/contract/${config.vaultId}`} target="_blank" rel="noreferrer">
            Vault {short(config.vaultId, 4, 4)} ↗
          </a>
        </div>
      </header>

      {flash && <div className="flash">{flash}</div>}

      <main className="grid">
        <div className="stats">
          <Stat label="Invoices paid" value={`${paidCount} / ${invoices.length}`} />
          <Stat
            label="Received"
            value={Object.keys(volume).length ? Object.entries(volume).map(([a, v]) => `${money(String(v))} ${a}`).join(" · ") : "-"}
          />
          <Stat label="Needs review" value={String(open)} tone={open ? "warn" : undefined} />
          <Stat label="Customer addresses" value={String(customers.length)} />
        </div>

        <VaultCard config={config} vault={vault} error={vaultError} onChanged={loadVault} />

        <InvoicesCard config={config} invoices={invoices} />

        <div className="two">
          <ReviewCard config={config} items={review} />
          <CustomersCard customers={customers} />
        </div>

        <div className="two">
          <PaymentsCard payments={payments} />
          <ActivityCard outflows={outflows} webhooks={webhooks} showWebhooks={config.demo.webhookInbox} />
        </div>
      </main>

      <footer className="foot muted small">
        Testnet demo. Deposit addresses are muxed contract addresses (Protocol 30, CAP-84): the vault contract plus a 64-bit id.
      </footer>
    </div>
  );
}

function Stat({ label, value, tone }: { label: string; value: string; tone?: "warn" }) {
  return (
    <div className={`stat ${tone ?? ""}`}>
      <div className="stat-label">{label}</div>
      <div className="stat-value">{value}</div>
    </div>
  );
}

function VaultCard({
  config,
  vault,
  error,
  onChanged,
}: {
  config: AppConfig;
  vault: VaultStatus | null;
  error: string | null;
  onChanged: () => Promise<void>;
}) {
  return (
    <Card
      title="Vault"
      aside={
        vault &&
        (vault.paused ? (
          <span className="badge badge-wrong_asset">Paused for operator</span>
        ) : (
          <span className="badge badge-paid">Active</span>
        ))
      }
    >
      {error && <p className="error-text">{error}</p>}
      {!vault && !error && <span className="spinner" />}
      {vault && (
        <>
          <div className="vault-assets">
            {vault.assets.map((a) => {
              const cap = Number(a.cap);
              const pct = cap > 0 ? Math.min(100, (Number(a.spentToday) / cap) * 100) : 0;
              return (
                <div key={a.code} className="vault-asset">
                  <div className="vault-asset-head">
                    <span className="asset-code">{a.code}</span>
                    <span className="vault-balance">{money(a.balance)}</span>
                  </div>
                  <div className="meter" title="Operator refunds and payouts today, against the daily cap">
                    <div className="meter-fill" style={{ width: `${pct}%` }} />
                  </div>
                  <div className="muted small">
                    Operator cap today: {money(a.spentToday)} / {money(a.cap)} {a.code}
                  </div>
                  <ActionButton
                    className="btn btn-secondary btn-sm"
                    disabled={Number(a.balance) <= 0}
                    onClick={async () => {
                      await api.sweep(a.code);
                      await onChanged();
                    }}
                  >
                    Sweep all to treasury
                  </ActionButton>
                </div>
              );
            })}
          </div>
          <div className="roles">
            <div>
              <span className="muted small">Admin (cold key)</span>
              <Addr value={config.roles.admin} href={`${config.explorer}/account/${config.roles.admin}`} />
            </div>
            <div>
              <span className="muted small">Operator (capped hot key)</span>
              <Addr value={config.roles.operator} href={`${config.explorer}/account/${config.roles.operator}`} />
            </div>
            <div>
              <span className="muted small">Treasury (only sweep target)</span>
              <Addr value={config.roles.treasury} href={`${config.explorer}/account/${config.roles.treasury}`} />
            </div>
          </div>
          {vault.code && <VaultCodePanel config={config} code={vault.code} />}
        </>
      )}
    </Card>
  );
}

const duration = (seconds: number) =>
  seconds >= 86_400 ? `${Math.round(seconds / 86_400)} d` : seconds >= 3_600 ? `${Math.round(seconds / 3_600)} h` : `${Math.round(seconds / 60)} min`;

/** Which code the vault runs, and any fleet upgrade waiting on the timelock. */
function VaultCodePanel({ config, code }: { config: AppConfig; code: VaultCode }) {
  useTick(10_000);
  const fleet = code.fleet;
  const pending = fleet?.pending;
  const msLeft = pending ? new Date(pending.eta).getTime() - Date.now() : 0;
  const pinCommand =
    code.wasmHash &&
    `stellar contract invoke --id ${config.vaultId} --source <your admin key> --network ${config.network} -- pin --wasm_hash ${code.wasmHash}`;
  return (
    <div className="vault-code">
      <div>
        <span className="muted small">Code</span>
        <div>
          {code.version !== null && <strong>v{code.version}</strong>}{" "}
          {code.mode === "fleet" ? "follows the platform fleet" : code.mode === "pinned" ? "pinned to its own Wasm" : "built-in"}
          {code.wasmHash && (
            <>
              {" · "}
              <code title={code.wasmHash}>{short(code.wasmHash, 8, 4)}</code>
            </>
          )}
        </div>
      </div>
      {fleet && (
        <div>
          <span className="muted small">Fleet upgrades</span>
          <div>
            {duration(fleet.delaySeconds)} timelock · factory{" "}
            <Addr value={fleet.factory} href={`${config.explorer}/contract/${fleet.factory}`} head={4} tail={4} />
          </div>
        </div>
      )}
      {pending && (
        <div className="notice upgrade-notice">
          <strong>Fleet upgrade proposed</strong>: <code>{short(fleet.wasmHash, 8, 4)}</code> → <code>{short(pending.wasmHash, 8, 4)}</code>.{" "}
          {code.mode === "fleet"
            ? msLeft > 0
              ? `It can apply to this vault in ${duration(msLeft / 1000)} (${new Date(pending.eta).toLocaleTimeString()}).`
              : "The timelock has passed: it applies as soon as anyone calls apply_upgrade."
            : "This vault is pinned, so it won't change."}
          {code.mode === "fleet" && pinCommand && (
            <>
              {" "}To keep the current code, the vault admin pins it first:
              <pre>{pinCommand}</pre>
            </>
          )}
        </div>
      )}
    </div>
  );
}

function InvoicesCard({ config, invoices }: { config: AppConfig; invoices: Invoice[] }) {
  const [amount, setAmount] = useState("25");
  const [asset, setAsset] = useState(config.assets[config.assets.length - 1]?.code ?? "XLM");
  const [description, setDescription] = useState("");

  return (
    <Card title="Invoices" aside={<span className="muted small">Each invoice gets its own W… address</span>}>
      <form
        className="inline-form"
        onSubmit={(e) => e.preventDefault()}
      >
        <input aria-label="Amount" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} placeholder="Amount" />
        <select aria-label="Asset" value={asset} onChange={(e) => setAsset(e.target.value)}>
          {config.assets.map((a) => (
            <option key={a.code}>{a.code}</option>
          ))}
        </select>
        <input
          aria-label="Description"
          className="grow"
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          placeholder="Description (optional)"
          maxLength={200}
        />
        <ActionButton
          className="btn btn-primary"
          onClick={async () => {
            await api.createInvoice({ amount, asset, description });
            setDescription("");
          }}
        >
          Create invoice
        </ActionButton>
      </form>

      {invoices.length === 0 ? (
        <Empty>No invoices yet. Create one, then open its checkout page to pay it.</Empty>
      ) : (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Invoice</th>
                <th>Deposit address</th>
                <th className="num">Amount</th>
                <th className="num">Received</th>
                <th>Status</th>
                <th>Created</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {invoices.map((i) => (
                <tr key={i.id}>
                  <td>
                    <strong>{i.id}</strong>
                    {i.description && <div className="muted small clip">{i.description}</div>}
                  </td>
                  <td>
                    <Addr value={i.depositAddress} head={5} tail={8} />
                  </td>
                  <td className="num">
                    {money(i.amount)} <span className="muted">{i.asset}</span>
                  </td>
                  <td className="num">
                    {money(i.received)}
                    {Number(i.refunded) > 0 && <div className="muted small">{money(i.refunded)} refunded</div>}
                  </td>
                  <td>
                    <Badge status={i.status} />
                    {i.autoRefund && (
                      <div
                        className={`small auto-refund${i.autoRefund.error ? " auto-refund-error" : ""}`}
                        title={i.autoRefund.error ?? undefined}
                      >
                        {i.autoRefund.error
                          ? `Excess refund failed, retry ${until(i.autoRefund.dueAt)}`
                          : `${money(i.autoRefund.amount)} excess goes back ${until(i.autoRefund.dueAt)}`}
                      </div>
                    )}
                  </td>
                  <td className="muted small">{ago(i.createdAt)}</td>
                  <td>
                    <a className="btn-ghost btn-xs" href={i.checkoutPath} target="_blank" rel="noreferrer">
                      Checkout ↗
                    </a>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  );
}

/** "in 9 min", "in 40 s", or "now". */
const until = (iso: string) => {
  const s = Math.round((Date.parse(iso) - Date.now()) / 1000);
  return s <= 0 ? "now" : s < 90 ? `in ${s} s` : s < 5400 ? `in ${Math.round(s / 60)} min` : `in ${Math.round(s / 3600)} h`;
};

function AutoRefundNote({ p }: { p: Payment }) {
  if (!p.autoRefund) return null;
  const { dueAt, error } = p.autoRefund;
  return error ? (
    <div className="small auto-refund auto-refund-error" title={error}>
      Automatic refund failed: {error.split(":")[0]}. Next try {until(dueAt)}.
    </div>
  ) : (
    <div className="small auto-refund">Goes back to the sender automatically {until(dueAt)}, unless you act first.</div>
  );
}

function ReviewCard({ config, items }: { config: AppConfig; items: Payment[] }) {
  useTick(5_000);
  return (
    <Card title="Needs review" aside={<span className="muted small">Payments with no matching deposit id</span>}>
      {items.length === 0 ? (
        <Empty>Nothing to review. Payments without a known deposit id or in the wrong asset land here.</Empty>
      ) : (
        <ul className="list">
          {items.map((p) => {
            const left = Number(p.amount) - Number(p.refunded);
            return (
              <li key={p.eventId}>
                <div className="list-main">
                  <div>
                    <strong>
                      {money(p.amount)} {p.asset}
                    </strong>{" "}
                    <Badge status={p.status} />
                  </div>
                  <div className="muted small">{p.reason}</div>
                  <div className="muted small">
                    from <Addr value={p.from} href={`${config.explorer}/account/${p.from}`} head={4} tail={4} /> ·{" "}
                    <a href={p.txUrl} target="_blank" rel="noreferrer">
                      tx ↗
                    </a>
                    {Number(p.refunded) > 0 && <> · refunded {money(p.refunded)}</>}
                  </div>
                  {left > 0 && <AutoRefundNote p={p} />}
                </div>
                {left > 0 ? (
                  <ActionButton className="btn btn-secondary btn-sm" onClick={() => api.refund(p.eventId)}>
                    Refund {money(String(left))}
                  </ActionButton>
                ) : (
                  <span className="badge badge-paid">Refunded</span>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </Card>
  );
}

function CustomersCard({ customers }: { customers: Customer[] }) {
  const [label, setLabel] = useState("");
  return (
    <Card title="Customer addresses" aside={<span className="muted small">Permanent addresses, like exchange deposits</span>}>
      <form className="inline-form" onSubmit={(e) => e.preventDefault()}>
        <input className="grow" value={label} onChange={(e) => setLabel(e.target.value)} placeholder="Customer name" maxLength={80} />
        <ActionButton
          className="btn btn-primary"
          disabled={!label.trim()}
          onClick={async () => {
            await api.createCustomer(label);
            setLabel("");
          }}
        >
          Add customer
        </ActionButton>
      </form>
      {customers.length === 0 ? (
        <Empty>Give a customer a permanent deposit address. Every payment to it is credited to them.</Empty>
      ) : (
        <ul className="list">
          {customers.map((c) => (
            <li key={c.id}>
              <div className="list-main">
                <div>
                  <strong>{c.label}</strong> <span className="muted small">{c.id}</span>
                </div>
                <Addr value={c.depositAddress} head={5} tail={8} />
              </div>
              <div className="num small">
                {Object.keys(c.totals).length
                  ? Object.entries(c.totals).map(([a, v]) => (
                      <div key={a}>
                        {money(v)} <span className="muted">{a}</span>
                      </div>
                    ))
                  : <span className="muted">No deposits</span>}
              </div>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

function PaymentsCard({ payments }: { payments: Payment[] }) {
  return (
    <Card title="Incoming payments" aside={<span className="muted small">Read from token transfer events</span>}>
      {payments.length === 0 ? (
        <Empty>Waiting for the first payment into the vault.</Empty>
      ) : (
        <ul className="list">
          {payments.slice(0, 12).map((p) => (
            <li key={p.eventId}>
              <div className="list-main">
                <div>
                  <strong>
                    {money(p.amount)} {p.asset}
                  </strong>{" "}
                  <span className="muted small">
                    → {p.invoiceId ?? p.customerId ?? (p.muxId ? `id ${p.muxId}` : "plain C… address")}
                  </span>
                </div>
                <div className="muted small">
                  ledger {p.ledger} · {ago(p.closedAt)} ·{" "}
                  <a href={p.txUrl} target="_blank" rel="noreferrer">
                    tx ↗
                  </a>
                </div>
              </div>
              <Badge status={p.status} />
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

function ActivityCard({ outflows, webhooks, showWebhooks }: { outflows: Outflow[]; webhooks: WebhookEntry[]; showWebhooks: boolean }) {
  return (
    <Card title="Activity">
      <h3 className="sub">Money out</h3>
      {outflows.length === 0 ? (
        <Empty>No sweeps or refunds yet.</Empty>
      ) : (
        <ul className="list compact">
          {outflows.slice(0, 6).map((o) => (
            <li key={o.id}>
              <span>
                <span className={`kind kind-${o.kind}`}>{o.kind}</span> {money(o.amount)} {o.asset} → {short(o.to_address, 4, 4)}
              </span>
              <a href={o.txUrl} target="_blank" rel="noreferrer" className="small">
                tx ↗
              </a>
            </li>
          ))}
        </ul>
      )}
      {showWebhooks && (
        <>
          <h3 className="sub">Webhooks received (signature checked)</h3>
          {webhooks.length === 0 ? (
            <Empty>No webhooks yet.</Empty>
          ) : (
            <ul className="list compact">
              {webhooks.slice(0, 6).map((w, i) => (
                <li key={`${w.receivedAt}-${i}`}>
                  <span>
                    <code>{w.type}</code> <span className="muted small">{w.subject.length > 20 ? short(w.subject, 6, 4) : w.subject}</span>
                  </span>
                  <span className={w.valid ? "ok small" : "error-text small"}>{w.valid ? "✓ valid" : "✗ invalid"}</span>
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </Card>
  );
}

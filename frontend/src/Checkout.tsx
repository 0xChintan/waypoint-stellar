import QRCode from "qrcode";
import { useCallback, useEffect, useState } from "react";
import { type AppConfig, api, type Invoice, type Payment } from "./api";
import { money, toUnits, useStream } from "./lib";
import { ActionButton, Badge, CopyButton } from "./ui";
import { payWithWallet } from "./wallet";

export function Checkout({ id, config }: { id: string; config: AppConfig }) {
  const [invoice, setInvoice] = useState<Invoice | null>(null);
  const [notFound, setNotFound] = useState(false);
  const [qr, setQr] = useState<string>("");
  const [step, setStep] = useState<string | null>(null);
  const [lastTx, setLastTx] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setInvoice(await api.invoice(id));
    } catch {
      setNotFound(true);
    }
  }, [id]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (invoice) QRCode.toDataURL(invoice.depositAddress, { margin: 1, width: 220 }).then(setQr);
  }, [invoice?.depositAddress]);

  useStream((event, data) => {
    if (event === "invoice" && (data as Invoice).id === id) void load();
    if (event === "payment" && (data as Payment).invoiceId === id) void load();
  });

  if (notFound) return <div className="checkout"><div className="pay-card"><h1>Invoice not found</h1></div></div>;
  if (!invoice) return <div className="checkout"><div className="pay-card"><span className="spinner" /></div></div>;

  const asset = config.assets.find((a) => a.code === invoice.asset)!;
  const settled = invoice.status === "paid" || invoice.status === "overpaid";
  const remaining = (() => {
    const r = toUnits(invoice.amount, asset.decimals) - toUnits(invoice.received, asset.decimals);
    return r > 0n ? r : 0n;
  })();
  const cliCommand = `stellar contract invoke --id ${asset.contractId} --source <your-key> --network ${config.network} -- transfer --from <your-key> --to ${invoice.depositAddress} --amount ${remaining}`;

  return (
    <div className="checkout">
      <div className="pay-card">
        <div className="pay-merchant">
          <span className="logo-mark">W</span>
          <div>
            <div className="pay-merchant-name">Waypoint demo store</div>
            <div className="muted small">Invoice {invoice.id}</div>
          </div>
          <Badge status={invoice.status} />
        </div>

        <div className="pay-amount">
          <span className="pay-amount-value">{money(invoice.amount)}</span>
          <span className="pay-amount-asset">{invoice.asset}</span>
        </div>
        {invoice.description && <p className="pay-desc">{invoice.description}</p>}
        {invoice.status === "partial" && (
          <p className="notice">
            Received {money(invoice.received)} {invoice.asset}. {money(invoice.amount)} is due in total.
          </p>
        )}

        {settled ? (
          <div className="pay-success">
            <div className="check">✓</div>
            <h2>Payment received</h2>
            <p className="muted">
              Matched to this invoice automatically from the deposit ID in the transfer event. No memo needed.
            </p>
            {invoice.payments?.map((p) => (
              <a key={p.eventId} href={p.txUrl} target="_blank" rel="noreferrer" className="tx-link">
                {money(p.amount)} {p.asset} · view transaction ↗
              </a>
            ))}
          </div>
        ) : (
          <>
            <div className="pay-address">
              <div className="pay-label">
                Send {invoice.asset} to this address <span className="muted">(no memo needed)</span>
              </div>
              <div className="pay-address-row">
                {qr && <img src={qr} alt="Deposit address QR code" width={132} height={132} />}
                <div className="pay-address-text">
                  <code>{invoice.depositAddress}</code>
                  <CopyButton value={invoice.depositAddress} label="Copy address" />
                </div>
              </div>
            </div>

            <div className="pay-actions">
              <ActionButton
                className="btn btn-primary btn-lg"
                onClick={async () => {
                  try {
                    const hash = await payWithWallet({
                      rpcUrl: config.rpcUrl,
                      networkPassphrase: config.networkPassphrase,
                      tokenContract: asset.contractId,
                      to: invoice.depositAddress,
                      amount: remaining,
                      onStep: setStep,
                    });
                    setLastTx(hash);
                    setStep("Sent. Waiting for confirmation…");
                  } catch (err) {
                    setStep(null);
                    throw err;
                  }
                }}
              >
                Pay with wallet
              </ActionButton>
              {config.demo.payer && (
                <ActionButton
                  className="btn btn-secondary btn-lg"
                  onClick={async () => {
                    setStep("Demo payer is sending…");
                    const r = await api.demoPay({ invoiceId: invoice.id });
                    setLastTx(r.txHash);
                    setStep("Sent. Waiting for confirmation…");
                  }}
                >
                  Pay with demo payer
                </ActionButton>
              )}
            </div>
            {step && <p className="step">{step}</p>}
            {lastTx && (
              <a className="tx-link" href={`${config.explorer}/tx/${lastTx}`} target="_blank" rel="noreferrer">
                Transaction {lastTx.slice(0, 10)}… ↗
              </a>
            )}

            <details className="pay-cli">
              <summary>Pay from the command line</summary>
              <pre>{cliCommand}</pre>
              <CopyButton value={cliCommand} label="Copy command" />
            </details>
          </>
        )}
      </div>
      <p className="pay-foot muted small">
        {config.network} · deposit ID {invoice.muxId} on vault{" "}
        <a href={`${config.explorer}/contract/${config.vaultId}`} target="_blank" rel="noreferrer">
          {config.vaultId.slice(0, 8)}…
        </a>{" "}
        · Powered by Waypoint
      </p>
    </div>
  );
}

import { type ReactNode, useState } from "react";
import { short } from "./lib";

const STATUS_LABEL: Record<string, string> = {
  pending: "Awaiting payment",
  partial: "Partially paid",
  paid: "Paid",
  overpaid: "Overpaid",
  credited: "Credited",
  unattributed: "Unattributed",
  wrong_asset: "Wrong asset",
};

export function Badge({ status }: { status: string }) {
  return <span className={`badge badge-${status}`}>{STATUS_LABEL[status] ?? status}</span>;
}

export function CopyButton({ value, label = "Copy" }: { value: string; label?: string }) {
  const [done, setDone] = useState(false);
  return (
    <button
      type="button"
      className="btn-ghost btn-xs"
      onClick={async () => {
        await navigator.clipboard.writeText(value);
        setDone(true);
        setTimeout(() => setDone(false), 1200);
      }}
      title={value}
    >
      {done ? "Copied" : label}
    </button>
  );
}

export function Addr({ value, href, head, tail }: { value: string; href?: string; head?: number; tail?: number }) {
  const text = <code className="addr">{short(value, head, tail)}</code>;
  return (
    <span className="addr-wrap">
      {href ? (
        <a href={href} target="_blank" rel="noreferrer" title={value}>
          {text}
        </a>
      ) : (
        <span title={value}>{text}</span>
      )}
      <CopyButton value={value} />
    </span>
  );
}

export function Card({ title, aside, children, className = "" }: { title: ReactNode; aside?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <section className={`card ${className}`}>
      <header className="card-head">
        <h2>{title}</h2>
        {aside}
      </header>
      {children}
    </section>
  );
}

export function Empty({ children }: { children: ReactNode }) {
  return <p className="empty">{children}</p>;
}

/** A button that runs an async action, shows progress, and surfaces errors. */
export function ActionButton({
  onClick,
  children,
  className = "btn",
  disabled,
}: {
  onClick: () => Promise<unknown>;
  children: ReactNode;
  className?: string;
  disabled?: boolean;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <span className="action">
      <button
        type="button"
        className={className}
        disabled={busy || disabled}
        onClick={async () => {
          setBusy(true);
          setError(null);
          try {
            await onClick();
          } catch (err) {
            setError((err as Error).message);
          } finally {
            setBusy(false);
          }
        }}
      >
        {busy ? <span className="spinner" aria-label="Working" /> : children}
      </button>
      {error && <span className="error-text">{error}</span>}
    </span>
  );
}

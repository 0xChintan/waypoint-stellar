import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { type AppConfig, api } from "./api";
import { Checkout } from "./Checkout";
import { Dashboard } from "./Dashboard";
import "./styles.css";

function App() {
  const [config, setConfig] = useState<AppConfig | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api.config().then(setConfig, (err: Error) => setError(err.message));
  }, []);

  if (error) {
    return (
      <div className="boot">
        <h1>Can't reach the Waypoint backend</h1>
        <p className="muted">{error}</p>
        <p className="muted">Start it with <code>npm run demo</code> (or <code>npm start</code> after deploying).</p>
      </div>
    );
  }
  if (!config) return <div className="boot"><span className="spinner" /></div>;

  const pay = window.location.pathname.match(/^\/pay\/([^/]+)/);
  return pay ? <Checkout id={decodeURIComponent(pay[1])} config={config} /> : <Dashboard config={config} />;
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);

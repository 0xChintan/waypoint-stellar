# Waypoint

**One Soroban contract gives every invoice and every customer its own Stellar deposit address. Nobody needs a memo.**

Waypoint uses the muxed contract addresses (`W…`) added in Protocol 30 (CAP-84). One vault contract can hand out up to 2^64 deposit addresses, one per invoice or customer. Paying one is an ordinary token transfer to that address. The funds land in the vault, the token's transfer event carries the deposit id, and Waypoint matches the payment to its invoice within a few seconds. Money only leaves the vault under contract rules: sweeps go to a fixed treasury, and the operator's refunds and payouts are capped per day.

```
payer ──transfer(to = W[vault, 1042])──▶ vault contract (C…)          merchant
                                          │                              ▲
             token emits transfer event:  │                              │ signed webhook
             to = vault, to_muxed_id=1042 ▼                              │ invoice.paid
                                   Waypoint indexer ──▶ INV-1042 = paid ─┘
```

## Why

Shared deposit accounts on Stellar tell customers apart by memo. Customers forget the memo or type it wrong, and the money then sits in a support queue until someone traces it by hand. Today's alternatives each cost something:

| | Memo | Muxed account (`M…`) | One account per customer | **Waypoint (`W…`)** |
|---|---|---|---|---|
| Payer has to copy a second field | yes | no | no | **no** |
| Base reserve and key per customer | no | no | yes | **no** |
| Funds held by | a classic account | a classic account | many classic accounts | **one contract with rules** |
| Outflow limits and pause enforced on-chain | no | no | no | **yes** |
| Refund to another platform's deposit id | manual memo | manual memo | manual memo | **`refund(to: W…)` keeps the id** |

The main users are merchants, payroll and invoicing tools, and exchanges or on-ramps that already run "deposit address per user" on other chains and want the same on Stellar without an account per user.

## What's new for Stellar

- **Muxed contract addresses (CAP-84, SEP-23).** `W…` = contract id + 64-bit id. Protocol 30 lets Stellar Asset Contract (SAC) transfers target them.
- **Transfer events carry the id (CAP-67).** A transfer to `W[vault, n]` emits `topics: ["transfer", from, vault, asset]` with data `{ amount, to_muxed_id: n }`. A contract can't read the id on-chain, so attribution happens off-chain from events. Waypoint is built around that.
- **Outflows accept `MuxedAddress`.** The vault's `refund` and `payout` take a `MuxedAddress`, so a refund can go back to an exchange's `W…` deposit address and arrive with its id. The contract test `operator_refund_to_w_address_within_cap` and the testnet tx below show this.

## How to run

Requirements: Node.js 22.13+ (Waypoint uses `node:sqlite`), Rust with the `wasm32v1-none` target, and [Stellar CLI](https://developers.stellar.org/docs/tools/cli) 30.0.1+.

```bash
npm run demo
```

The first run takes a few minutes. It:

1. creates and funds testnet identities (`waypoint-admin`, `-operator`, `-treasury`, `-payer`, `-issuer`) with friendbot;
2. builds the contract and deploys a fresh vault, issues a demo stablecoin `DUSD`, mints some to the payer and sets daily caps;
3. writes `backend/.env` (testnet keys only; git-ignored);
4. builds the dashboard and starts the server on <http://127.0.0.1:8787>;
5. creates three invoices and a customer, pays two invoices from the CLI to their `W…` addresses, and sends one payment to the bare vault address so you can see it land in **Needs review**.

Later runs reuse the deployment. Use `FRESH=1 npm run demo` to deploy a new vault, `PORT=…` to change the port, and `WAYPOINT_KEY_PREFIX=…` to use other key names.

Things to try in the dashboard:

- Open an invoice's checkout page (`/pay/INV-…`). It shows the `W…` address, a QR code and a CLI command. Click **Pay with demo payer**, or **Pay with wallet** to use a testnet wallet. The page switches to *Payment received* as soon as the event is indexed.
- **Needs review**: payments with no deposit id, an unknown id, or the wrong asset. Refund one: the contract checks the operator's daily cap.
- **Vault**: balances, cap usage, and **Sweep** to the treasury.
- **Activity**: money out, plus every webhook with its signature check.

Paying a deposit address from the CLI:

```bash
stellar contract invoke --id <DUSD SAC> --source waypoint-payer --network testnet \
  -- transfer --from waypoint-payer --to <W… address> --amount 250000000   # 25 DUSD
```

Tests:

```bash
npm test             # cargo test (15 contract tests) + vitest (28 backend tests)
npm run typecheck
cargo clippy --all-targets -- -D warnings
```

Step by step without the demo script: `npm install`, `npm run deploy`, then `npm start`.

### Environment variables

`scripts/deploy.sh` writes `backend/.env` for you (git-ignored). [`backend/.env.example`](backend/.env.example) shows the format; it contains no real keys.

| Variable | Meaning |
|---|---|
| `NETWORK`, `RPC_URL`, `NETWORK_PASSPHRASE` | Stellar network to use (testnet by default) |
| `VAULT_ID` | the deployed vault contract |
| `ASSETS` | `CODE:SAC_CONTRACT:DECIMALS`, comma-separated, e.g. `XLM:C…:7,DUSD:C…:7` |
| `START_LEDGER` | ledger the indexer starts from (the deploy ledger) |
| `ADMIN`, `OPERATOR`, `TREASURY` | public keys of the vault's roles, shown in the dashboard |
| `OPERATOR_SECRET` | testnet operator key the server signs refunds and sweeps with |
| `DEMO_PAYER_SECRET` | testnet key behind *Pay with demo payer*; leave empty to turn it off |
| `WEBHOOK_SECRET` | HMAC key for webhook signatures |
| `WEBHOOK_URL` | optional; defaults to the built-in demo inbox |
| `DASHBOARD_TOKEN` | optional; when set, refunds, sweeps and demo payments need `Authorization: Bearer <token>` |
| `HOST`, `PORT` | bind address and port (default `127.0.0.1:8787`) |

## On-chain proof (Stellar testnet)

| What | Id |
|---|---|
| Vault contract | [`CC4VFVNM3FLJOYKCPTXNQ3AP4UKUG4C3DU3O33AOVT46DS3EZKNFOQMC`](https://stellar.expert/explorer/testnet/contract/CC4VFVNM3FLJOYKCPTXNQ3AP4UKUG4C3DU3O33AOVT46DS3EZKNFOQMC) |
| DUSD (SAC) | [`CDPAWH7QL3ZWF42KL5ZLCGCYRJY5MOW3Z2PSSZIUKIUYWE2BXMFJQOMS`](https://stellar.expert/explorer/testnet/contract/CDPAWH7QL3ZWF42KL5ZLCGCYRJY5MOW3Z2PSSZIUKIUYWE2BXMFJQOMS) |
| XLM (SAC) | `CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC` |
| Invoice INV-1000 paid (25 DUSD to `W[vault, 1000]`) | [`336151fa…a986`](https://stellar.expert/explorer/testnet/tx/336151fae210c36009d7d6bca3e93c141a7e1f569666061da0cc692ea902a986) |
| Invoice INV-1001 paid from the checkout page (120 DUSD) | [`79da682b…781e`](https://stellar.expert/explorer/testnet/tx/79da682bc35feb93ed24fda760b19371815f19e063293618fb120e513a16781e) |
| Payment to an unknown id (5001), held for review | [`72d9b3fc…5663`](https://stellar.expert/explorer/testnet/tx/72d9b3fc02a6733d6ee765896fc15bf702f0c4fbeefb32fe769ceaef8de65663) |
| Operator refund (capped) of that payment | [`88712211…2686`](https://stellar.expert/explorer/testnet/tx/88712211857ab813ab7669c83e1fadccca3587854a65c2c3968f99ec3d492686) |
| Refund to another contract's `W…` address (id 9 kept in the event) | [`8aa49771…c814`](https://stellar.expert/explorer/testnet/tx/8aa497713b60c469fbed1bf932fb050c45fa9694cc69d43957be1e1c551bc814) |
| Operator sweep to treasury | [`423c335e…2798`](https://stellar.expert/explorer/testnet/tx/423c335e77e184d59da8577141f81cb61675acc857d9d7cd35c3aac4db2e2798) |
| Feasibility check: XLM to a `W…` address, event has `to_muxed_id: 1042` | [`77a0d321…144a`](https://stellar.expert/explorer/testnet/tx/77a0d3212979603b05ee12f2f901cfb70d253ba7c7da1ff0a2e50bd36cd2144a) |

Each `npm run demo` deploys its own vault, so your run prints its own ids and hashes.

## How it is built

```
contracts/vault/   Soroban contract (Rust, soroban-sdk 30): custody, roles, caps, pause, events
backend/           Node + TypeScript: indexer, invoice/customer store (SQLite), REST + SSE API, webhooks
frontend/          React + Vite: merchant dashboard and hosted checkout page
scripts/           deploy.sh (testnet), demo.sh (one-command demo)
```

### Vault contract

| Function | Who | What |
|---|---|---|
| `__constructor(admin, operator, treasury)` | deployer | sets roles |
| `sweep(caller, token, amount)` | operator or admin | always pays the **treasury** |
| `refund(caller, token, to: MuxedAddress, amount, reference)` | operator (capped) or admin | sends back to a `G`, `C`, `M` or `W` address and emits `Refund` |
| `payout(caller, token, to: MuxedAddress, amount, reference)` | operator (capped) or admin | same rules, emits `Payout` |
| `set_daily_cap(token, cap)` | admin | the operator's refund + payout limit per token per UTC day |
| `pause` / `unpause` | admin | blocks the operator; the admin can still move funds |
| `set_admin` (old and new admin both sign), `set_operator`, `set_treasury`, `upgrade` | admin | |
| `balance(token)`, `cap_status(token)`, `admin()`, `operator()`, `treasury()`, `paused()` | anyone | views |

The operator key sits on the server, so the contract limits it: it can only sweep to the treasury, its refunds and payouts share a daily cap per token, and pausing stops it. With no cap set, the operator can't refund or pay out at all. A stolen operator key can move at most the cap per token per UTC day (two caps if used just before and after midnight UTC) until the admin pauses the vault or replaces the operator. Admin outflows are not capped and do not use up the operator's allowance. A property test runs 20 random sequences of 120 operations each and checks that the operator never exceeds its cap.

The roles are written by hand because OpenZeppelin Stellar 0.8 still targets soroban-sdk 28.

### Backend

- **Indexer.** Calls `getEvents` for the configured SACs with the topic filter `["transfer", *, vault, *]`, pages with a cursor stored in SQLite, and survives restarts. It decodes both data shapes (a bare `i128` for the plain address, `{amount, to_muxed_id}` for `W…`).
- **Attribution.** Idempotent per event id. Invoice: credited, and the status moves to `partial`, `paid` or `overpaid`. Wrong asset: flagged but kept linked. Customer id: credited to the customer's running total. No id or unknown id: **Needs review**.
- **API.** REST under `/api/*`, plus a server-sent events stream (`/api/stream`) that the dashboard and checkout use for live updates.
- **Webhooks.** `invoice.created`, `invoice.paid`, `invoice.partial`, `invoice.overpaid`, `customer.credited`, `payment.unattributed`, `payment.wrong_asset`. Up to 5 attempts with backoff. Signed as `Waypoint-Signature: t=<unix>,v1=<hex>`, where `v1 = HMAC-SHA256(WEBHOOK_SECRET, "<t>.<raw body>")`. Verify it like this:

```js
import { createHmac, timingSafeEqual } from "node:crypto";
const { t, v1 } = Object.fromEntries(header.split(",").map((p) => p.split("=")));
const ok = Math.abs(Date.now() / 1000 - t) < 300 && v1?.length === 64 &&
  timingSafeEqual(Buffer.from(v1, "hex"), createHmac("sha256", secret).update(`${t}.${rawBody}`).digest());
```

Configuration: see [Environment variables](#environment-variables).

## Security notes

- **Not audited. Testnet only.** `deploy.sh` stores testnet secret keys in `backend/.env`.
- The server binds to `127.0.0.1` by default. Before exposing it, set `DASHBOARD_TOKEN`: refunds, sweeps and demo payments then require `Authorization: Bearer <token>`. The dashboard prompts for the token.
- The operator key can only do what the contract allows: sweep to the treasury, plus capped refunds and payouts. Keep the admin key off the server.
- Refunds go to the address that sent the payment. The API rejects a refund larger than what is left of the payment.
- Don't use a `W…` address as the recipient for Circle CCTP: its forwarder supports only `G`, `M` and `C` recipients.

## Limits and what's not done yet

- **Mocked for the demo.** `DUSD` is a test token that the deploy script issues itself, standing in for a real stablecoin such as USDC. *Pay with demo payer* signs on the server with a funded testnet key so the flow can be tried without a wallet. Everything else (the contract, transfers, events, refunds, sweeps) is real testnet activity.
- **Wallet support for `W…` is new.** *Pay with wallet* builds the SAC `transfer` call itself, so the wallet only has to sign. The wallet picker opens, but a full signed payment with a real browser wallet has not been tested yet. The demo payer and CLI paths are tested end to end.
- **One server, one SQLite file.** No horizontal scaling and no multi-merchant accounts. The dashboard token is a single shared secret.
- **Cap days are UTC days** (ledger timestamp / 86400), not a rolling 24 hours.
- **Not built yet:** cross-chain USDC (CCTP) into the vault, yield on idle balances (Blend), Merkle-proof reconciliation exports, and mainnet configuration.

## Timeline

Work started on **11 December 2026**, before the Stellar Hacks: Full Orbit submission window opened on 14 December. The rules score only work done during the window: everything up to the git tag `pre-window` was written before it, and the commits after that tag are the in-window work. The git history is unedited, so every commit keeps its real timestamp.


# Waypoint

**One Soroban contract gives every invoice and every customer its own Stellar deposit address. Nobody needs a memo.**

Waypoint uses the muxed contract addresses (`W…`) added in Protocol 30 (CAP-84). One vault contract can hand out up to 2^64 deposit addresses, one per invoice or customer. Paying one is an ordinary token transfer to that address. The funds land in the vault, the token's transfer event carries the deposit id, and Waypoint matches the payment to its invoice within a few seconds. Money only leaves the vault under contract rules: sweeps go to a fixed treasury, and the operator's refunds and payouts are capped per day.

**Platform mode.** A payment platform deploys a Waypoint *factory* once, and each merchant creates their own vault from it. Every vault runs the code the factory points to (Protocol 28, CAP-85), so one timelocked transaction upgrades all merchants at once, and any merchant who doesn't want an upgrade can pin their vault before it applies.

```
payer ──transfer(to = W[vault, 1042])──▶ vault contract (C…)          merchant
                                          │                              ▲
             token emits transfer event:  │                              │ signed webhook
             to = vault, to_muxed_id=1042 ▼                              │ invoice.paid
                                   Waypoint indexer ──▶ INV-1042 = paid ─┘
```

## Built during the submission window

Work on Waypoint started on 11 December, three days before the window opened (see [Timeline](#timeline)). This is the in-window work, the part that is up for judging. Each item has tests, and the on-chain parts have testnet transactions in [On-chain proof](#on-chain-proof-stellar-testnet).

| Built in the window (from 15 December) | Where |
|---|---|
| **Platform mode**: a factory contract creates one vault per merchant (Protocol 28, CAP-85) | `contracts/factory` |
| **Timelocked fleet upgrades**: one transaction upgrades every merchant's vault after a public delay, and a merchant can `pin` to opt out | `contracts/factory`, `scripts/fleet.sh` |
| **Vault v2**: `settle` keeps a float in the vault and moves the rest to the treasury; anyone can call it | `contracts/vault` |
| **Automatic refunds**: unmatched payments and overpaid excess go back to the sender after a grace period, within the vault's daily cap | `backend/src/resolver.ts`, `refunds.ts` |
| **Merchant SDK**: a dependency-free TypeScript client for merchant servers (invoices, refunds, webhook verification, offline `W…` addresses) | [`sdk/`](sdk) |
| **Example shop**: a coffee shop that sells through Waypoint with the SDK, in one file; `npm run shop` | [`examples/shop/`](examples/shop) |
| **Property tests** for both contracts: a reference model runs beside the real contract through random sequences of every operation, and `scripts/mutation-check.sh` plants 11 bugs to show the tests catch each one | `contracts/*/tests/properties.rs` |
| **Dashboard**: code version and fleet status, upgrade countdown, refund countdowns | `frontend/src/Dashboard.tsx` |
| **Fresh testnet deployment** through the factory, with the fleet upgrade, automatic refunds and shop orders run on it | [On-chain proof](#on-chain-proof-stellar-testnet) |

Built before the window (11 December, git tag `pre-window`): the first vault contract, the indexer and matching, the dashboard, the hosted checkout, and the one-command demo.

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
- **Fleet upgrades with an exit (CAP-85, Protocol 28).** Vaults created by the factory don't store their own code hash. Their executable is a reference to the factory's `vault` entry, so `apply_upgrade` changes the code of every merchant's vault in one transaction. The platform can only *propose*: the new hash is public on-chain for a fixed delay before anyone can apply it, and the factory itself can't be upgraded, so that delay can't be skipped. A merchant who disagrees calls `pin` and keeps their current code. We ran this on testnet with three merchant vaults (see [On-chain proof](#on-chain-proof-stellar-testnet)).
- **Outflows accept `MuxedAddress`.** The vault's `refund` and `payout` take a `MuxedAddress`, so a refund can go back to an exchange's `W…` deposit address and arrive with its id. The contract test `operator_refund_to_w_address_within_cap` and the testnet tx below show this.

## How to run

Requirements: Node.js 22.13+ (Waypoint uses `node:sqlite`), Rust with the `wasm32v1-none` target, and [Stellar CLI](https://developers.stellar.org/docs/tools/cli) 30.0.1+.

```bash
npm run demo
```

The first run takes a few minutes. It:

1. creates and funds testnet identities (`waypoint-platform`, `-admin`, `-operator`, `-treasury`, `-payer`, `-issuer`) with friendbot;
2. builds both contracts, uploads the vault code, deploys the platform factory (fleet timelock: 5 minutes, `UPGRADE_DELAY` to change it) and has the merchant create their vault through it; then issues a demo stablecoin `DUSD`, mints some to the payer and sets daily caps;
3. writes `backend/.env` (testnet keys only; git-ignored);
4. builds the dashboard and starts the server on <http://127.0.0.1:8787>;
5. creates three invoices and a customer, pays two invoices from the CLI to their `W…` addresses, and sends one payment to the bare vault address so you can see it land in **Needs review**.

Later runs reuse the deployment. Use `FRESH=1 npm run demo` to deploy a new vault, `PORT=…` to change the port, and `WAYPOINT_KEY_PREFIX=…` to use other key names.

Things to try in the dashboard:

- Open an invoice's checkout page (`/pay/INV-…`). It shows the `W…` address, a QR code and a CLI command. Click **Pay with demo payer**, or **Pay with wallet** to use a testnet wallet. The page switches to *Payment received* as soon as the event is indexed.
- **Needs review**: payments with no deposit id, an unknown id, or the wrong asset. Refund one: the contract checks the operator's daily cap. If you leave it, it goes back to the sender automatically after 15 minutes (`AUTO_REFUND_AFTER`).
- **Vault**: balances, cap usage, **Sweep** to the treasury, and the vault's code: its version, whether it follows the fleet, the timelock, and any proposed upgrade with the command to opt out.
- **Activity**: money out, plus every webhook with its signature check.

**Example merchant.** With a deployment in place, `npm run shop` starts Waypoint with its webhooks pointed at a small coffee shop ([`examples/shop`](examples/shop)) on <http://127.0.0.1:4000>. Buy something, pay the order's `W…` address (the hosted checkout's demo payer works), and the shop marks the order paid from the signed webhook. The shop is built on the [merchant SDK](sdk), which a real shop would use the same way.

Paying a deposit address from the CLI:

```bash
stellar contract invoke --id <DUSD SAC> --source waypoint-payer --network testnet \
  -- transfer --from waypoint-payer --to <W… address> --amount 250000000   # 25 DUSD
```

Platform tools (`scripts/fleet.sh`, uses `backend/.env`):

```bash
scripts/fleet.sh status                 # fleet code, pending upgrade, version of each vault
scripts/fleet.sh add-merchant cafe      # another merchant creates their own vault from the factory
scripts/fleet.sh propose                # upload this repo's vault code and propose it to the fleet
scripts/fleet.sh pin <VAULT> <ADMIN>    # a merchant opts out before the upgrade applies
scripts/fleet.sh apply                  # after the timelock: anyone applies it to every vault at once
```

A fresh `npm run demo` already deploys the latest vault code, so `propose` only has something to propose after you change the vault (bump `VERSION`) and rebuild. The contract tests show a full upgrade with a stand-in next version.

Tests:

```bash
npm test             # cargo test (31 contract tests, 4 of them property tests) + vitest (41 backend, 17 SDK tests)
scripts/mutation-check.sh   # plants 11 bugs in the contracts; the property tests must catch every one
npm run typecheck
cargo clippy --all-targets -- -D warnings
```

Step by step without the demo script: `npm install`, `npm run deploy`, then `npm start`.

### Environment variables

`scripts/deploy.sh` writes `backend/.env` for you (git-ignored). [`backend/.env.example`](backend/.env.example) shows the format; it contains no real keys.

| Variable | Meaning |
|---|---|
| `NETWORK`, `RPC_URL`, `NETWORK_PASSPHRASE` | Stellar network to use (testnet by default) |
| `VAULT_ID` | the merchant's vault contract |
| `FACTORY_ID` | the platform factory the vault was created from (optional; enables the fleet panel) |
| `PLATFORM` | the factory admin's public key (proposes fleet upgrades) |
| `ASSETS` | `CODE:SAC_CONTRACT:DECIMALS`, comma-separated, e.g. `XLM:C…:7,DUSD:C…:7` |
| `START_LEDGER` | ledger the indexer starts from (the deploy ledger) |
| `ADMIN`, `OPERATOR`, `TREASURY` | public keys of the vault's roles, shown in the dashboard |
| `OPERATOR_SECRET` | testnet operator key the server signs refunds and sweeps with |
| `DEMO_PAYER_SECRET` | testnet key behind *Pay with demo payer*; leave empty to turn it off |
| `WEBHOOK_SECRET` | HMAC key for webhook signatures |
| `WEBHOOK_URL` | optional; defaults to the built-in demo inbox |
| `AUTO_REFUND_AFTER` | seconds an unmatched payment or an overpaid excess waits before it goes back to the sender (default `900`); `off` for manual refunds only |
| `DASHBOARD_TOKEN` | optional; when set, refunds, sweeps and demo payments need `Authorization: Bearer <token>` |
| `HOST`, `PORT` | bind address and port (default `127.0.0.1:8787`) |

## On-chain proof (Stellar testnet)

### During the submission window (from 15 December)

| What | Id |
|---|---|
| Platform factory | [`CAGZY7WZMOONVMJVZRTEUAJRBCWVIGOIII6SBLXU4NWQ66EEKCMQYBS7`](https://stellar.expert/explorer/testnet/contract/CAGZY7WZMOONVMJVZRTEUAJRBCWVIGOIII6SBLXU4NWQ66EEKCMQYBS7) |
| Merchant vault, created through the factory (its executable is `external_ref { owner: factory, tag: "vault" }`) | [`CDSO4ZQJ6OM3W2HR7SPVHW5J6LICOC6UZZUNRZ3ZBHXWOAQS5KLM536L`](https://stellar.expert/explorer/testnet/contract/CDSO4ZQJ6OM3W2HR7SPVHW5J6LICOC6UZZUNRZ3ZBHXWOAQS5KLM536L) |
| Two more merchant vaults from the same factory | [`CDD2AKFONTXNXH7WCWD3HW6QDRGYINQXPIKWNUULOJZTQZXZ6ZZZKOZK`](https://stellar.expert/explorer/testnet/contract/CDD2AKFONTXNXH7WCWD3HW6QDRGYINQXPIKWNUULOJZTQZXZ6ZZZKOZK), [`CA52B6MF4AWTIMTJXTKNJNWZ664JSBU3RZP76BCTQRK5YFLX4SBN4C2P`](https://stellar.expert/explorer/testnet/contract/CA52B6MF4AWTIMTJXTKNJNWZ664JSBU3RZP76BCTQRK5YFLX4SBN4C2P) |
| Invoice INV-1000 paid: 42 DUSD to its `W…` address, matched in 2 s | [`d1eecbfe…e34c`](https://stellar.expert/explorer/testnet/tx/d1eecbfe7bbaf35caeff348598b3c2a83ef716376ba142f5fae382431fbee34c) |
| Payment with no deposit id, held for review | [`cad6b5f0…cbcd`](https://stellar.expert/explorer/testnet/tx/cad6b5f009d8dba1479fa803c657e317ccce5ed4ec3bc7e2a1d585f17b8ccbcd) |
| Operator refund of it through the fleet vault (counted against the daily cap) | [`47d25744…7641`](https://stellar.expert/explorer/testnet/tx/47d25744f65ef7320affa6236a312c0d873c2fa683ecb3ac15e57fcd9c4b7641) |
| Platform proposes vault v2 to the fleet (5-minute timelock) | [`7ebe7560…c641`](https://stellar.expert/explorer/testnet/tx/7ebe75602e8f5cb53ab178bda6e44bf12b114e059874b05a63faf055be75c641) |
| One merchant opts out: pins its vault to v1 | [`442257f0…eaeb`](https://stellar.expert/explorer/testnet/tx/442257f08b61f659c20386da3009c6ff4601900c4cfee097805a76b22889eaeb) |
| After the timelock, anyone applies it (here the demo payer did): two vaults move to v2 in one transaction, the pinned one stays on v1 | [`81d2e5bf…8aa0`](https://stellar.expert/explorer/testnet/tx/81d2e5bf6fd31cd120eaaf6ac5ab07d25ae9e3339fd482d833b7ed7b4f1e8aa0) |
| Automatic refund policy, on the upgraded v2 vault: a payment with no deposit id ([`6b713ed8…3ee3`](https://stellar.expert/explorer/testnet/tx/6b713ed8be4de46e8a1aa2459885598975b4b2e719641c8109717f0508e53ee3)) went back to the sender after the grace period with nobody acting | [`4c81d94b…dddb`](https://stellar.expert/explorer/testnet/tx/4c81d94b5a9b05a197f4b39b58f0c0edcfaa7759512ff593f335ad5c12bffddb) |
| Automatic refund of an overpayment: 15 DUSD paid for a 10 DUSD invoice ([`62f4af65…04e0`](https://stellar.expert/explorer/testnet/tx/62f4af65a5c7902627e8afe0533c7730f6a306e5fa6ab547cfac450c8f2804e0)), the 5 DUSD excess sent back | [`f698c44a…c09b`](https://stellar.expert/explorer/testnet/tx/f698c44a97c03a241e528f5df85236ee077ece77a937ee2cacf540372d43c09b) |
| Example shop order #1 (12.5 DUSD) paid to its invoice's `W…` address; the shop marked it paid from the signed webhook | [`bcef6962…699b`](https://stellar.expert/explorer/testnet/tx/bcef69620c02c044e59042bf64232fdd401ed133393e6a9c9616d1c068ae699b) |

### Before the window (11 December)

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

The first table's contracts are the current deployment. Each `npm run demo` deploys its own factory and vault, so your run prints its own ids and hashes.

## How it is built

```
contracts/vault/   Soroban contract (Rust, soroban-sdk 30): custody, roles, caps, pause, settle, events
contracts/factory/ Soroban contract: one vault per merchant, timelocked fleet upgrades (CAP-85)
backend/           Node + TypeScript: indexer, invoice/customer store (SQLite), REST + SSE API, webhooks
frontend/          React + Vite: merchant dashboard and hosted checkout page
sdk/               @waypoint/sdk: TypeScript client for merchant servers, no dependencies
examples/shop/     an example merchant built on the SDK
scripts/           deploy.sh (testnet), demo.sh (one-command demo), fleet.sh (platform tools), shop.sh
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
| `set_float(token, float)` / `clear_float(token)` | admin | turns `settle` on or off for a token (v2) |
| `settle(token)` | **anyone** | moves everything above the float to the treasury: a cron job can do it without any key (v2) |
| `pin(wasm_hash)` / `follow_fleet(owner, tag)` | admin | run a fixed Wasm (opt out of fleet upgrades) / follow a fleet's code again |
| `set_admin` (old and new admin both sign), `set_operator`, `set_treasury` | admin | |
| `balance(token)`, `cap_status(token)`, `float(token)`, `version()`, `admin()`, `operator()`, `treasury()`, `paused()` | anyone | views |

The operator key sits on the server, so the contract limits it: it can only sweep to the treasury, its refunds and payouts share a daily cap per token, and pausing stops it. With no cap set, the operator can't refund or pay out at all. A stolen operator key can move at most the cap per token per UTC day (two caps if used just before and after midnight UTC) until the admin pauses the vault or replaces the operator. Admin outflows are not capped and do not use up the operator's allowance. Two kinds of randomized test check this. A simple one (written before the window) runs 20 fixed random sequences of operator refunds and payouts against the cap. The property tests (written in the window, with `proptest`) go further: a reference model of the vault's rules runs beside the contract through random sequences of deposits, refunds, payouts, sweeps, settles, cap and float changes, pauses and day changes. Amounts are picked to land on the exact cap and balance boundaries. After every step, every balance and counter must match the model, no token may be created or lost, and the operator's outflow on each day must stay within the cap. `scripts/mutation-check.sh` plants bugs such as an off-by-one in the cap or an ignored pause, and confirms the tests catch each one.

The roles are written by hand because OpenZeppelin Stellar 0.8 still targets soroban-sdk 28.

### Factory contract (platform mode)

| Function | Who | What |
|---|---|---|
| `__constructor(admin, vault_wasm, upgrade_delay)` | platform | stores the vault code under the `vault` executable reference; the delay is fixed for life |
| `create_vault(admin, operator, treasury, salt)` | the merchant's admin signs | deploys a vault that follows the fleet code; the merchant's key is part of the address, so nobody can take it first |
| `vault_address(admin, salt)` | anyone | the address `create_vault` will use |
| `propose_upgrade(wasm_hash)` / `cancel_upgrade()` | platform admin | starts (or restarts) / cancels the timelock |
| `apply_upgrade()` | **anyone**, after the timelock | points the fleet at the new code: every following vault upgrades at once |
| `set_admin(new)` | old and new platform admin | |
| `vault_wasm()`, `pending_upgrade()`, `upgrade_delay()`, `vault_count()`, `admin()` | anyone | views |

The factory has no upgrade function of its own. If it did, the platform could replace it with code that skips the timelock.

### Backend

- **Indexer.** Calls `getEvents` for the configured SACs with the topic filter `["transfer", *, vault, *]`, pages with a cursor stored in SQLite, and survives restarts. It decodes both data shapes (a bare `i128` for the plain address, `{amount, to_muxed_id}` for `W…`).
- **Attribution.** Idempotent per event id. Invoice: credited, and the status moves to `partial`, `paid` or `overpaid`. Wrong asset: flagged but kept linked. Customer id: credited to the customer's running total. No id or unknown id: **Needs review**.
- **API.** REST under `/api/*`, plus a server-sent events stream (`/api/stream`) that the dashboard and checkout use for live updates.
- **Automatic refunds.** Nothing sent to the vault stays stuck. A payment with no usable deposit id, a payment in the wrong asset, and the excess of an overpaid invoice go back to the sender once they are `AUTO_REFUND_AFTER` seconds old (15 minutes by default). Until then the merchant can resolve them by hand, and the dashboard shows the countdown. The refunds use the operator key through the vault's `refund` function, so the on-chain daily cap still applies. If the cap is used up, the payment stays in review and is tried again on the next UTC day. Other failures are retried after 10 minutes, and the error is shown on the payment.
- **Webhooks.** `invoice.created`, `invoice.paid`, `invoice.partial`, `invoice.overpaid`, `customer.credited`, `payment.unattributed`, `payment.wrong_asset`, `payment.refunded`, `payment.auto_refunded` (with a `why`), `vault.swept`. Up to 5 attempts with backoff. Signed as `Waypoint-Signature: t=<unix>,v1=<hex>`, where `v1 = HMAC-SHA256(WEBHOOK_SECRET, "<t>.<raw body>")`. Verify it like this:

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
- **Fleet trust model.** A vault that follows the fleet runs whatever code the platform applies, which is why upgrades are timelocked and visible, and why `pin` exists. A merchant who doesn't want to trust the platform with code changes can pin from day one. Use a delay of days on mainnet; the demo's 5 minutes is only so it can be watched. A property test checks this across random sequences of proposals, cancellations, applies, time jumps, pins and rejoins: the fleet's code never changes before a proposal is a full timelock old, and a pinned vault's code never changes unless its own admin acts. A new vault release must also keep the vault's storage layout (the `DataKey` entries), or vaults upgraded to it lose their roles.
- Refunds go to the address that sent the payment, whether a person or the policy sends them. The API rejects a refund larger than what is left of the payment. Automatic refunds can never exceed the daily cap that the vault enforces on-chain.
- Don't use a `W…` address as the recipient for Circle CCTP: its forwarder supports only `G`, `M` and `C` recipients.

## Limits and what's not done yet

- **Mocked for the demo.** `DUSD` is a test token that the deploy script issues itself, standing in for a real stablecoin such as USDC. *Pay with demo payer* signs on the server with a funded testnet key so the flow can be tried without a wallet. Everything else (the contract, transfers, events, refunds, sweeps) is real testnet activity.
- **Wallet support for `W…` is new.** *Pay with wallet* builds the SAC `transfer` call itself, so the wallet only has to sign. The wallet picker opens, but a full signed payment with a real browser wallet has not been tested yet. The demo payer and CLI paths are tested end to end.
- **One server per merchant.** The factory supports any number of merchant vaults, but this backend and dashboard serve one vault; there is no multi-merchant platform dashboard yet. One SQLite file, no horizontal scaling: run one server per vault, since two would both send the same automatic refunds. Webhooks go to a single `WEBHOOK_URL`. The dashboard token is a single shared secret.
- **The SDK is not on npm yet.** It is an npm workspace in this repo (`sdk/`); publishing it is a packaging step.
- **Refunds go to the sending address.** If a customer pays from an exchange's shared hot wallet, a refund (manual or automatic) goes to that wallet with no memo, and the exchange may not credit it back to the customer. Set `AUTO_REFUND_AFTER=off` if many customers pay from exchanges.
- **Cap days are UTC days** (ledger timestamp / 86400), not a rolling 24 hours.
- **Not built yet:** cross-chain USDC (CCTP) into the vault, yield on idle balances (Blend), Merkle-proof reconciliation exports, and mainnet configuration.

## Timeline

Work started on **11 December 2026**, before the Stellar Hacks: Full Orbit submission window opened on 14 December. The rules score only work done during the window: everything up to the git tag `pre-window` was written before it, and the commits after that tag are the in-window work. Commit dates and contents are unedited, so every commit keeps its real timestamp.

The in-window work is listed in [Built during the submission window](#built-during-the-submission-window).


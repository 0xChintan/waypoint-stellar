# AGENTS.md

Notes for coding agents and reviewers working in this repo. The product overview is in [README.md](README.md).

## Commands

| Task | Command |
|---|---|
| Full demo (deploys to testnet on first run, then serves on :8787) | `npm run demo` |
| Deploy a fresh factory + merchant vault (writes `backend/.env`) | `npm run deploy` |
| Fleet tools: status, add a merchant vault, propose/apply an upgrade, pin | `scripts/fleet.sh status\|add-merchant NAME\|propose\|apply\|pin VAULT KEY` |
| Serve the existing deployment | `npm start` |
| Example shop + Waypoint together (webhooks go to the shop) | `npm run shop` |
| Backend with reload / frontend dev server (proxies `/api` to :8787) | `npm run dev -w backend` / `npm run dev -w frontend` |
| All tests | `npm test` (cargo test + backend and SDK vitest) |
| Types | `npm run typecheck` |
| Lint the contract | `cargo fmt --check && cargo clippy --all-targets -- -D warnings` |
| Longer property-test search | `PROPTEST_CASES=5000 cargo test --test properties` |
| Check the property tests still catch planted bugs | `scripts/mutation-check.sh` (needs clean contract sources) |
| Build the contract wasm | `stellar contract build` (output in `target/wasm32v1-none/release/`) |

Needs Node 22.13+ (`node:sqlite`), Rust with `wasm32v1-none`, and Stellar CLI 30.0.1+. If `cargo` is missing in a non-login shell, run `. ~/.cargo/env`.

## Layout

- `contracts/vault/src/lib.rs`: the vault (custody, caps, refunds, settle). `test.rs` holds its unit tests; `tests/properties.rs` runs random operation sequences against a reference model of the vault (proptest).
- `contracts/factory/src/lib.rs`: the platform factory. Vaults it creates run the Wasm stored under its `vault` executable reference (CAP-85), so `apply_upgrade` moves the whole fleet after a timelock. Its tests upload contracts natively with `env.upload(..)`, so they need no prebuilt Wasm. `tests/properties.rs` is the model-based test for fleet upgrades.
- `backend/src/`: `server.ts` wires `config`, `db` (SQLite schema), `store` (attribution rules), `chain` (RPC simulate/send), `indexer` (getEvents loop), `webhooks`, `refunds` (the one refund path, used by the API and the policy), `resolver` (the automatic refund loop) and `app` (Fastify routes plus the SSE hub). `decode.ts` and `addresses.ts` handle `W…` strkeys and transfer events.
- `backend/test/fixtures/transfer-events.json`: real testnet `getEvents` results (to `W…`, to a plain `C…`, and a non-native asset). Use them instead of hand-made XDR.
- `frontend/src/`: `Dashboard.tsx`, `Checkout.tsx` (`/pay/:id`), `wallet.ts` (Stellar Wallets Kit), `api.ts`.
- `sdk/src/`: the merchant SDK. `client.ts` (API), `webhooks.ts` (Web Crypto HMAC), `address.ts` (strkey for `W…` without the Stellar SDK), `types.ts`. Keep it dependency-free and runtime-agnostic (no `node:` imports).
- `examples/shop/src/server.ts`: an example merchant on the SDK (node:http, in-memory orders).

## Things that are easy to get wrong

- A contract can't see the mux id of an incoming payment. Attribution happens only off-chain, from the transfer event's `to_muxed_id`. Don't add on-chain per-invoice state that expects the id.
- `MuxedAddress` can't be a storage key. Functions that take a plain `Address` reject `W…`; outflow recipients use `MuxedAddress` on purpose.
- In the soroban tests, `env.auths()` and `env.events()` reflect only the **last** invocation. Assert right after the call under test.
- In JS SDK 17 the XDR union objects have no `.switch()`. Use `scValToNative`. `W…` helpers: `encodeMuxedContractAddress`, `StrKey.isValidMuxedContract`, `StrKey.decodeMuxedContract`.
- Mux ids are u64. Keep them as strings or `bigint` (ids above 2^53 go to the review queue rather than being rounded).
- Amounts are integer strings in base units end to end. Convert only at the UI edge (`toUnits` / `fromUnits`).
- Bump `VERSION` in `contracts/vault/src/lib.rs` for every vault release; the factory tests compare against it, and the dashboard shows it.
- When you change a contract rule, update the model in its `tests/properties.rs` too. If `scripts/mutation-check.sh` reports a planted bug that no longer applies, update its pattern rather than deleting the check.
- A new vault release must keep the vault's storage layout (`DataKey` variants and value types): a fleet upgrade switches code in place, so a renamed key leaves the roles unreadable. The factory property test's stand-in releases keep the layout for this reason.
- The factory is deliberately not upgradeable and its delay is fixed at deployment: adding either would let the platform bypass the timelock.
- JS SDK 17 XDR objects are plain tagged objects (`exe.type === "contractExecutableExternalRef"`); hashes are `BytesValue`, use `.toBytes()`.
- Every refund, manual or automatic, goes through `refundPayment` in `refunds.ts`, so the payment, invoice and outflow rows stay consistent. An invoice's status counts `received - refunded`.
- `dueRefunds` in `store.ts` decides what the policy sends back. Test any change to it in `test/resolver.test.ts` with a fake chain and clock; never against testnet.
- The API's response shapes are mirrored in `sdk/src/types.ts` and `frontend/src/api.ts`. Change all three together; `backend/test/sdk.test.ts` runs the SDK against the real app and catches drift in the fields it checks.
- Only one Waypoint server per vault: two servers on the same vault share a database and would both send the same automatic refund.
- Never use a `W…` address as a CCTP `mintRecipient`: the forwarder supports only `G`/`M`/`C` recipients, and funds sent to an unsupported recipient are lost.

## Rules

- Testnet only. `backend/.env`, `.stellar/`, `.demo/` and `backend/.data/` are git-ignored and contain secrets or local state. Never commit them.
- Operator-key endpoints (`/api/vault/sweep`, `/api/payments/:id/refund`, `/api/demo/pay`) must stay behind `guard()`.
- Keep the git history as it is: no rewriting or backdating (see the Timeline in the README).

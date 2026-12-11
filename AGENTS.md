# AGENTS.md

Notes for coding agents and reviewers working in this repo. The product overview is in [README.md](README.md).

## Commands

| Task | Command |
|---|---|
| Full demo (deploys to testnet on first run, then serves on :8787) | `npm run demo` |
| Deploy a fresh vault only (writes `backend/.env`) | `npm run deploy` |
| Serve the existing deployment | `npm start` |
| Backend with reload / frontend dev server (proxies `/api` to :8787) | `npm run dev -w backend` / `npm run dev -w frontend` |
| All tests | `npm test` (cargo test + vitest) |
| Types | `npm run typecheck` |
| Lint the contract | `cargo fmt --check && cargo clippy --all-targets -- -D warnings` |
| Build the contract wasm | `stellar contract build` (output in `target/wasm32v1-none/release/`) |

Needs Node 22.13+ (`node:sqlite`), Rust with `wasm32v1-none`, and Stellar CLI 30.0.1+. If `cargo` is missing in a non-login shell, run `. ~/.cargo/env`.

## Layout

- `contracts/vault/src/lib.rs`: the contract. `test.rs` holds its tests (soroban-sdk testutils).
- `backend/src/`: `server.ts` wires `config`, `db` (SQLite schema), `store` (attribution rules), `chain` (RPC simulate/send), `indexer` (getEvents loop), `webhooks` and `app` (Fastify routes plus the SSE hub). `decode.ts` and `addresses.ts` handle `W…` strkeys and transfer events.
- `backend/test/fixtures/transfer-events.json`: real testnet `getEvents` results (to `W…`, to a plain `C…`, and a non-native asset). Use them instead of hand-made XDR.
- `frontend/src/`: `Dashboard.tsx`, `Checkout.tsx` (`/pay/:id`), `wallet.ts` (Stellar Wallets Kit), `api.ts`.

## Things that are easy to get wrong

- A contract can't see the mux id of an incoming payment. Attribution happens only off-chain, from the transfer event's `to_muxed_id`. Don't add on-chain per-invoice state that expects the id.
- `MuxedAddress` can't be a storage key. Functions that take a plain `Address` reject `W…`; outflow recipients use `MuxedAddress` on purpose.
- In the soroban tests, `env.auths()` and `env.events()` reflect only the **last** invocation. Assert right after the call under test.
- In JS SDK 17 the XDR union objects have no `.switch()`. Use `scValToNative`. `W…` helpers: `encodeMuxedContractAddress`, `StrKey.isValidMuxedContract`, `StrKey.decodeMuxedContract`.
- Mux ids are u64. Keep them as strings or `bigint` (ids above 2^53 go to the review queue rather than being rounded).
- Amounts are integer strings in base units end to end. Convert only at the UI edge (`toUnits` / `fromUnits`).
- Never use a `W…` address as a CCTP `mintRecipient`: the forwarder supports only `G`/`M`/`C` recipients, and funds sent to an unsupported recipient are lost.

## Rules

- Testnet only. `backend/.env`, `.stellar/`, `.demo/` and `backend/.data/` are git-ignored and contain secrets or local state. Never commit them.
- Operator-key endpoints (`/api/vault/sweep`, `/api/payments/:id/refund`, `/api/demo/pay`) must stay behind `guard()`.
- Keep the git history as it is: no rewriting or backdating (see the Timeline in the README).

# spikes

Throwaway-quality scripts kept as evidence for `docs/genchi-2026-11-13-d001-d002.md`, `docs/genchi-2026-11-14-d005-d015-d016.md` and `docs/genchi-2026-11-17-d020-d022.md`. Spikes may import product code; product code never imports spikes. **Testnet only.**

| Script | What it does |
|---|---|
| `d001_probe.mjs <mainnet\|testnet> <address>` | Dumps an account's credentials and the network's identity providers (read-only). |
| `mk_account.mjs <name> [YYYY-MM]` | Creates a test identity + account at the testnet provider. Writes keys to `.secrets/` (gitignored). |
| `d002_exact.mjs` | Runs the upstream `@x402/concordium` exact flow end to end, plus four refusal cases. |
| `d005_d015_d016_trace.mjs [--dry]` | Traces one tab end to end with the product code in `../facilitator/src`: 300 real-key vouchers, fault cases, fee quote, offline-agent schedule, one sponsored settlement. Takes about 100 s. `--dry` skips the transfer. Uses placeholder ledger `0,0`. |
| `d020_ledger_testnet.mjs [--ledger i,s]` | Deploys `contracts/tab-ledger` (if the module is not on chain), inits a ledger, opens a tab, records two real-key vouchers, records one real settlement, runs a second tab past due + grace and records delinquency, and dry-runs 17 fault cases. Takes about 2 minutes. Build the module first (`../contracts/tab-ledger/ledger.sh build`). Needs a funded `deployer` account. |
| `sign_fixture_voucher.mjs` | Signs the long-lived fixture vouchers used by the facilitator live test and the contract test. Sends nothing. Rewrites `facilitator/test/fixtures.voucher.testnet.json`. |
| `fee_probe.mjs <txhash>` | Converts a transaction's energy cost to EUR on testnet and mainnet. |

Setup: `npm i`, then `node mk_account.mjs sponsor`, `seller`, `agent`, `deployer`; fund sponsor, agent and deployer with
`curl -X PUT https://wallet-proxy.testnet.concordium.com/v0/testnetGTUDrop/<address>`.

`ip0.json` is the public testnet identity-provider record from `wallet-proxy.testnet.concordium.com/v1/ip_info`.

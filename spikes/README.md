# spikes

Throwaway-quality scripts kept as evidence for `docs/genchi-2026-11-13-d001-d002.md`, `docs/genchi-2026-11-14-d005-d015-d016.md` and `docs/genchi-2026-11-17-d020-d022.md`. Spikes may import product code; product code never imports spikes. **Testnet only.**

| Script | What it does |
|---|---|
| `d001_probe.mjs <mainnet\|testnet> <address>` | Dumps an account's credentials and the network's identity providers (read-only). |
| `mk_account.mjs <name> [YYYY-MM]` | Creates a test identity + account at the testnet provider. Writes keys to `.secrets/` (gitignored). |
| `d002_exact.mjs` | Runs the upstream `@x402/concordium` exact flow end to end, plus four refusal cases. |
| `d005_d015_d016_trace.mjs [--dry]` | Traces one tab end to end with the product code in `../facilitator/src`: 300 real-key vouchers, fault cases, fee quote, offline-agent schedule, one sponsored settlement. Takes about 100 s. `--dry` skips the transfer. Uses placeholder ledger `0,0`. |
| `d020_ledger_testnet.mjs [--ledger i,s]` | Deploys `contracts/tab-ledger` (if the module is not on chain), inits a ledger, opens a tab, records two real-key vouchers, records one real settlement, runs a second tab past due + grace and records delinquency, and dry-runs 17 fault cases. Takes about 2 minutes. Build the module first (`../contracts/tab-ledger/ledger.sh build`). Needs a funded `deployer` account. |
| `d026_testnet.mjs --token <id> [--probe] [--ledger i,s]` | **Ledger 0.2.0. Run 7 Dec: 17/17 checks, twice; ledger `13275,0`.** `--probe` is read-only: reads the agent's CIS-8004 record straight from the registry contract and checks the agent account is bound to it. Without `--probe`: deploys `contracts/releases/tab-ledger-0.2.0` (verifiable build) if absent, inits a ledger for registry `12802,0`, runs the facilitator with a seller key, settles a 20-voucher tab, lets a second tab go delinquent (webhook, token-keyed record, `agent_delinquent` refusal), pays it late and checks the record clears. About 4 minutes. Needs the agent registered in the testnet registry. |
| `set_agent_wallet.mjs --token <id> [--owner owner] [--wallet agent] [--send]` | **D-017 (run 7 Dec).** Sets a token's `agentWallet` to a separate agent account: the wallet signs the registry's canonical message (checked byte by byte first), the owner sends `setAgentWallet`. |
| `d013_chain_scan.mjs [--pages 60] [--want 3]` | **D-013 (run 7 Dec), read-only.** Pages through recent transactions (CCDScan) and reads each sender's credentials at that block (gRPC, spaced). Prints finalized transactions from accounts whose credentials had all expired. |
| `d013_lapsed_probe.mjs [--send]` | **D-013 (run on or after 1 Dec 2026).** Prints the `lapsed` account's credentials; with `--send`, sends 1 µCCD and prints whether the chain accepted it. |
| `sign_fixture_voucher.mjs` | Signs the long-lived fixture vouchers used by the facilitator live test and the contract test. Sends nothing. Rewrites `facilitator/test/fixtures.voucher.testnet.json`. |
| `fee_probe.mjs <txhash>` | Converts a transaction's energy cost to EUR on testnet and mainnet. |

`d020_ledger_testnet.mjs` and `d024_service_testnet.mjs` are the evidence for ledger 0.1.0 (`13057,0`, 17 and 22 Nov). They match the code at commit `3fe68b3`: the facilitator now needs a ledger 0.2.0 instance and an agent token id, so repeat them from that commit (`git worktree add ../tab-0.1 3fe68b3`). `d024_service_testnet.mjs` is not in the table above; it traces the 0.1.0 service (`docs/genchi-2026-11-22-d024-skeleton.md`).

Setup: `npm i`, then `node mk_account.mjs sponsor`, `seller`, `agent`, `deployer`; fund sponsor, agent and deployer with
`curl -X PUT https://wallet-proxy.testnet.concordium.com/v0/testnetGTUDrop/<address>`.

`ip0.json` is the public testnet identity-provider record from `wallet-proxy.testnet.concordium.com/v1/ip_info`.

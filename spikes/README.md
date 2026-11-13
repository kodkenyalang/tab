# spikes

Throwaway-quality scripts kept as evidence for `docs/genchi-2026-11-13-d001-d002.md`. **Testnet only.**

| Script | What it does |
|---|---|
| `d001_probe.mjs <mainnet\|testnet> <address>` | Dumps an account's credentials and the network's identity providers (read-only). |
| `mk_account.mjs <name> [YYYY-MM]` | Creates a test identity + account at the testnet provider. Writes keys to `.secrets/` (gitignored). |
| `d002_exact.mjs` | Runs the upstream `@x402/concordium` exact flow end to end, plus four refusal cases. |
| `fee_probe.mjs <txhash>` | Converts a transaction's energy cost to EUR on testnet and mainnet. |

Setup: `npm i`, then `node mk_account.mjs sponsor`, `seller`, `agent`; fund sponsor and agent with
`curl -X PUT https://wallet-proxy.testnet.concordium.com/v0/testnetGTUDrop/<address>`.

`ip0.json` is the public testnet identity-provider record from `wallet-proxy.testnet.concordium.com/v1/ip_info`.

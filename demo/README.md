# Tab demo

A paid API (`seller/`) and an AI-agent stand-in (`agent/`). The agent makes many metered calls on one tab, then settles them with one sponsored transfer. An agent the registry does not vouch for gets no tab, only a normal 402.

| Part | What it is |
|---|---|
| `seller/src/tabSeller.ts` | The seller half of x402 `batch-settlement`: 402 offer, `/verify` before serving, `/settle` after, `cancel` when the handler fails, keeps the latest voucher per tab |
| `seller/src/main.ts` | `GET /quote?symbol=CCD`, priced per call (default 1 CCD) |
| `agent/src/main.ts` | `runAgent`: N calls through `tabFetch` (`packages/client`), then `TabClient.settle()` |
| `test/e2e.test.ts` | The whole flow offline: agent → seller → facilitator, over HTTP, with only the chain, registry, ledger and transfer rail faked |

## Run the offline end-to-end test
```bash
cd facilitator && npm install && cd ../packages/client && npm install && cd ../../demo && npm test
```
It checks 300 calls on one tab and one transfer for exactly their total; a failed call costs nothing and frees its voucher; 10 parallel calls are 10 prices; a revoked agent and an agent whose owner's identity lapses get no tab; a forged payment header never reaches the handler.

## Run it on testnet (needs gRPC to the testnet node and funded accounts, `spikes/README.md`)
1. Register the agent: `cd spikes && node register_agent.mjs --send` prints `--token <id>`.
2. Start a facilitator on a 0.2.0 ledger with a seller key (`docs/runbook.md`).
3. `SELLER_PAY_TO=<seller address> SELLER_KEY=<key> npm run seller`
4. `AGENT_TOKEN=<id> CALLS=300 npm run agent` prints the settlement transaction and its CCDScan link.

Not yet run on testnet (D-032).

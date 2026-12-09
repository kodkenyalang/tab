# Tab explorer

Explorer and live demo for Tab on Concordium testnet, deployed at **https://tab-explorer-iota.vercel.app**. The read functions hold no keys and send nothing; they run the facilitator's own chain-reading code (`facilitator/src/registry.ts`, `ledger.ts`, `chain.ts`), bundled by `build.mjs`. One function, `/api/demo`, signs: it runs a whole tab on testnet with accounts made for it (7 Dec), whose keys are sensitive environment variables on the Vercel project and hold only test CCD.

| Route | What it reads |
|---|---|
| `/` | the page: run a live tab, the 7 Dec testnet evidence, connection, tabs on a ledger, agent check |
| `POST /api/demo` | **signs on testnet.** Facilitator (TabService + HTTP server), demo seller and demo agent in one function: 402, open (registry and identity checks, `openTab`), 25 paid calls with vouchers, one sponsored settlement. About 20–30 s; one run a minute per instance; refuses when the agent is low on test CCD. `GET` describes it |
| `/api/status` | the node (gRPC) and CCDScan |
| `/api/ledger?ledger=13275,0` | every tab on a tab-ledger instance, rebuilt from its events (CCDScan), with explorer links |
| `/api/tab?ledger=&id=` | one tab as the contract holds it (`viewTab`) |
| `/api/agent?token=&account=&ledger=&raw=1` | the facilitator's registry check, live; `raw=1` adds the contract's return bytes; `ledger` adds a 0.2.0 ledger's record of the token |
| `/api/registry-schema` | the CIS-8004 module's embedded schema for `agentOf`, fields in byte order |

## Test, build, deploy
```bash
cd explorer && npm install && npm test        # builds, then runs the functions in-process (CCDScan live)
npx vercel build --prod && npx vercel deploy --prebuilt --prod
```
`vercel build` runs `node build.mjs` and traces only the files the functions use (about 10 MB each). The project is `tab-explorer` on the `kod-kenyalangs-projects` team; `.vercel/` and `api/` are build output and are not committed.

Environment variables (production): `TAB_LEDGER` (default ledger for reads, `13275,0`), and for the demo `TAB_DEMO_LEDGER`, `TAB_DEMO_TOKEN` (`1939`), `TAB_DEMO_SELLER`, and the sensitive `TAB_DEMO_OPERATOR`, `TAB_DEMO_SPONSOR`, `TAB_DEMO_AGENT` (JSON `{address, signKey}`, testnet only). Without them `/api/demo` refuses to run.

What is not on Vercel: the long-running facilitator. The demo runs one tab inside one request, settles it before answering, and keeps its SQLite file in `/tmp` for that request only. A facilitator that holds tabs open for days, runs the dunning scheduler and records defaults needs an always-on host (D-040).

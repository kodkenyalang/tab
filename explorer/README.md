# Tab explorer

Read-only explorer for Tab on Concordium testnet, deployed at **https://tab-explorer-iota.vercel.app**. It holds no keys and sends nothing. Its functions run the facilitator's own chain-reading code (`facilitator/src/registry.ts`, `ledger.ts`, `chain.ts`), bundled by `build.mjs`.

| Route | What it reads |
|---|---|
| `/` | the page: connection, tabs on a ledger, agent check |
| `/api/status` | the node (gRPC) and CCDScan |
| `/api/ledger?ledger=13057,0` | every tab on a tab-ledger instance, rebuilt from its events (CCDScan), with explorer links |
| `/api/tab?ledger=&id=` | one tab as the contract holds it (`viewTab`) |
| `/api/agent?token=&account=&ledger=&raw=1` | the facilitator's registry check, live; `raw=1` adds the contract's return bytes; `ledger` adds a 0.2.0 ledger's record of the token |
| `/api/registry-schema` | the CIS-8004 module's embedded schema for `agentOf`, fields in byte order |

## Test, build, deploy
```bash
cd explorer && npm install && npm test        # builds, then runs the functions in-process (CCDScan live)
npx vercel build --prod && npx vercel deploy --prebuilt --prod
```
`vercel build` runs `node build.mjs` and traces only the files the functions use (about 10 MB each). The project is `tab-explorer` on the `kod-kenyalangs-projects` team; `.vercel/` and `api/` are build output and are not committed.

Why the facilitator is not on Vercel: it keeps state in SQLite, runs a scheduler every few seconds and signs with the operator and sponsor keys. Serverless functions have none of those (D-040).

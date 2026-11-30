# Facilitator runbook

What an operator does when something is not on the happy path. Testnet only.

## Start
```bash
cd facilitator
TAB_LEDGER=<index>,<subindex> \
TAB_OPERATOR_KEY=../spikes/.secrets/deployer.account.json \
TAB_SPONSOR_KEY=../spikes/.secrets/sponsor.account.json \
TAB_SELLER_KEYS=./sellers.json \
npm start
```
At startup the facilitator reads `viewLedger` and stops unless the ledger is a tab-ledger 0.2.0 instance on testnet, owned by the operator key, for the configured registry (`TAB_REGISTRY`, default `12802,0`). Then it runs one scheduler pass before it serves requests, which resolves anything a previous run left in flight.

### Seller keys (D-029)
`sellers.json` is a list of `{ "name", "payTo", "keySha256" }`. The file holds only hashes. To add a seller:
```bash
node src/main.ts --hash-key "$(openssl rand -hex 24)"
```
Give the seller the key itself, and put the printed hash in the file. Without `TAB_SELLER_KEYS` the facilitator refuses to bind anything but 127.0.0.1. The file is re-read within 10 s of a change, so keys rotate without a restart; a malformed file is logged and the old keys stay (D-034). Rate limits are kept in the database and survive restarts.

### TLS
The facilitator speaks HTTP. In front of it, terminate TLS at a reverse proxy on the same host, for example Caddy: `tab.example.org { reverse_proxy 127.0.0.1:4020 }`, and keep `TAB_HOST=127.0.0.1`. A non-loopback `TAB_HOST` still needs `TAB_SELLER_KEYS`.
Set `TAB_TRUST_PROXY=1` behind such a proxy: every connection then comes from 127.0.0.1, and without it the per-client rate limit would be one limit for everybody. With it, a loopback connection's client is the first `X-Forwarded-For` address (never trusted from any other peer).

### Webhooks
Agents may give a `notifyUrl`. The facilitator calls only https URLs on public hosts, and checks every address the name resolves to at connect time, so a tab cannot make it call its own network (for example a proxy's admin API on 127.0.0.1). For a local demo with a webhook on this machine, set `TAB_ALLOW_LOOPBACK_WEBHOOKS=1`; never on a shared host.

### Assets
`TAB_ASSETS=CCD` by default. A euro-pegged token can be added as `TAB_ASSETS=CCD,EURQ:eur:6` (D-023); its minimum settlement is priced from the chain's euro rate and 800 energy.

## How a seller calls the facilitator (x402, 27 Nov)
Per paid request: `POST /verify` before serving (checks, reserves the voucher for 120 s), then `POST /settle` after serving (stores it; `transaction` is the commitment id), or `POST /settle` with `cancel: true` if the request failed. Redemption is `POST /tabs/:id/settle`. `demo/seller/src/tabSeller.ts` does all of this. Reservations are stored in the database and survive a restart (D-036).

## Tab states that need a person

### `held`: a settlement was not found by its hash, but the agent's nonce moved (D-030)
The facilitator wrote a transaction hash before sending the agent's transfer. After the transfer's expiry the node still did not know that hash, but the agent account's next nonce was past the transfer's nonce: some transaction with that nonce was finalized. Reopening the tab could ask the agent to pay twice, so it is held.

To resolve (D-033):
1. `GET /tabs/:id/events`: `settlement_submitting` has `txHash` and `txNonce`; `held_for_review` has the agent's next nonce.
2. On CCDScan, open the agent account and find its transaction with that nonce.
3. Tell the facilitator what you found. It checks it on chain before changing anything:
   ```bash
   curl -X POST http://127.0.0.1:4020/tabs/<id>/resolve -H "authorization: Bearer $TAB_ADMIN_KEY" -d '{"outcome":"paid","txHash":"<hash>"}'
   ```
   `paid` is accepted only if the hash is a finalized transfer from the agent to the tab's seller of exactly the settlement amount; the tab is settled with that hash. `not_sent` is accepted only if the hash is the agent's finalized transaction and is not such a transfer; the tab reopens. The route is off unless `TAB_ADMIN_KEY_SHA256` is set (`node src/main.ts --hash-key <key>`).
4. Write what happened in `docs/`.

### `recording`: a late payment is finalized, the ledger record is not yet written
The scheduler retries `recordSettlement` on every pass. The write is idempotent: it checks `viewTab` first and sends only the difference. If it keeps failing, look at the operator account's balance.

### `opening` for more than 10 minutes
The scheduler marks it `failed` after 10 minutes without the tab on the ledger. A rolled-over debt goes back to the old tab (`rollover_undone`).

## Lost or damaged database (D-008)
The store is a cache of facts that live elsewhere:

| Fact | Where it lives |
|---|---|
| Tab terms: agent, token, owner, seller, limit, due date, grace | the ledger: `viewTab(tabId)` and the `TabOpened` events of the ledger instance |
| The debt | the latest voucher the agent signed. Sellers keep the latest voucher they forwarded to `/verify`; the agent's client keeps its own (`TabClient.latest`) |
| Settlements | transfers from the agent to `payTo` on chain, and `recordSettlement` events for late ones |
| Delinquency | `viewTab(...).delinquent` and `viewAgent(token)` |

To rebuild one tab: read its terms with `viewTab`; take the highest-`seq` voucher from the seller or the agent and check it with `verifyVoucher` against the agent's keys on chain; look for an agent → `payTo` transfer of that total after the tab opened. If the tab is past due + grace and unpaid, record the voucher with `POST /tabs/:id/record` once the record is re-created, then let the scheduler mark delinquency.

There is no import tool yet; rebuilding is by hand. Keep the database on a disk that is backed up, and copy it with `sqlite3 tab.db ".backup tab-$(date +%F).db"` (WAL mode, safe while running).

## Deploying ledger 0.2.0
`contracts/releases/tab-ledger-0.2.0/tab-ledger.wasm.v1` is a verifiable build (D-027). Check it:
```bash
cd contracts/releases/tab-ledger-0.2.0 && sha256sum -c SHA256SUMS
cargo concordium verify-build --module tab-ledger.wasm.v1 --source tab-ledger.wasm.v1.tar
```
Then `cd spikes && node d026_testnet.mjs --token <agent token>` deploys it if it is not on chain, inits a ledger for the registry and traces it. Use the printed ledger address as `TAB_LEDGER`.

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
Give the seller the key itself, and put the printed hash in the file. Without `TAB_SELLER_KEYS` the facilitator refuses to bind anything but 127.0.0.1.

## How a seller calls the facilitator (x402, 27 Nov)
Per paid request: `POST /verify` before serving (checks, reserves the voucher for 120 s), then `POST /settle` after serving (stores it; `transaction` is the commitment id), or `POST /settle` with `cancel: true` if the request failed. Redemption is `POST /tabs/:id/settle`. `demo/seller/src/tabSeller.ts` does all of this. Reservations live in memory: after a restart, requests that were in flight are not protected against sharing a price (D-036).

## Tab states that need a person

### `held`: a settlement was not found by its hash, but the agent's nonce moved (D-030)
The facilitator wrote a transaction hash before sending the agent's transfer. After the transfer's expiry the node still did not know that hash, but the agent account's next nonce was past the transfer's nonce. So some transaction with that nonce was finalized, very likely ours under a hash we computed wrongly (as on 21 Nov). Reopening the tab could ask the agent to pay twice, so it is held.

To resolve:
1. `GET /tabs/:id/events`: the `settlement_submitting` event has `txHash` and `txNonce`; `held_for_review` has the agent's next nonce.
2. On CCDScan, open the agent account and find the transaction with that nonce.
3. If it is a transfer of the settlement amount to the tab's `payTo`, the tab is paid. Record it (a manual step for now: set the record's status to `settled` and `settled` to the amount in SQLite, and add a `settled` event with the real hash). If it is anything else, the transfer was never sent: set the status back to `open`.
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

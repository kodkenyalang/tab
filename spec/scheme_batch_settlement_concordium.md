# Scheme: `batch-settlement` on `Concordium` (draft)

Status: **draft, not submitted.** Written 27 Nov 2026 against `x402-foundation/x402` at `07c681b` (`specs/schemes/batch-settlement/scheme_batch_settlement.md`). Reference implementation: this repository (`facilitator/`, `contracts/tab-ledger`, `packages/client`, `demo/seller`). Submitting it upstream is an outward-facing step for the project owner (D-011).

## Summary

`batch-settlement` on Concordium is **credit-backed**: an agent pays each request with a signed voucher, not a transaction, and settles the running total later with one sponsored `exact` transfer. Credit goes only to an agent that is registered and Active in the Concordium Agent Registry (CIS-8004), whose registry owner holds a valid Concordium identity credential that outlives the tab. Every Concordium account is tied to an identity issued by a regulated identity provider, which is what backs the credit; no personal data is exchanged.

**Network identifiers:** CAIP-2 `ccd:<genesis hash prefix>`; testnet `ccd:4221332d34e1694168c2a0c0b3fd0f27`.
**Trust model:** credit-backed ([scheme_batch_settlement.md](../schemes/batch-settlement/scheme_batch_settlement.md#credit-backed)).
**Assets:** CCD (6 decimals). PLT (protocol-level tokens) is designed for but not measured (see Appendix).

Why it exists: one sponsored transfer costs 635 energy (about €0.0127 on 13 Nov 2026) whatever its size, so a €0.001 call paid alone carries a 1,270% fee. Three hundred such calls on one tab settle for one fee.

## Roles
| Role | Holds | Does |
|---|---|---|
| Client (agent) | its account's keys | signs vouchers; signs one transfer when the tab is due |
| Resource server (seller) | an API key at the facilitator | offers `batch-settlement`, forwards vouchers to `/verify` and `/settle` |
| Facilitator | an operator key (owns the ledger instance) and a sponsor key (pays fees) | checks eligibility, opens tabs, stores vouchers, sponsors the settlement, records defaults |
| Ledger contract (`tab-ledger`) | tab terms, the agent token, the latest recorded voucher | re-verifies vouchers on chain, decides delinquency by block time |

## Lifecycle
1. **Open.** The client asks the facilitator for a tab with one seller (`POST /tabs`): its account, its registry token (or badge), the seller's account, a limit and a period, signed with its account keys (Open authorization, below). The facilitator checks eligibility (Verification §1) and writes the terms to the ledger (`openTab`).
2. **Commit.** Each paid request carries a voucher with a higher `seq` and a running total raised by at least the price. The seller calls `/verify` before serving and `/settle` after; the voucher is stored at `/settle`.
3. **Accumulate.** The facilitator keeps the latest stored voucher per tab. Only the highest one matters: it proves the whole debt.
4. **Redeem.** From the due date no new credit is given. The client signs one sponsored `exact` transfer of the outstanding total to the seller; the facilitator adds the sponsor signature and submits it. Done at finality.
5. **Default.** If the grace period ends without settlement, the facilitator records the latest voucher on the ledger and marks the agent delinquent; the contract allows this only after due date + grace by block time, and keys it to the registry token.

## PaymentRequirements (402)
```jsonc
{
  "scheme": "batch-settlement",
  "network": "ccd:4221332d34e1694168c2a0c0b3fd0f27",
  "amount": "1000000",                 // price of this request, atomic units
  "asset": "CCD",
  "payTo": "<seller account, base58>",
  "maxTimeoutSeconds": 300,
  "extra": {
    "facilitator": "https://facilitator.example",   // where the client opens its tab
    "voucherFormat": "x402-tab-voucher/2",
    "tabId": "<32 hex>"                             // set by the seller on /verify and /settle; optional in the 402
  }
}
```
`GET /supported` on the facilitator lists `{ scheme: "batch-settlement", network, extra: { ledger, registry, voucherFormat, settlementScheme: "exact", feePayer, assets } }`.

## Payment payload
x402 v2 `PaymentPayload`; the scheme is in `accepted`.
```jsonc
{
  "x402Version": 2,
  "accepted": { /* the PaymentRequirements the client answers */ },
  "payload": {
    "voucher": {
      "network": "ccd:4221332d34e1694168c2a0c0b3fd0f27",
      "ledger": "13057,0",              // tab-ledger instance "<index>,<subindex>"
      "tabId": "<32 lowercase hex>",
      "agent": "<agent account>",
      "payTo": "<seller account>",
      "asset": "CCD",
      "seq": 42,                          // strictly increasing per tab, from 1
      "cumulativeAmount": "42000000",     // running total owed, atomic units, decimal string
      "expiry": 1800000000                // unix seconds
    },
    "signature": { "0": { "0": "<128 hex ed25519>" } }   // credential index -> key index -> signature
  }
}
```

### Commitment format (requirement 1)
The signed message is this UTF-8 text, one field per line, fixed order, no trailing newline:
```
x402-tab-voucher/2
network:<network>
ledger:<index>,<subindex>
tab:<tabId>
agent:<agent>
payTo:<payTo>
asset:<asset>
seq:<seq>
cumulativeAmount:<cumulativeAmount>
expiry:<expiry>
```
It is signed with the agent account's own keys using Concordium's message-signing framing: `sha256(agent address (32 bytes) ‖ 8 zero bytes ‖ text)`. That is the framing of `signMessage` in `@concordium/web-sdk` and the Concordium wallets. The 8 zero bytes sit where a transaction carries its nonce; account nonces start at 1, so a voucher can never be read as a transaction. The verifier rebuilds the text from its own state; it never trusts a text sent on the wire.

### Open authorization
`POST /tabs` carries `openKey` (8–64 of `A-Za-z0-9_-`) and `authorization: { expiry, signature }`. The agent signs this text with its account keys, using the same message framing as a voucher:
```
x402-tab-open/1
network:<network>
ledger:<index>,<subindex>
agent:<agent>
agentToken:<token id, decimal>
payTo:<payTo>
asset:<asset>
limit:<limit>
dueInSeconds:<n>
graceSeconds:<n>
notifyUrl:<normalised URL, or empty>
rolloverFrom:<old tab id, or empty>
openKey:<openKey>
expiry:<unix seconds>
```
The facilitator rebuilds the text from the request and its own network and ledger. `expiry` must be in the future and at most 600 s ahead; a replay with the same `openKey` returns the tab already opened. Refusals: `open_not_signed`, `open_authorization_expired`.

## Verification (requirement 2)

### 1. At tab open
In order; any read error refuses credit.
0. The request is signed by the agent (Open authorization): checked before any registry read or fee, so nobody can open a tab in another agent's name and use up its owner's credit or the facilitator's fees.
1. `agentOf(token)` on the CIS-8004 registry contract, decoded with the schema embedded in the registry module: the agent exists and is `Active`.
2. The signing account is the token's `agent_wallet` or its `owner_account`.
3. The identity checked is the registry owner's, never a value from the request.
4. The ledger's per-agent record (`viewAgent(token)`) shows no unpaid delinquent debt.
5. The owner's total credit at this facilitator stays within its cap.
6. The owner account's credentials: not expired (`validTo`, `YYYYMM`), valid past due date + grace, issued by a provider the facilitator accepts, and at least the account threshold of them valid.
7. The limit is at least the minimum settlement (fee ÷ 5%, from live chain parameters).

### 2. Per voucher (`/verify` and `/settle`)
Cheapest first, signature last:
1. The tab exists, is open, and is not due.
2. The registry still shows the agent Active and bound, with the same owner (cached at most 60 s).
3. `network`, `ledger`, `tabId`, `agent`, `payTo`, `asset` equal the tab's terms.
4. `expiry` is in the future and at least due date + grace + 1 h, so the voucher can still be recorded at default.
5. `seq` is above the latest stored voucher's; an identical repeat of the stored voucher is a duplicate; a different voucher with the same `seq` is refused.
6. `cumulativeAmount` rises by at least `amount` over the voucher below it, and does not exceed the limit.
7. The signature verifies against the agent account's keys read from chain.
8. `/verify` only: the voucher is not already stored or reserved, and it leaves a full price between it and any reserved voucher above it (Double-spend prevention).

## Settlement: storage behaviour (requirement 3)
- `POST /verify` stores nothing. It reserves the voucher for its request for 120 s.
- `POST /settle` stores the voucher: it becomes the tab's latest. The `SettlementResponse` is `{ success: true, transaction: "<ledger>/<tabId>/<seq>", network, payer }`; **`transaction` carries the commitment identifier**, as the batch-settlement scheme requires. A repeated `/settle` of the stored voucher returns the same identifier and changes nothing.
- `POST /settle` with `cancel: true`, sent when the request failed after `/verify`: releases the reservation, charges nothing.
- Nothing is written on chain per voucher. The ledger is written at open (`openTab`), at default (`recordVoucher` with the latest voucher, then `markDelinquent`), for a payment after default (`recordSettlement`), and when a seller asks for a record (`POST /tabs/:id/record`).

## Double-spend prevention (requirement 4)
- **Cumulative and monotonic.** A voucher states the running total; only the highest `seq` counts. Replays, duplicates and reordering cannot raise or lower what is owed.
- **One voucher, one request.** A voucher checked by `/verify` is reserved; checking it again, or checking a stored one, is refused (`voucher_pending`, `voucher_already_used`). Requests in flight may arrive in any order. A voucher may land between reserved ones only if a full price separates it from the voucher below and from the one above, so two requests never share one price. A lower reserved voucher settled after a higher one is reported as covered by it.
- **One ledger, one tab.** The text names the ledger instance and the tab id; the contract refuses a reused tab id, so a voucher verifies on exactly one ledger and one tab.
- **On chain.** `recordVoucher` re-checks the signature, `seq`, total and limit against the contract's own state; a facilitator bug cannot raise a limit or record a forged voucher.
- **Redemption.** One settlement per tab: the transfer's hash is stored before it is sent (write-ahead); after a crash the chain decides, and an unseen transaction whose nonce the agent has since used holds the tab for review instead of asking the agent to pay again.

## Commitment expiry (requirement 5)
- A voucher has an `expiry` (unix seconds). An expired voucher is refused by the facilitator and by the contract.
- Vouchers must expire no earlier than due date + grace period + 1 h, so the latest one can still be recorded at default.
- A reservation from `/verify` lapses after 120 s if the seller neither settles nor cancels.
- The tab has a due date; from then on no new voucher is accepted. A new voucher signed after the due date is still evidence that the agent is reachable.

## Redemption (requirement 6)
- **Trigger.** The due date, or the client at any time before it (`GET /tabs/:id/settlement`, then `POST /tabs/:id/settle`). The facilitator asks for settlement at the due date and on a schedule during the grace period (default 7 times over 72 h; a webhook if the client gave one).
- **Rail.** The `exact` scheme on Concordium (`@x402/concordium`): one sponsored V1 transfer of the outstanding total from the agent to `payTo`, signed by the agent, sponsored and submitted by the facilitator, done at finality.
- **Below the minimum.** A debt below fee ÷ 5% is settled anyway at the close if it is worth more than the fee, waived as dust otherwise, or carried into a new tab by an agent-signed voucher on that tab (rollover).
- **Default.** No settlement by due + grace: the latest voucher and `markDelinquent` go on chain. The agent gets no new credit on that ledger until it pays in full; a late payment is recorded with `recordSettlement` and clears the unpaid record; the delinquency stays.

## Trust model (requirement 7)
**Credit-backed.** The trust anchor is the registry owner's Concordium identity, not the agent's capital.

What the seller is guaranteed:
- every unit it is owed is an agent-signed voucher, verifiable by anyone against the agent account's keys, and the ledger contract re-verifies it;
- the agent is a registered, Active registry agent, and the owner behind it holds a currently valid identity credential from an accepted provider that outlives the tab;
- a default is recorded on chain by the contract's own clock, under the agent's registry token, and blocks that agent's credit on the ledger until paid;
- exposure is bounded by the tab limit, and per owner identity at the facilitator.

What the seller is **not** guaranteed:
- payment. This is credit, not escrow.
- identity disclosure. Concordium can reveal who owns an account only under a court order through an investigating Authority and 2 of 3 Privacy Guardians, and reserves this for "exceptional cases of malpractice". Whether an unpaid debt qualifies is a legal question this binding does not answer.

The facilitator is trusted to: report settlements honestly (`recordSettlement` is its statement plus a transfer hash, capped by the contract at what the agent signed), pay settlement fees from its sponsor account, and pay the open fee. The registry binding is not on trust: since ledger 0.2.0, `openTab` calls the registry's `agentOf` and refuses an unknown, revoked, re-owned or unbound agent.

## Facilitator interface
| Endpoint | Purpose |
|---|---|
| `GET /supported` | kinds, networks, ledger, registry, fee payer |
| `POST /tabs` | open a tab; idempotent with `openKey`; rollover with `rolloverFrom`, an agent-chosen `tabId` and a carry voucher |
| `GET /tabs/:id`, `/tabs/:id/events` | state and history |
| `POST /verify` | check one voucher (seller API key) |
| `POST /settle` | store one voucher, or `cancel` (seller API key) |
| `GET /tabs/:id/settlement` | the `exact` PaymentRequirements for the outstanding total |
| `POST /tabs/:id/settle` | redeem with the agent-signed transfer |
| `POST /tabs/:id/record` | put the latest voucher on chain now (seller API key) |

## Error codes
`invalidReason` / `errorReason` values:

| Group | Codes |
|---|---|
| Voucher | `wrong_network` `wrong_ledger` `wrong_tab` `wrong_agent` `wrong_pay_to` `wrong_asset` `voucher_expired` `voucher_expiry_too_soon` `voucher_stale` `seq_conflict` `amount_decreased` `amount_insufficient` `tab_exhausted` `wrong_signer` `invalid_signature` `voucher_pending` `voucher_already_used` |
| Tab | `unknown_tab` `tab_not_open` `tab_due` |
| Agent and owner (open) | `open_not_signed` `open_authorization_expired` `agent_not_registered` `agent_revoked` `agent_not_bound` `owner_mismatch` `agent_delinquent` `owner_exposure_exceeded` `owner_not_eligible` `limit_below_minimum` `limit_too_high` |
| Request | `dynamic_pricing_unsupported` `unsupported_scheme` `unsupported_asset` `unauthorized` `wrong_seller` `unknown_seller` `rate_limited` |
| Availability (retry) | `chain_unavailable` `registry_unavailable` `open_pending` |

## Security considerations
- The facilitator's sponsor key pays fees only and holds a small balance; it never holds user funds. Operator, sponsor, seller and agent keys are separate.
- `/verify`, `/settle` and `/tabs/:id/record` need the API key of the tab's own seller. Tab opens need the agent's signature, are rate-limited per agent and per client, and go only to configured sellers, since each `openTab` costs the operator a fee and uses the owner's credit.
- Webhook URLs come from whoever opens a tab, so the facilitator only calls https URLs whose host, and every address it resolves to, is public: never loopback, private, link-local or otherwise internal (no SSRF into the facilitator's own network).
- A compromised agent can lose at most its tab limit with one seller, and the owner's cap across the facilitator.
- The registry is read from the contract, not from an indexer or hosted service.

## Appendix

### Not supported in this version
- **Dynamic pricing.** The scheme lets a server charge less than `amount`. Here the ledger records the signed cumulative total at default, so a charge below the signed price would let the ledger record more than was charged. `/settle` refuses `paymentRequirements.amount` ≠ `accepted.amount` (`dynamic_pricing_unsupported`).
- **PLT settlement beyond euro pegs.** A sponsored PLT transfer costs 783–787 energy on testnet (quoted as 800); the fee is in CCD and the debt in the token, so the minimum needs the token's value, which the chain gives only for the euro. Token ids must be 1–16 letters or digits.

### Measured on testnet (13–22 Nov 2026)
Sponsored CCD transfer: 635 energy, about 6 s to finality. 300 vouchers settled by one transfer (tx `1d3b75ac…5ec10`, fee exactly as quoted). The facilitator survived `kill -9` mid-stream and right after submitting a settlement; startup recovery found the finalized transfer (tx `e8263863…6ea9`). A delinquency was recorded by the scheduler alone. Evidence: `docs/genchi-2026-11-14-d005-d015-d016.md`, `docs/genchi-2026-11-22-d024-skeleton.md`, `docs/genchi-2026-11-27.md`.

### Known upstream issues met while building this
- `Transaction.getAccountTransactionHash` in `@concordium/web-sdk` 12.0.2 to 12.1.0 returns a hash the chain never reports for V1 (sponsored) transactions; `sha256(serializeBlockItem(tx))` is the chain's hash.
- `scheme_exact_concordium.md` names `header.sponsor.address`; `@x402/concordium` 2.31.0 and 2.32.0 write `header.sponsor.account`.

### Version history
| Version | Date | Change |
|---|---|---|
| draft 1 | 2026-11-27 | First draft |
| draft 2 | 2026-11-29 | The ledger checks the registry binding on chain; PLT energy measured |
| draft 3 | 2026-11-30 | Open authorization signed by the agent; webhook targets restricted to public hosts |

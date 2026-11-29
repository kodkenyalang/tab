# Known limits (for the write-up)

Ready to paste into the submission write-up. Each item says what Tab does not do, why, and what would fix it. The debt register (`ENGINEERING_DEBT.md`) tracks the same items with dates.

## What the demo proves, and what it does not

### Recourse after default is explained, not shown (D-006)
The reason Tab only works on Concordium is what happens after a default. The demo shows the part that happens on chain: the tab is frozen, the latest voucher the agent signed is recorded, and `markDelinquent` records the default under the agent's registry token, by the contract's own clock. Any seller can then read the agent's record with `viewAgent(token)`, and the facilitator refuses that agent new credit until the debt is paid.

What follows off chain cannot be demoed, and we did not test it:

1. The seller holds a debt the agent signed (the vouchers, verifiable against the agent account's keys) and an on-chain delinquency record naming the owner account.
2. Every Concordium account was opened with an identity issued by a regulated identity provider. The account carries that identity in encrypted form, which no single party can read.
3. The seller cannot start disclosure itself. Concordium's process is run by **the Authority conducting an investigation**: it obtains a court order in each Privacy Guardian's jurisdiction, presents it with the encrypted identifier read from the chain, needs 2 of 3 Guardians to decrypt their shares, and then asks the identity provider, with a further court order if the provider is in another jurisdiction. Concordium describes this as *"reserved for exceptional cases of malpractice"*.
4. So the seller's path is an ordinary legal claim, with the signed vouchers and the on-chain record as evidence. Whether an unpaid tab is a case a court would order disclosure for is a legal question we have not answered and do not claim.

No personal data is collected when a tab opens, and identity is revealed only by a court-ordered process. What Tab adds is that the pseudonymous agent is not anonymous at the base layer: a verified person stands behind every account, and the default is public. Source: Concordium docs, "Identity disclosure processes" (read 27 Nov 2026, `docs/genchi-2026-11-27.md` §6). Tab does not touch that process.

### Testnet identity is not real KYC (D-014)
The testnet identity provider issues an identity for any typed-in data. The demo proves the mechanism: credentials are read from chain and checked for expiry, lifetime and provider. It does not prove that a real person was verified. Mainnet identity providers: 0 (Identity Provider 0), 1 Notabene, 2 Digital Trust Solutions, 3 Global FinReg.

### The credit limit is a number, not a risk model (D-007)
Each eligible agent gets the limit the seller asks for, up to a fixed cap per tab (1,000 CCD) and per owner identity at this facilitator (3,000 CCD). There is no scoring, history or interest. The on-chain delinquency record is the only history used: unpaid default anywhere on the ledger means no new credit.

## How settlement works, honestly

### A settlement record is the facilitator's statement (D-025)
A Concordium contract cannot see account transfers. `recordSettlement` is the facilitator's statement that a transfer paid the debt, with the transfer hash anyone can look up on CCDScan. The contract caps the statement at the total the agent signed for, so the facilitator cannot record more as paid than was owed. To make the contract prove the payment, the agent would pay the contract and the contract would pay the seller, which costs a second fee.

### The facilitator absorbs the settlement fee (D-021)
The sponsor account pays the fee for every settlement (about €0.0127) and records it as owed by the seller. Nothing collects it yet. The minimum settlement keeps the fee at or under 5% of what is settled. Billing sellers (netting from settlements, or a prepaid fee balance) is designed for after the hackathon.

### The agent binding is checked by the chain (D-031, since 29 Nov)
`openTab` calls the registry's `agentOf` itself and refuses an unknown, revoked, re-owned or unbound agent. What remains the facilitator's word is the settlement record (above).

### Stablecoins: euro-pegged only, and not yet settled through our code (D-023)
The minimum settlement is computed from live chain parameters and re-quoted when the agent submits. For a stablecoin (PLT), the energy is measured from other people's sponsored transfers on testnet (783–787; we quote 800), and the fee can be priced only for euro-pegged tokens, since the chain publishes only the euro rate. Token ids containing `-` do not fit the voucher format yet. No PLT tab has been settled through our code.

## Operations

### The facilitator is not publicly hosted (D-040)
The explorer is public and read-only. The facilitator needs an always-on host with a disk and its keys, so it is not on Vercel; for the demo it runs on the operator's machine.

### One database, no replica (D-008)
The facilitator keeps tab state in one SQLite file. Losing it loses convenience, not the debt: the tab terms are on the ledger, the debt is the latest voucher the agent signed, and settlements are transfer hashes on chain. Sellers keep the latest voucher they forwarded, and the agent's client keeps its own (`TabClient.latest`). Recovery steps are in `docs/runbook.md`.

### Exposure is tracked per facilitator (D-012)
One owner identity can borrow at most 3,000 CCD at this facilitator at a time. A second facilitator, or a second ledger, does not see those tabs. The ledger's per-agent record does carry defaults across every seller on that ledger.

### No audit (D-011)
The contract and the batch-settlement binding have not been audited or reviewed by the x402 Foundation. Nothing here should hold real funds.

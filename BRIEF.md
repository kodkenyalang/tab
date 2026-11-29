# Tab — BRIEF

**One line.** Pay-later credit for AI agents on Concordium: an agent with a verified human owner runs up a tab of tiny API calls and settles it in one transaction.

**Event.** Encode × Concordium Trusted Agents Hackathon.
Build window opens **Thu 19 Nov 2026** · Checkpoint 1 (project + team + idea) **Sun 22 Nov 23:59 UTC** · Submissions close **Wed 9 Dec 23:59 UTC**.

## Problem
- Per-call on-chain payment cannot work for micro-priced APIs. Measured on 13 Nov 2026: one sponsored transfer costs **€0.0127** in fees (same rate on mainnet) and takes ~6 s. A €0.001 call would carry a 1,270% fee.
- 300 such calls cost €3.81 in fees paid one by one, or €0.0127 on a single tab (4.2%).
- x402's `batch-settlement` scheme solves this, and its "credit-backed" trust model needs a *"verified identity associated with a billing account"* — which the spec never defines.
- Concordium has only an `exact` x402 binding. No batch settlement, no credit.

## Solution
A seller extends a credit line ("tab") to an agent **only if**:
1. the agent holds an Active badge in the Concordium Agent Registry (CIS-8004), and
2. the owner account's identity credential (a) has not expired, (b) stays valid past the tab's settle-by date, and (c) comes from an identity provider the seller accepts.

Every Concordium account has an identity credential, so presence alone proves nothing; these three properties are what can fail. Verified read-only from chain (`facilitator/src/eligibility.ts`).

The agent then pays per call with signed off-chain vouchers. The facilitator batches them and settles with **one sponsored transfer**. An agent without an identity-backed owner gets a normal 402 and must prepay.

## Why only Concordium
Every account's identity is held, encrypted, by a regulated identity provider, and Concordium can reveal who stands behind an account, but only under a court order: an investigating Authority obtains orders in the Privacy Guardians' (and possibly the identity provider's) jurisdictions, and 2 of 3 Guardians must decrypt. Concordium reserves this for "exceptional cases of malpractice" (docs: identity disclosure processes, checked 27 Nov). So the seller cannot unmask a defaulter itself. What it has is an agent-signed debt, a public on-chain default under the agent's registry token, and a real person behind the account that a court can reach if the claim warrants it. Whether an unpaid tab warrants it is a legal question we do not answer. No PII is collected when a tab opens. No other chain has identity at the account layer like this.

## How it works (v0 design)
| Step | What happens |
|---|---|
| Open | Agent requests a resource. Seller answers 402 with `scheme: "batch-settlement"`, network `ccd:4221332d34e1694168c2a0c0b3fd0f27` (testnet). Facilitator reads the agent's CIS-8004 record from the registry contract (Active, bound to the signing account; owner from the registry), checks the ledger shows no unpaid delinquency for the token and the owner's exposure, checks the registry owner's credential, and opens a tab with a limit, the token id and the owner in the `tab-ledger` contract (`docs/a3-eligibility.md`). |
| Spend | Each call carries a **cumulative voucher** binding network, ledger contract, tab, agent, seller, asset, `seq`, `cumulativeAmount` and `expiry`, signed with the agent's account keys and checked against the keys on chain (`docs/a3-voucher-format.md`). Only the highest `seq` matters, so replay and double-spend are harmless by construction. |
| Cap | `cumulativeAmount > limit` → 402 `tab_exhausted`. The `tab-ledger` contract refuses the same voucher on chain. |
| Settle | On period end or cap, the agent signs one sponsored transfer (CCD or PLT) for the outstanding total; facilitator sponsors the fee and records the settlement in `tab-ledger`. Minimum settle size = fee ÷ 5%, computed from chain parameters (€0.254 on 14 Nov); smaller debts carry forward. The sponsor pays the fee and records it as owed by the seller. |
| Default | From the due date the tab grants no new credit and the facilitator asks for settlement on a schedule (default: 7 requests over 72 h). No settlement within the grace period → tab frozen and a delinquency event recorded on-chain (`markDelinquent`, which the contract refuses before due + grace), keyed to the agent's registry token (ledger 0.2.0, `viewAgent`). Unpaid, it blocks new tabs for that agent; a late payment in full is recorded and clears it. Disclosure is explained, not demoed (`docs/limitations.md`). |

Settlement is signed when due, never in advance: a signed transfer is tied to the account nonce and expires within 600 s, so pre-signing is impossible on this rail (verified 13 Nov). An agent that does not sign within the grace period is in default.

## Deliverables
1. `contracts/tab-ledger` — Rust contract: open (with agent token id and owner), record voucher and settlement, freeze, per-agent record. Verifiable build in `contracts/releases/tab-ledger-0.2.0`.
2. `facilitator/` — TypeScript x402 facilitator: `/verify`, `/settle`, `/supported`, eligibility check, voucher store.
3. `packages/client` — agent-side voucher signer (fetch wrapper). Built 25 Nov.
4. `demo/` — a paid seller API and an agent making 300 metered calls → one settlement on testnet CCDScan; a second, ineligible agent is refused credit.
5. `spec/scheme_batch_settlement_concordium.md` — binding draft covering the 7 required items (commitment format, verification rules, storage behaviour, double-spend prevention, commitment expiry, redemption, trust model), ready as an upstream PR to `x402-foundation/x402`.

## Judging fit
- **Identity:** credit limit is gated on the owner's identity credential.
- **Agent Registry:** eligibility and delinquency are keyed to the CIS-8004 token id.
- **Payments:** x402 with sponsored settlement; agents hold no CCD.
- **Real usage:** the upstream spec PR and a public testnet facilitator.

## Out of scope
Credit scoring, interest, collections, mainnet funds, privacy-preserving amounts, the legal disclosure request itself.

## Schedule
| Dates | Goal |
|---|---|
| 13–18 Nov | ✅ D-001…D-004 and D-010 closed on 13 Nov. ✅ Voucher format (D-005), minimum settlement (D-015) and offline-agent rules (D-016) closed on 14 Nov. ✅ `tab-ledger` contract with on-chain voucher check, settlement record and delinquency, live on testnet as `13057,0` (D-020, 17 Nov). |
| 19–22 Nov | Decide when vouchers go on chain (D-024). Walking skeleton: one voucher verified and one tab settled through the running facilitator. Submit Checkpoint 1. |
| 23–29 Nov | ✅ 22 Nov: facilitator calls the contract, durable state (D-022, D-024). ✅ 25 Nov (offline, not yet on testnet): eligibility wired to the registry; agent token id on the ledger (D-026); ineligible-agent refusals; push channel (D-022); seller keys (D-029); nonce check (D-030); rollover; late payment; agent client; verifiable build. **Left: run it on testnet (D-032) before the 29 Nov kill check.** |
| 30 Nov–5 Dec | ✅ 27 Nov (offline): demo seller and agent with an end-to-end test, spec draft, failure tests; genchi over HTTPS (`docs/genchi-2026-11-27.md`). Left: testnet run (D-032), then the demo on testnet. |
| 29 Nov | ✅ Read-only explorer deployed (https://tab-explorer-iota.vercel.app); our registry read verified live through it; `openTab` checks the registry on chain (D-031); remaining P2 debt closed. Left: testnet run of the write path (D-032), D-013 on 1 Dec. |
| 6–9 Dec | Video, write-up, submission. Feature freeze 6 Dec. |

## Kill criteria
- If no working settlement by 29 Nov → fall back to **Lockbox** (escrow) or fold the work into **Veto**.

## References
- Evidence for the numbers above: `docs/genchi-2026-11-13-d001-d002.md`, `docs/genchi-2026-11-14-d005-d015-d016.md`
- Decisions: `docs/a3-voucher-format.md`, `docs/a3-settlement-policy.md`
- x402 batch-settlement: `specs/schemes/batch-settlement/scheme_batch_settlement.md` in `x402-foundation/x402`
- Concordium exact binding: `specs/schemes/exact/scheme_exact_concordium.md`, package `@x402/concordium`
- Registry: mainnet CIS-8004 `10082,0`, CIS-8 `10081,0`; MCP `https://agent-registry-mcp.concordium.com/mcp`
- Related prior art: x402 issue #4182 (Fizzl's identity extensions) — reuse, don't rebuild.

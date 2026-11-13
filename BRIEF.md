# Tab — BRIEF

**One line.** Pay-later credit for AI agents on Concordium: an agent with a verified human owner runs up a tab of tiny API calls and settles it in one transaction.

**Event.** Encode × Concordium Trusted Agents Hackathon.
Build window opens **Thu 19 Nov 2026** · Checkpoint 1 (project + team + idea) **Sun 22 Nov 23:59 UTC** · Submissions close **Wed 9 Dec 23:59 UTC**.

## Problem
- Per-call on-chain payment suits agents badly: hundreds of $0.001 calls each need a transaction and ~10 s finality.
- x402's `batch-settlement` scheme solves this, and its "credit-backed" trust model needs a *"verified identity associated with a billing account"* — which the spec never defines.
- Concordium has only an `exact` x402 binding. No batch settlement, no credit.

## Solution
A seller extends a credit line ("tab") to an agent **only if**:
1. the agent holds an Active badge in the Concordium Agent Registry (CIS-8004), and
2. the agent's owner account carries a valid identity credential from a Concordium identity provider.

The agent then pays per call with signed off-chain vouchers. The facilitator batches them and settles with **one sponsored transfer**. An agent without an identity-backed owner gets a normal 402 and must prepay.

## Why only Concordium
If an owner never pays, the seller's recourse is Concordium's court-order identity disclosure process (2-of-3 Privacy Guardians, account → identity). Credit can be given to a pseudonymous agent with no PII collected, because due process stands behind the account. No other chain has this.

## How it works (v0 design — assumptions marked ⚠)
| Step | What happens |
|---|---|
| Open | Agent requests a resource. Seller answers 402 with `scheme: "batch-settlement"`, network `ccd:4221332d34e1694168c2a0c0b3fd0f27` (testnet). Facilitator checks badge + owner credential and opens a tab with a limit in the `tab-ledger` contract. |
| Spend | Each call carries a **cumulative voucher**: `{tabId, seq, cumulativeAmount, expiry}` signed by the agent's account key. Only the highest `seq` matters, so replay and double-spend are harmless by construction. |
| Cap | `cumulativeAmount > limit` → 402 `tab_exhausted`. |
| Settle | On period end or cap, the agent signs one sponsored transfer (CCD or PLT) for the outstanding total; facilitator sponsors the fee and records the settlement in `tab-ledger`. ⚠ |
| Default | No settlement within the grace period → tab frozen and a delinquency event recorded on-chain against the agent token id. Disclosure is explained, not demoed. |

⚠ Settlement needs the agent online to sign. Alternative (pre-signed transfer at open) is tracked in ENGINEERING_DEBT.

## Deliverables
1. `contracts/tab-ledger` — Rust contract: open, record settlement, freeze, close.
2. `facilitator/` — TypeScript x402 facilitator: `/verify`, `/settle`, `/supported`, eligibility check, voucher store.
3. `packages/client` — agent-side voucher signer (fetch wrapper).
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
| 13–18 Nov | Verify toolchain and the unknowns in ENGINEERING_DEBT (D-001…D-004). No product code. |
| 19–22 Nov | Walking skeleton: one voucher verified, one settlement on testnet. Submit Checkpoint 1. |
| 23–29 Nov | Contract + eligibility check + cap + ineligible-agent path. |
| 30 Nov–5 Dec | Demo apps, spec draft, failure tests. |
| 6–9 Dec | Video, write-up, submission. Feature freeze 6 Dec. |

## Kill criteria
- If owner-credential checking can't be done read-only from chain by 22 Nov → gate on badge only and state it openly.
- If no working settlement by 29 Nov → fall back to **Lockbox** (escrow) or fold the work into **Veto**.

## References
- Research: `../reports/Genchi genbutsu - long-tail ideas 2026-11-13.md`
- x402 batch-settlement: `specs/schemes/batch-settlement/scheme_batch_settlement.md` in `x402-foundation/x402`
- Concordium exact binding: `specs/schemes/exact/scheme_exact_concordium.md`, package `@x402/concordium`
- Registry: mainnet CIS-8004 `10082,0`, CIS-8 `10081,0`; MCP `https://agent-registry-mcp.concordium.com/mcp`
- Related prior art: x402 issue #4182 (Fizzl's identity extensions) — reuse, don't rebuild.

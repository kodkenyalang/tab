# Engineering Debt

Shortcuts, unverified assumptions and known gaps. Add an item the moment you take a shortcut; close it with a date and a link to the fix.

**Severity:** P0 blocks the demo · P1 must fix before submission · P2 state openly in the write-up · P3 after the hackathon.

## Open

| ID | Sev | Item | Why it matters | Next step | Due |
|---|---|---|---|---|---|
| D-013 | P1 | **Unknown:** does the chain stop an account from transacting once its credential's `validTo` has passed? | If not, an expired owner can still pay, and our gate is stricter than the chain; if so, an owner can become unable to settle. Either way the write-up must say which. | On or after 1 Dec, send a transfer from test account `lapsed` (identity ended 2026-11). | 2 Dec |
| D-006 | P2 | Default → court-order disclosure cannot be demoed. | It is the core claim of "why Concordium". | Explain in the video with the docs flow; record delinquency on-chain as the demoable part. | 5 Dec |
| D-007 | P2 | Credit limit is a fixed number per eligible agent — no risk model. | Fine for a hackathon; not for real sellers. | State in write-up. | — |
| D-008 | P2 | Facilitator voucher store is a single local database; no redundancy. | Losing it loses unsettled revenue evidence. | Sellers also keep the latest voucher; document recovery. | 5 Dec |
| D-009 | P2 | Badge check relies on the hosted registry MCP/indexer. | If the hosted service is down, no new tabs. | Fail closed; add direct contract read as fallback if time allows. | 5 Dec |
| D-011 | P3 | No contract audit; no formal review of the batch-settlement binding by the x402 Foundation. | Required before any real funds. | Open upstream issue first, then spec PR. | post |
| D-012 | P3 | One identity can open tabs with many sellers; total exposure across sellers is not tracked. | Sybil-style over-borrowing. | Consider a per-owner global ledger. | post |
| D-014 | P2 | The testnet identity provider issues an identity for any typed-in data. | The demo proves the mechanism, not real KYC. | Say so in the write-up; show the mainnet provider list. | 5 Dec |
| D-017 | P2 | Demo agent signs with its owner's account key. | Same weakness seen across the live registry (499 of 500 agents). | Give the agent its own account under the owner's identity (credential 1) if time allows. | 5 Dec |
| D-018 | P3 | Upstream drift between `scheme_exact_concordium.md` and `@x402/concordium` 2.31.0 not reported. | Others will trip on it. | Open an issue on `x402-foundation/x402` (ask the user first). | post |
| D-019 | P2 | `spikes/` scripts have no tests and duplicate some facilitator logic. | Evidence only; must not grow into product code. | Port account setup into a tested `scripts/` tool when the demo needs it. | 5 Dec |
| D-020 | P1 | Voucher signature is verified off-chain only. Not shown that the `tab-ledger` contract can verify the same digest (`sha256(address ‖ 8 zero bytes ‖ text)`), and the tab id is not bound to a ledger contract address. | Without it the contract cannot enforce the limit on its own, and tab ids are unique only because the facilitator says so. | When the contract toolchain is installed: verify one real voucher inside a contract test; add the ledger address to the signed text as voucher `/2` if needed. | 29 Nov |
| D-022 | P1 | Offline-agent handling is decision logic only (`dunning.ts`). No channel carries a settlement request to the agent, the state is not stored durably, and delinquency is not written on-chain. | The trace on 14 Nov simulated "request sent" and "agent offline" inside one process. | Facilitator endpoint that answers `settlement_required` with the amount due; persist dunning state; contract entrypoint for delinquency. | 29 Nov |
| D-021 | P2 | The settlement fee is recorded as owed by the seller but never collected; the facilitator's sponsor absorbs it. | At a 5% cap the facilitator loses up to 5% of everything it settles. | State in write-up; design seller billing (netting or prepaid fee balance) after the hackathon. | 5 Dec |
| D-023 | P2 | Minimum settlement covers CCD only, and the rate can move between quote and settlement. | A stablecoin (PLT) transfer has a different energy cost; the realised fee share can drift from the quote. | Measure one PLT transfer on testnet and add its energy constant; re-quote immediately before submitting. | 5 Dec |

## Closed

| ID | Closed | Resolution |
|---|---|---|
| D-001 | 2026-11-13 | **Verified.** Owner credentials are readable from chain with `getAccountInfo`. Root cause found: every account has a credential, so the gate now checks expiry, lifetime vs settle-by date, and provider allowlist. Code: `facilitator/src/eligibility.ts`, 13 tests. Evidence: `docs/genchi-2026-11-13-d001-d002.md`. |
| D-002 | 2026-11-13 | **Verified.** `@concordium/web-sdk` 12.0.2 + `@x402/concordium` 2.31.0; sponsored payment finalized on testnet in 6.1 s, tx `2177d3d9…9a0bb9`. Four refusal cases behave correctly. |
| D-003 | 2026-11-13 | **Resolved: follow the package.** `sponsor.account`, `extra.feePayer` must be a facilitator signer, expiry cap 600 s. Table in the evidence doc. Reporting upstream moved to D-018. |
| D-004 | 2026-11-13 | **Decided by the chain.** A signed transfer is tied to the account nonce and a ≤ 600 s expiry, so pre-signing at tab open is impossible. The agent signs when settlement is due. Follow-up in D-016. |
| D-010 | 2026-11-13 | **Verified** with `contract_info`: testnet CIS-8004 `12802,0`, CIS-8 `12801,0`. Pinned in `facilitator/src/networks.ts`. |
| D-005 | 2026-11-14 | **Decided and built.** Voucher text `x402-tab-voucher/1` binds network, tab, agent, seller, asset, `seq`, running total and expiry; signed with the agent's account keys using the SDK/wallet message framing; verified against keys read from chain. 300 real-key vouchers verified on testnet, 9 faults refused or absorbed. Code: `facilitator/src/voucher.ts`, 24 tests. A3: `docs/a3-voucher-format.md`. Contract-side check moved to D-020. |
| D-015 | 2026-11-14 | **Built and verified.** Minimum = fee ÷ 5%, computed from live chain parameters (84.79 CCD = €0.254 on 14 Nov); below it the debt carries forward, a closing tab settles if worth more than its fee, dust is waived, and a limit below the minimum is refused at open. Quoted fee equalled the charged fee (4,239,269 µCCD) on tx `1d3b75ac…d5ec10`. Fee bearer: sponsor pays, recorded as owed by the seller (collection is D-021). Code: `facilitator/src/settlement.ts`, 12 tests. A3: `docs/a3-settlement-policy.md`. |
| D-016 | 2026-11-14 | **Decision logic built and traced.** At the due date new credit stops and settlement requests repeat on a schedule (default 7 requests over a 72 h grace period); finality, not the clock, decides; delinquency is recorded as `unreachable` or `unresponsive`. On testnet a late agent settled 48.8 s after due without delinquency, and an absent one became delinquent at the end of the grace period. Code: `facilitator/src/dunning.ts`, 16 tests. Transport, storage and the on-chain record are D-022. |

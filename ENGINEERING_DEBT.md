# Engineering Debt

Shortcuts, unverified assumptions and known gaps. Add an item the moment you take a shortcut; close it with a date and a link to the fix.

**Severity:** P0 blocks the demo · P1 must fix before submission · P2 state openly in the write-up · P3 after the hackathon.

## Open

| ID | Sev | Item | Why it matters | Next step | Due |
|---|---|---|---|---|---|
| D-001 | P0 | **Unverified:** how to confirm, read-only from chain, that an agent owner's account holds a valid identity credential (provider, expiry). | The whole credit gate depends on it. | Read `@concordium/web-sdk` account-info API; check how Fizzl's facilitator does it (x402 issue #4182). | 18 Nov |
| D-002 | P0 | **Unverified:** current `@concordium/web-sdk` and `@x402/concordium` versions, and that V1 sponsored transactions work on testnet today. | The SDK article we read dates from May 2024. | Install, run the upstream `exact` example end to end on testnet, record the tx hash. | 18 Nov |
| D-003 | P1 | Spec vs package drift in the Concordium `exact` binding: `sponsor.address` vs `sponsor.account`; sponsor must match `extra.feePayer` (spec) vs facilitator's own address (package); expiry cap `maxTimeoutSeconds` vs 600 s default. | Our binding must match what actually runs. | Read package source; follow the code; note the diff in `spec/`. | 22 Nov |
| D-004 | P1 | Settlement model undecided: agent signs at settle time (must be online) vs pre-signed transfer at tab open. | Decides whether a seller can collect from an offline agent. | Write `docs/a3-settlement-model.md`; pick one. | 22 Nov |
| D-005 | P1 | Voucher signature scheme not fixed (which account key, message framing, domain separation). | Signature must be verifiable against on-chain account credentials and not reusable elsewhere. | Write `docs/a3-voucher-format.md`. | 22 Nov |
| D-006 | P2 | Default → court-order disclosure cannot be demoed. | It is the core claim of "why Concordium". | Explain in the video with the docs flow; record delinquency on-chain as the demoable part. | 5 Dec |
| D-007 | P2 | Credit limit is a fixed number per eligible agent — no risk model. | Fine for a hackathon; not for real sellers. | State in write-up. | — |
| D-008 | P2 | Facilitator voucher store is a single local database; no redundancy. | Losing it loses unsettled revenue evidence. | Sellers also keep the latest voucher; document recovery. | 5 Dec |
| D-009 | P2 | Badge check relies on the hosted registry MCP/indexer. | If the hosted service is down, no new tabs. | Fail closed; add direct contract read as fallback if time allows. | 5 Dec |
| D-010 | P2 | Testnet registry address `12802,0` taken from one third-party agent card, not from Concordium docs. | Wrong address = wrong badge checks. | Confirm with `contract_info` on testnet. | 18 Nov |
| D-011 | P3 | No contract audit; no formal review of the batch-settlement binding by the x402 Foundation. | Required before any real funds. | Open upstream issue first, then spec PR. | post |
| D-012 | P3 | One identity can open tabs with many sellers; total exposure across sellers is not tracked. | Sybil-style over-borrowing. | Consider a per-owner global ledger. | post |

## Closed

| ID | Closed | Resolution |
|---|---|---|
| — | — | — |

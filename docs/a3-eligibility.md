# A3: Eligibility — who gets a tab (D-001, D-009, D-012, D-026)

Owner: facilitator. Decided 13 Nov (owner identity), 25 Nov (registry, ledger record, exposure). Required by AGENT.md §5.

## Background
A tab is credit without collateral. The seller's protection is that a real, identified person or company stands behind the agent, and that a default is public and costs that owner future credit. The checks below decide who that owner is and whether to lend to them now.

## Current condition (before 25 Nov)
- The owner-identity gate existed (`eligibility.ts`, 13 Nov), but the owner was simply the agent account. A tab request could name no other owner (`owner_unverified`), because without the registry there was no way to check the claim.
- Delinquency was recorded against the agent's account. Another seller could not look an agent up by its registry token.
- Nothing limited how much one owner could borrow across tabs.

## Goal
1. The owner is read from the Agent Registry, never taken from the caller.
2. The agent that signs is provably the registered agent.
3. A default anywhere on the ledger stops new credit for that agent until it is paid.
4. One owner's total credit at this facilitator is capped.
5. Any read error refuses credit.

## Root cause of the old gap
The registry was planned as an MCP lookup (`SKILLS.md`), which adds a hosted service to the trust path (D-009). The registry contract can be read directly, so that service is not needed.

## Decision: the checks at `POST /tabs`, in order
| # | Check | Source | Refusal |
|---|---|---|---|
| 0 | The request is signed by the agent over the open terms (x402-tab-open/1), unexpired (≤ 600 s), with an `openKey` so a replay returns the same tab. Without it anyone could open tabs in an agent's name and use up its owner's credit (30 Nov) | agent's keys on chain | 401 `open_not_signed`, `open_authorization_expired` |
| 1 | The request names a token (`agentTokenId`) or a badge (`agentBadge`, the Base58Check CIS-2 token address) on the configured registry | request | 400 `bad_request` |
| 2 | `agentOf(token)` on the CIS-8004 contract, decoded with the schema embedded in the registry's own module. Not found → refuse. Status must be `Active` | chain (registry `12802,0`) | 403 `agent_not_registered`, `agent_revoked`; 503 `registry_unavailable` |
| 3 | The signing account is the token's `agentWallet` (the agent has its own account) or its owner (the agent signs with the owner's key, D-017) | registry record | 403 `agent_not_bound` |
| 4 | If the request names an owner, it must be the registry owner | registry record | 400 `owner_mismatch` |
| 5 | The ledger's record for this token shows no unpaid delinquent debt (`viewAgent`) | chain (tab-ledger) | 403 `agent_delinquent`; 503 `chain_unavailable` |
| 6 | The owner's exposure here, plus this limit, is at most `maxOwnerExposure` (default 3,000 CCD). Exposure = limits of the owner's live tabs, less what they settled, plus unpaid debt on its delinquent tabs | facilitator store | 403 `owner_exposure_exceeded` |
| 7 | The **registry owner's** identity credential: not expired, outlives due date + grace, provider on the allowlist, enough valid credentials for the account threshold | chain (`getAccountInfo`) | 403 `owner_not_eligible` with reasons |
| 8 | The limit covers the minimum settlement | chain parameters | 400 `limit_below_minimum` |

The token id and the owner go into `openTab`, so the ledger's tab and its `TabOpened` and `AgentDelinquent` events name them. `viewAgent(token)` gives any seller the agent's record on that ledger: tabs opened, delinquencies, debt still unpaid on them.

### While the tab is open
Each voucher re-reads the registry, through a 60-second cache. A revoked agent, or a token that now names another owner or wallet, gets no more credit (`agent_revoked`, `agent_not_bound`). A registry read error refuses the voucher (`registry_unavailable`). The debt already signed stays owed.

## Why the agent account is not the owner by default
On the live registry, 499 of 500 agents sign with their owner's key (D-017). Check 3 accepts that, and also accepts the better arrangement: a separate agent account set as `agentWallet`, which the registry only allows with proof of control. In both cases the identity checked in step 7 is the registry owner's.

## What is not proven
- **The binding is enforced by the contract (D-031, 29 Nov).** `openTab` calls `agentOf` on the registry named at init and refuses `AgentNotRegistered`, `AgentRevoked`, `OwnerMismatch`, `AgentNotBound`, `RegistryUnreadable`. The facilitator's check (steps 1–4) runs first, so a refusal on chain means the registry changed in between.
- **The decoder has met the live registry's schema, not a live invoke.** 27 Nov: the return type of `agentOf` was read from the schema embedded in the testnet CIS-8004 module (through CCDScan) and our decoder is pinned to it and to live records (`docs/genchi-2026-11-27.md` §1). A raw `agentOf` call over gRPC is still to run: `spikes/d026_testnet.mjs --probe` (D-032).
- **Exposure is per facilitator.** Another facilitator, or another ledger, does not see these tabs (D-012). The on-chain agent record covers delinquency across sellers on one ledger, not live exposure.

## Countermeasures built (25 Nov)
`facilitator/src/registry.ts` (`GrpcRegistry`, `CachedRegistry`, `checkAgent`, `parseAgentRef`), `service.ts` (checks 1–8, voucher-time re-check), `contracts/tab-ledger` 0.2.0 (`agent_token`, `owner`, `AgentRecord`, `viewAgent`, `viewLedger`). Tests: `facilitator/test/registry.unit.test.ts`, the registry, ledger-record and exposure cases in `service.unit.test.ts`, and four new contract tests.

## Follow-up
- Run `spikes/d026_testnet.mjs --token <id> --probe`, then the full trace (D-032).
- Done 29 Nov: the cross-contract `agentOf` call in `openTab` (D-031); layout from the registry module's embedded schema, read live (`docs/genchi-2026-11-29.md`).

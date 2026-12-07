# Tab

**Pay-later credit for AI agents on Concordium.** An agent whose owner has a valid, verified identity runs up a tab of tiny API calls and settles it in one transaction.

Built for the [Encode × Concordium Trusted Agents Hackathon](https://www.encodeclub.com/programmes/concordium-trusted-agents-hackathon) (build window opens 19 Nov 2026, submissions close 9 Dec 2026).

> **Status (7 Dec 2026): built end to end and verified on Concordium testnet.**
> - **Try it:** a live tab, end to end on testnet, is one click at **https://tab-explorer-iota.vercel.app** ("Run a tab on testnet", about 20 s). It makes 25 paid API calls with signed vouchers and settles them with one sponsored transfer.
> - **Ledger 0.2.0** (`13275,0`, verifiable build) checks the Agent Registry itself in `openTab`. The facilitator service passed 17 of 17 testnet checks twice: registry and identity gates, refusals, one-transfer settlement, a default recorded under the agent's registry token by block time, late payment, and the record cleared.
> - **Separate agent account:** the agent signs with its own account, bound to its owner's identity as the registry `agentWallet` (token 1939).
> - **D-013:** the chain lets accounts with expired credentials transact, so Tab's settle-by gate is the stricter rule.
> - **Earlier evidence:** 300 vouchers and two crashes survived (22 Nov), and registry decoding on live bytes (29 Nov).
> - **Evidence:** [`docs/genchi-2026-12-07.md`](docs/genchi-2026-12-07.md), and the earlier `docs/genchi-*.md`.
> - **Left:** a public always-on facilitator for multi-day tabs (D-040), a EURQ settlement (D-023), and an audit (D-011).

---

## Contents
1. [The problem](#the-problem)
2. [The idea](#the-idea)
3. [Architecture](#architecture)
4. [How a tab works](#how-a-tab-works)
5. [Eligibility: who gets credit](#eligibility-who-gets-credit)
6. [Design decisions and why](#design-decisions-and-why)
7. [What works today](#what-works-today)
8. [Repository layout](#repository-layout)
9. [Run it](#run-it)
10. [Roadmap](#roadmap)
11. [Risks and limits](#risks-and-limits)
12. [Documents](#documents)

---

## The problem

AI agents buy things in tiny amounts: a search here, a data lookup there, hundreds of calls a day, each worth a fraction of a cent. Paying for each call on-chain does not work on Concordium, and the cause is the fee, not the speed.

| Measured on Concordium | Value |
|---|---|
| Cost of one sponsored transfer | 635 energy = **€0.0127** (same rate on mainnet) |
| Time to finality | ~6 s |
| Fee on a €0.001 API call, paid one by one | **1,270%** of the call's price |
| 300 calls of €0.001, paid one by one | €0.30 of value, €3.81 of fees |
| The same 300 calls on one tab | €0.30 of value, €0.0127 of fees (**4.2%**) |

The x402 payment protocol already has a batch mode (`batch-settlement`) for this. Its "credit-backed" variant extends credit to a buyer with a *"verified identity associated with a billing account"* but never says what that means. Concordium has no batch binding at all, only `exact` (pay now, one transfer per call).

## The idea

A seller lets an agent run up a tab **only if** the agent is a registered, active agent *and* its owner's Concordium identity is valid. The agent pays per call with small signed vouchers (no transactions). When the tab is due, the agent signs **one** sponsored transfer for the total.

**Why only Concordium.** Every Concordium account is tied to an identity checked by a regulated identity provider. That identity can be revealed only under a court order, through an investigating Authority and 2 of 3 Privacy Guardians, and Concordium reserves it for exceptional cases of malpractice. So a seller cannot unmask a defaulter itself; it can lend to a pseudonymous agent knowing that a real, verified person stands behind the account, that the default is public on chain, and that a court can reach that person if a claim warrants it. No personal data is collected when a tab opens. Details and limits: [`docs/limitations.md`](docs/limitations.md).

---

## Architecture

### System context

```mermaid
flowchart LR
    Owner["Agent owner<br/>(verified human or company)"]
    Agent["AI agent<br/>(own Concordium account)"]
    Seller["Seller API<br/>(x402 resource server)"]
    Fac["Tab facilitator<br/>(verify, settle, sponsor fees)"]
    Ledger[("tab-ledger contract<br/>limits, settlements, delinquency")]
    Reg[("Agent Registry<br/>CIS-8004")]
    Chain[("Concordium node<br/>accounts + identity credentials")]

    Owner -- "registers and funds" --> Agent
    Owner -. "identity credential<br/>(on-chain, read-only)" .-> Chain
    Agent -- "request, then signed vouchers" --> Seller
    Seller -- "verify and settle" --> Fac
    Fac -- "owner credential check" --> Chain
    Fac -- "is agent Active?" --> Reg
    Fac -- "open tab, record settlement" --> Ledger
    Fac -- "sponsored transfer<br/>(pays the fee)" --> Chain
```

### Components

```mermaid
flowchart TB
    subgraph Agent_side["Agent side"]
        Client["packages/client<br/>voucher signer + fetch wrapper"]
    end
    subgraph Seller_side["Seller side"]
        Seller["demo/seller<br/>paid API (x402 middleware)"]
    end
    subgraph Fac["facilitator/"]
        Server["server.ts<br/>HTTP, seller keys, rate limits"]
        Svc["service.ts<br/>tab state machine, scheduler"]
        Reg["registry.ts<br/>CIS-8004 agentOf, fails closed"]
        Elig["eligibility.ts<br/>pure decision: is the owner creditworthy?"]
        ChainR["chain.ts<br/>read-only gRPC, fails closed"]
        Vouch["voucher.ts<br/>sign, verify against keys on chain"]
        Policy["settlement.ts + dunning.ts<br/>minimum size, grace period"]
        Store["store.ts<br/>SQLite, one event per change"]
        Settle["exact.ts<br/>write-ahead hash + nonce, sponsored submit"]
        LedgerC["ledger.ts<br/>contract client"]
        Notify["notify.ts<br/>tab_due webhook"]
    end
    subgraph Onchain["On-chain"]
        Ledger["contracts/tab-ledger 0.2.0<br/>signature, limit, token, delinquency"]
        Registry["CIS-8004 registry"]
        X402["@x402/concordium<br/>exact scheme, sponsored V1 tx"]
    end

    Client --> Seller
    Client --> Server
    Seller --> Server
    Server --> Svc
    Svc --> Reg --> Registry
    Svc --> Elig --> ChainR
    Svc --> Vouch --> ChainR
    Svc --> Policy
    Svc --> Store
    Svc --> Settle --> X402
    Svc --> LedgerC --> Ledger
    Svc --> Notify
    Vouch -. "same voucher bytes" .- Ledger
```

Everything here exists and has tests; `demo/seller` and `demo/agent` run the flow end to end (`demo/test/e2e.test.ts`).

### Trust boundaries

```mermaid
flowchart LR
    subgraph Untrusted["Not trusted"]
        A["Agent<br/>(may be prompt-injected or compromised)"]
        S["Seller<br/>(may overcharge)"]
    end
    subgraph Trusted_code["Our code"]
        F["Facilitator<br/>holds only a small fee-sponsor key,<br/>never user funds"]
        C["tab-ledger contract<br/>rejects any voucher above the limit"]
    end
    subgraph Truth["Source of truth"]
        N["Concordium chain<br/>identity, balances, finality"]
    end
    A -- "signed vouchers only" --> F
    S -- "claims to redeem" --> F
    F -- "writes limits and settlements" --> C
    C --- N
    F -- "read-only checks" --> N
```

The worst a compromised agent can do is spend up to its own tab limit with one seller. The facilitator's store is a cache that can be rebuilt from the chain plus the latest voucher.

---

## How a tab works

```mermaid
sequenceDiagram
    autonumber
    participant A as Agent
    participant S as Seller API
    participant F as Facilitator
    participant C as Concordium

    A->>S: GET /resource
    S-->>A: 402 Payment Required (batch-settlement offered)
    A->>F: open a tab (agent token id or badge)
    F->>C: registry: agent Active, bound to this account, owner = ?<br/>ledger: no unpaid delinquency<br/>owner's identity credential
    C-->>F: credential facts
    alt owner eligible
        F-->>A: tab opened, limit L, settle-by date
    else not eligible
        F-->>A: refused with reasons, prepay instead
    end

    loop each call
        A->>S: GET /resource + voucher(seq, cumulative total)
        S->>F: verify voucher
        F-->>S: ok, total below limit
        S-->>A: 200 + data
    end

    Note over A,C: Tab is due, or the limit is reached
    A->>F: sign ONE transfer for the total
    F->>C: sponsor and submit (facilitator pays the fee)
    C-->>F: finalized (~6 s)
    F-->>S: settled
```

### Vouchers

A voucher is a short text the agent signs with its account keys. It names the network, tab, agent, seller, asset, `seq`, running total and expiry, so a signature cannot be reused anywhere else. The facilitator checks it against the agent's keys read from chain. Format and rules: [`docs/a3-voucher-format.md`](docs/a3-voucher-format.md).

- **Cumulative:** each voucher states the running total, so only the latest one matters.
- **Monotonic:** `seq` only goes up. Replays, duplicates and out-of-order arrival cannot increase what is owed.
- **Capped:** a voucher above the tab limit is refused by the facilitator and by the contract.
- **Bound to one ledger:** the signed text names the ledger contract instance, so a voucher cannot be replayed on another one.

Measured on testnet: 300 vouchers signed with a real account key verified in 0.9 s; a duplicate, an out-of-order replay, a forged amount, a wrong key and a reuse on another tab all left the total unchanged.

### The ledger contract

`contracts/tab-ledger` checks a voucher without trusting anyone. It rebuilds the signed text from its own stored terms and its own address, then asks the chain to check the signature against the agent account's keys. The facilitator and the contract verify identical bytes; on testnet both accepted the real agent's vouchers and the contract refused every forged or replayed one.

| Entrypoint | Who | What the contract enforces |
|---|---|---|
| `openTab` | facilitator (owner) | one tab per id; due date in the future; grace period above zero. Stores the agent's registry token id and owner (0.2.0) |
| `recordVoucher` | anyone | agent's signature, increasing `seq`, non-decreasing total, total ≤ limit, not expired, tab not frozen |
| `recordSettlement` | facilitator | settled total never above the voucher total recorded on chain |
| `markDelinquent` | facilitator | only after due date + grace period by block time, only with debt outstanding, only once; freezes the tab; adds to the agent's record |
| `viewTab` | anyone | read-only |
| `viewAgent` | anyone | read-only (0.2.0): an agent token's tabs, delinquencies and unpaid delinquent debt on this ledger |
| `viewLedger` | anyone | read-only (0.2.0): owner, network, registry |

Writing to the contract costs €0.022–0.030 per call, more than the €0.0127 transfer. So the contract is the enforcement and evidence path, not a log of every call: one record of the latest voucher proves the whole debt. Decided 21 Nov (D-024): `openTab` once; the latest voucher and `markDelinquent` only at delinquency; `recordSettlement` only for a payment after delinquency; a seller may ask for a record. A tab settled in time writes nothing after `openTab`.

### Tab lifecycle

```mermaid
stateDiagram-v2
    [*] --> Refused: owner not eligible
    [*] --> Open: eligible, limit set
    Open --> Open: voucher accepted
    Open --> Exhausted: total reaches limit
    Open --> Due: settle-by date reached
    Exhausted --> Due: seller asks to settle
    Due --> RolledOver: small debt carried into a new tab (agent-signed)
    Due --> Settled: agent signs transfer, finalized
    Due --> Grace: agent has not signed (no new credit)
    Grace --> Settled: agent signs in time
    Grace --> Frozen: grace period over, markDelinquent on chain
    Frozen --> Settled: paid late, recordSettlement on chain
    Frozen --> [*]: delinquency recorded (unreachable or unresponsive)
    RolledOver --> [*]
    Settled --> [*]
    Refused --> [*]
```

Settlement cannot be pre-signed. A signed Concordium transfer is bound to the account's transaction counter and expires within 10 minutes, so the agent signs when payment is due. This is what makes it credit rather than escrow.

An agent that is offline at the due date is not yet in default. The tab stops granting new credit, the facilitator asks for the settlement on a schedule (by default 7 times over 72 hours, POSTed to the agent's webhook if it gave one), and only an agent that has not settled when that grace period ends is recorded as delinquent, under its registry token. Until that debt is paid the agent gets no new tab on that ledger; it can still pay in full, which is recorded on chain and clears the record. A debt below the minimum settlement (about €0.25) can be carried into a new tab instead, by a voucher the agent signs on that tab. Rules: [`docs/a3-settlement-policy.md`](docs/a3-settlement-policy.md).

---

## Eligibility: who gets credit

Two questions, in this order. Full rules and refusal codes: [`docs/a3-eligibility.md`](docs/a3-eligibility.md).

**1. Is this a registered agent, and who owns it?** The facilitator reads `agentOf(token)` from the CIS-8004 registry contract directly (no hosted service). The agent must be Active, and the account that signs must be the token's owner or its `agentWallet`. The owner comes from the registry, never from the request. The ledger's own record must show no unpaid delinquency for the token, and the owner's total credit at this facilitator stays under a cap.

**2. Is the owner's identity good for the life of the tab?** **Finding that shaped the design:** every Concordium account has an identity credential. An account cannot exist without one. So "does the owner have an identity?" is always yes and filters nobody. The gate checks the properties of the credential instead.

```mermaid
flowchart TD
    Start["getAccountInfo(owner)<br/>read-only"] --> Parse{"data well-formed?"}
    Parse -- no --> No["NOT ELIGIBLE<br/>(fails closed)"]
    Parse -- yes --> Each["for each credential"]
    Each --> Exp{"validTo before this month?"}
    Exp -- yes --> Skip1["skip: credential_expired"]
    Exp -- no --> Life{"validTo before the<br/>settle-by month?"}
    Life -- yes --> Skip2["skip: expires_before_settlement"]
    Life -- no --> Idp{"provider on seller's<br/>allowlist?"}
    Idp -- no --> Skip3["skip: idp_not_allowed"]
    Idp -- yes --> Count["count as valid"]
    Skip1 --> Enough
    Skip2 --> Enough
    Skip3 --> Enough
    Count --> Enough{"valid credentials ≥<br/>account threshold?"}
    Enough -- yes --> Yes["ELIGIBLE"]
    Enough -- no --> No
```

| Check | Why it matters |
|---|---|
| Not expired | `validTo` is `YYYYMM` and counts through the end of that month. |
| Outlives the tab | A seller should not lend past the life of the identity that backs the loan. |
| Provider allowlist | Identity providers differ in how they verify people. |
| Threshold | An account with a 2-of-2 credential setup needs both to be valid. |

Mainnet providers today: 0 (Identity Provider 0), 1 Notabene, 2 Digital Trust Solutions, 3 Global FinReg. Testnet: 0, 3 and 5 (Dataspike).

---

## Design decisions and why

| Decision | Reason | Evidence |
|---|---|---|
| Batch with vouchers, settle once | One transfer costs €0.0127 regardless of size | Measured, tx `2177d3d9…9a0bb9` |
| Agent signs settlement when due | A signed transfer is tied to the account nonce and expires within 600 s | Package source and testnet |
| Facilitator sponsors fees | The agent needs no CCD; the seller needs none to receive | `@x402/concordium` sponsored V1 transactions |
| Follow the package, not the spec text | They disagree (`sponsor.account` vs `sponsor.address`, who may be fee payer, expiry cap). The package is what runs | `docs/genchi-2026-11-13-d001-d002.md` |
| Eligibility is a pure function | No network, clock or globals inside the decision, so every edge case is a unit test | `facilitator/test/eligibility.unit.test.ts` |
| Fail closed | Any read error means no credit | `facilitator/src/chain.ts` |
| Testnet only | No mainnet signing path exists in this repo | `facilitator/src/networks.ts` |
| Contract checks the voucher itself | It rebuilds the text from its own state, so a facilitator bug cannot raise a limit or accept a forged voucher | 13 contract tests; testnet ledger `13057,0` |
| Contract decides delinquency by block time | A facilitator cannot mark an agent delinquent early | `markDelinquent` refused before due + grace on testnet |
| Write to the ledger only at default (D-024) | A contract write costs more than the settlement itself | 22/22 checks on testnet, `docs/genchi-2026-11-22-d024-skeleton.md` |
| Read the registry contract, not the hosted service (D-009) | One fewer service in the trust path; fails closed | `facilitator/src/registry.ts` (verified on testnet 7 Dec) |
| Owner from the registry, identity of the owner | The caller cannot name an owner it does not have | `docs/a3-eligibility.md` |
| Check the nonce before reopening a tab (D-030) | A wrong hash once made a paid tab look unpaid | Testnet bug of 21 Nov; `service.ts` `expireOrHold` |
| Verifiable contract build (D-027) | Anyone can check the deployed module against the source | `contracts/releases/tab-ledger-0.2.0` |

---

## What works today

| Piece | State |
|---|---|
| Owner-identity eligibility check | **Verified on testnet** (13 Nov). 13 tests |
| Voucher format (`/2`), signing and verification | **Verified on testnet.** 300 real-key vouchers, faults refused |
| `tab-ledger` 0.1.0: on-chain voucher check, limit, settlement record, delinquency | **Verified on testnet** (`13057,0`, 17 Nov) |
| Facilitator as an HTTP service with SQLite state, scheduler, crash recovery | **Verified on testnet** (22 Nov): 300 vouchers over HTTP, one settlement, two `kill -9`, a delinquency recorded by the scheduler |
| `tab-ledger` 0.2.0: agent token id and owner per tab, per-agent record, `viewAgent`, `viewLedger`; verifiable build | **Verified on testnet** (7 Dec): ledger `13275,0`, module `d70ddca7…`; 17/17 checks through the facilitator, twice |
| Agent Registry check (`agentOf` straight from CIS-8004), revocation, `agent_delinquent` | **Verified live** (29 Nov, read only): our `GrpcRegistry`, run by the deployed explorer, decoded active, revoked, separate-wallet, no-wallet and unknown tokens correctly |
| `openTab` checks the registry on chain (D-031) | **Verified on testnet** (7 Dec): tabs opened for tokens 1937 and 1939, with the registry's owner recorded |
| Agent with its own account (`agentWallet`), owner identity separate (D-017) | **Verified on testnet** (7 Dec): token 1939, `setAgentWallet` tx `d1a15401…` |
| Default, `agent_delinquent`, late payment, record cleared | **Verified on testnet** (7 Dec): `markDelinquent` `2bae9687…`, late settlement `a5ddb2ab…` |
| Explorer and live demo | **Deployed** (7 Dec): https://tab-explorer-iota.vercel.app. `POST /api/demo` runs one tab on testnet (live settlement `6d3fb3ef…`). 7 tests |
| x402 lifecycle: `/verify` checks, `/settle` stores and returns the commitment id, `cancel`; one voucher per request, no shared prices in flight | **Built** (27 Nov), unit and end-to-end tests |
| Late payment after delinquency, rollover of a small debt, webhook, late contact, nonce check | **Built** (25 Nov), unit-tested |
| Seller API keys, rate limits, owner exposure cap | **Built** (25 Nov), unit-tested |
| Agent client `packages/client` (`TabClient`, `tabFetch`) | **Built** (25 Nov). 5 tests against a real facilitator on fakes |
| Demo seller and agent | **Built** (27 Nov). 6 end-to-end tests offline: 300 calls, one transfer, failures, parallel calls, refusals |
| x402 `batch-settlement` binding spec for Concordium | **Draft** (27 Nov): `spec/scheme_batch_settlement_concordium.md`. Not submitted |
| Minimum settlement and fee quote from chain parameters | **Verified on testnet** (14 Nov) |
| Scripted testnet account creation and faucet | **Done** (`spikes/mk_account.mjs`) |

---

## Repository layout

```
tab/
├── BRIEF.md                 what we build and why, schedule, kill criteria
├── AGENT.md                 how we work (principles as rules, commands, verified facts)
├── SKILLS.md                tools and knowledge needed
├── ENGINEERING_DEBT.md      open shortcuts and unknowns, closed items with evidence
├── CHANGELOG.md
├── contracts/tab-ledger/    Rust contract: on-chain voucher check, limits, token id, delinquency
│   ├── src/lib.rs
│   ├── tests/ledger.rs      18 tests on a local test chain
│   └── ledger.sh            build | test | verifiable
├── contracts/releases/      verifiable builds: module, source archive, SHA256SUMS
├── facilitator/
│   ├── src/
│   │   ├── main.ts          config, startup checks, scheduler
│   │   ├── server.ts        HTTP routes, seller keys, rate limits
│   │   ├── service.ts       tab state machine
│   │   ├── registry.ts      CIS-8004 agent check
│   │   ├── eligibility.ts   pure owner-credit decision
│   │   ├── voucher.ts       voucher format, signing, verification
│   │   ├── settlement.ts    fee quote, minimum settlement
│   │   ├── dunning.ts       grace period and request schedule
│   │   ├── exact.ts         settlement rail (x402 exact), write-ahead hash
│   │   ├── ledger.ts        tab-ledger client and codec
│   │   ├── store.ts         SQLite state and event log
│   │   ├── notify.ts        tab_due webhook
│   │   ├── amount.ts        integer amount type
│   │   ├── chain.ts         read-only gRPC access, fails closed
│   │   └── networks.ts      testnet constants
│   └── test/                unit + live tests
├── packages/client/         agent side: TabClient, tabFetch
├── demo/                    seller (x402 resource server), agent, end-to-end test
├── spec/                    x402 batch-settlement binding draft for Concordium
├── explorer/                read-only testnet explorer, deployed to Vercel
├── contracts/mock-registry/ stand-in CIS-8004 registry for the contract tests
├── spikes/                  evidence scripts; never imported by product code
└── docs/                    A3s, evidence, runbook, write-up limits
```

---

## Run it

**Without installing anything:** open https://tab-explorer-iota.vercel.app and press "Run a tab on testnet". Every transaction it prints opens on CCDScan.

Needs Node 22.18 or newer (it runs TypeScript directly; there is no build step).

```bash
cd facilitator
npm install
npm test          # 163 unit tests + 11 live tests against Concordium testnet
npm run test:unit # offline only

cd ../packages/client
npm install
npm test          # 6 tests against a real facilitator on fakes

cd ../../demo
npm test          # 6 end-to-end tests: agent -> seller -> facilitator over HTTP

cd ../../explorer
npm install && npm test   # 7 tests of the explorer functions (CCDScan live; the demo's guards)
```

Live tests skip themselves if the testnet node is unreachable. CI (`.github/workflows/ci.yml`) runs all of these, the contract tests and a dependency audit on every push and pull request.

The contract needs Rust and `cargo-concordium` 5.0.0. Install the release binary rather than building it (see "Contract toolchain" in [`AGENT.md`](AGENT.md)), then:

```bash
contracts/tab-ledger/ledger.sh test        # 20 tests, about 2 min the first time
contracts/tab-ledger/ledger.sh build       # concordium-out/module.wasm.v1
contracts/tab-ledger/ledger.sh verifiable  # verifiable build in Docker, then verify-build
```

Running the facilitator, seller keys and recovery: [`docs/runbook.md`](docs/runbook.md).

To reproduce the payment and fee measurements, you need funded testnet accounts. See [`spikes/README.md`](spikes/README.md) (`mk_account.mjs` creates an identity and account in about 40 s; the faucet gives 20,000 test CCD once per account). Keys are written to `spikes/.secrets/`, which is gitignored. **Testnet only. Never reuse these keys anywhere else.**

---

## Roadmap

Dates are from the hackathon calendar. Gates and kill criteria are in [`BRIEF.md`](BRIEF.md).

| Dates | Goal |
|---|---|
| 13 Nov | Done: D-001 (identity check), D-002 (sponsored payment), D-003, D-004, D-010 |
| 14 Nov | Done: D-005 (voucher format), D-015 (minimum settlement), D-016 (offline-agent rules). One 300-voucher tab settled on testnet by script |
| 17 Nov | Done: D-020, the `tab-ledger` contract with on-chain voucher check, settlement record and delinquency, live on testnet |
| By 22 Nov | Decide D-024. Facilitator endpoints: a voucher verified and a tab settled through a running service. Hackathon Checkpoint 1 |
| 23–29 Nov | Built 25 Nov: registry check, agent token id on the ledger (D-026), push channel (D-022), seller keys (D-029), nonce check (D-030), rollover, late payment, agent client, verifiable build. Run on testnet 7 Dec (D-032) |
| 30 Nov–5 Dec | Built early, 27 Nov: demo apps, binding spec draft, failure tests (kill mid-settlement, duplicates, out-of-order, RPC down) |
| 7 Dec | Done: the 0.2.0 write path on testnet (D-032), a separate agent wallet (D-017), D-013 answered from chain, the live demo on Vercel |
| 6–9 Dec | Feature freeze 6 Dec. Video, write-up, submission |

**Fallback:** if no working settlement exists by 29 Nov, switch to the escrow idea (Lockbox) or fold the work into Veto, as agreed in the brief.

---

## Risks and limits

- **The long-running facilitator is not public.** The live demo settles one tab inside one request; multi-day tabs, the dunning scheduler and on-chain defaults ran on testnet as a process, not on a public host (D-040).
- **The demo's keys are on Vercel.** Testnet-only accounts made for the demo, stored as sensitive environment variables; anyone can spend their test CCD, a minute at a time (D-045).
- **The recourse is not demoable.** The court-ordered disclosure is the core of why this only works on Concordium, but it cannot be shown live. The demo shows what is on chain: a delinquency under the agent's registry token that stops its credit until paid.
- **Testnet identity is not real KYC.**
- **The facilitator absorbs the fee** (up to 5% of each settlement), recorded as owed by the seller.
- **Settlement records are attested, not proven.** A contract cannot see transfers. The agent binding is enforced: since 0.2.0, `openTab` asks the registry itself (D-031).
- **Exposure is per facilitator.** Defaults are shared across sellers on one ledger; live credit is not.
- **No audit.** Nothing here should hold real funds.

The write-up text for each is in [`docs/limitations.md`](docs/limitations.md); owners and dates are in [`ENGINEERING_DEBT.md`](ENGINEERING_DEBT.md).

---

## Documents

| File | Read it for |
|---|---|
| [`BRIEF.md`](BRIEF.md) | Scope, design, deliverables, schedule |
| [`AGENT.md`](AGENT.md) | Working rules and the principles behind them |
| [`ENGINEERING_DEBT.md`](ENGINEERING_DEBT.md) | What is unfinished or unverified |
| [`docs/genchi-2026-12-07.md`](docs/genchi-2026-12-07.md) | On-chain evidence for ledger 0.2.0: the write path, the agent wallet, D-013, the live demo |
| [`docs/submission.md`](docs/submission.md) | Hackathon submission answers and the deck outline |
| [`docs/genchi-2026-11-13-d001-d002.md`](docs/genchi-2026-11-13-d001-d002.md) | On-chain evidence: identity check, first sponsored payment, fees |
| [`docs/genchi-2026-11-14-d005-d015-d016.md`](docs/genchi-2026-11-14-d005-d015-d016.md) | On-chain evidence: vouchers, minimum settlement, offline agent, the 300-voucher settlement |
| [`docs/genchi-2026-11-17-d020-d022.md`](docs/genchi-2026-11-17-d020-d022.md) | On-chain evidence: the ledger contract, its fees, and every refusal on testnet |
| [`docs/ishikawa-2026-11-16-session-freeze.md`](docs/ishikawa-2026-11-16-session-freeze.md) | Why two work sessions froze, and how builds are fenced now |
| [`docs/a3-voucher-format.md`](docs/a3-voucher-format.md) | What a voucher is and how it is verified |
| [`docs/a3-settlement-policy.md`](docs/a3-settlement-policy.md) | Minimum settlement, who pays the fee, grace period, ledger writes, rollover, late payment |
| [`docs/a3-eligibility.md`](docs/a3-eligibility.md) | Who gets a tab: registry, ledger record, exposure, owner identity |
| [`docs/genchi-2026-11-22-d024-skeleton.md`](docs/genchi-2026-11-22-d024-skeleton.md) | On-chain evidence: the facilitator as a service, crash recovery, the SDK hash bug |
| [`docs/limitations.md`](docs/limitations.md) | Known limits, written for the submission |
| [`docs/genchi-2026-11-29.md`](docs/genchi-2026-11-29.md) | Our own read code, live on testnet through the explorer; the registry's byte layout; PLT energy |
| [`explorer/README.md`](explorer/README.md) | The deployed explorer and its API |
| [`docs/genchi-2026-11-27.md`](docs/genchi-2026-11-27.md) | Every layer checked on 27 Nov: registry schema, live registry, our ledger on the explorer, SDK versions, spec text, disclosure docs |
| [`spec/scheme_batch_settlement_concordium.md`](spec/scheme_batch_settlement_concordium.md) | Draft x402 binding: batch-settlement on Concordium |
| [`demo/README.md`](demo/README.md) | The demo seller and agent |
| [`docs/runbook.md`](docs/runbook.md) | Running the facilitator, seller keys, held tabs, recovery |
| [`docs/upstream-issues.md`](docs/upstream-issues.md) | Drafts of the two upstream reports (not filed) |
| [`SKILLS.md`](SKILLS.md) | Tools and knowledge needed |
| [`CHANGELOG.md`](CHANGELOG.md) | What changed and when |

## Related work

- x402 protocol: <https://github.com/x402-foundation/x402> (`batch-settlement` scheme, `@x402/concordium` package)
- Concordium Agent Registry (CIS-8004) and identity docs: <https://docs.concordium.com>
- Fizzl's identity extensions for x402 on Concordium (x402 issue #4182): complementary, and reused rather than rebuilt where possible.

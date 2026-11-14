# Tab

**Pay-later credit for AI agents on Concordium.** An agent whose owner has a valid, verified identity runs up a tab of tiny API calls and settles it in one transaction.

Built for the [Encode × Concordium Trusted Agents Hackathon](https://www.encodeclub.com/programmes/concordium-trusted-agents-hackathon) (build window opens 19 Nov 2026, submissions close 9 Dec 2026).

> **Status: early. The decision logic is built; the service around it is not.** Built and tested: the owner-identity check, voucher signing and verification, the minimum-settlement rule and the offline-agent rules. One tab of 300 vouchers has been settled on testnet with one transfer, driven by a script. Not written yet: the ledger contract, the facilitator's HTTP endpoints and storage, and the demo. See [What works today](#what-works-today) and [Roadmap](#roadmap). Everything marked "measured" below was run on Concordium testnet on 13–14 Nov 2026; evidence is in [`docs/genchi-2026-11-13-d001-d002.md`](docs/genchi-2026-11-13-d001-d002.md) and [`docs/genchi-2026-11-14-d005-d015-d016.md`](docs/genchi-2026-11-14-d005-d015-d016.md).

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

**Why only Concordium.** Every Concordium account is tied to an identity checked by a regulated identity provider. If an owner never pays, a seller's recourse is Concordium's court-ordered disclosure process (2 of 3 Privacy Guardians must cooperate). That lets a seller extend credit to a pseudonymous agent without collecting any personal data. No other chain offers this.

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
        Elig["eligibility.ts<br/>pure decision: is the owner creditworthy?"]
        ChainR["chain.ts<br/>read-only gRPC, fails closed"]
        Net["networks.ts<br/>testnet constants only"]
        Vouch["voucher.ts<br/>sign, verify against keys on chain"]
        Policy["settlement.ts + dunning.ts<br/>minimum size, grace period"]
        Vstore["voucher store<br/>(planned)"]
        Settle["settlement submit<br/>(planned)"]
    end
    subgraph Onchain["On-chain"]
        Ledger["contracts/tab-ledger<br/>(planned)"]
        X402["@x402/concordium<br/>exact scheme, sponsored V1 tx"]
    end

    Client --> Seller
    Seller --> Elig
    Elig --> ChainR
    ChainR --> Net
    Seller --> Vouch
    Vouch --> ChainR
    Vouch --> Vstore
    Vstore --> Policy
    Policy --> Settle
    Settle --> X402
    Settle --> Ledger
```

Solid boxes without "(planned)" exist and are tested. The rest is designed in [`BRIEF.md`](BRIEF.md).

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
    A->>F: open a tab (agent token, owner account)
    F->>C: read owner's identity credential, check agent is Active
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
- **Capped:** a voucher above the tab limit is refused by the facilitator and, once the contract exists, by the contract too.

Measured on testnet: 300 vouchers signed with a real account key verified in 0.9 s; a duplicate, an out-of-order replay, a forged amount, a wrong key and a reuse on another tab all left the total unchanged.

### Tab lifecycle

```mermaid
stateDiagram-v2
    [*] --> Refused: owner not eligible
    [*] --> Open: eligible, limit set
    Open --> Open: voucher accepted
    Open --> Exhausted: total reaches limit
    Open --> Due: settle-by date reached
    Exhausted --> Due: seller asks to settle
    Due --> Open: below minimum, carried forward
    Due --> Settled: agent signs transfer, finalized
    Due --> Grace: agent has not signed (no new credit)
    Grace --> Settled: agent signs in time
    Grace --> Frozen: grace period over
    Frozen --> [*]: delinquency recorded (unreachable or unresponsive)
    Settled --> [*]
    Refused --> [*]
```

Settlement cannot be pre-signed. A signed Concordium transfer is bound to the account's transaction counter and expires within 10 minutes, so the agent signs when payment is due. This is what makes it credit rather than escrow.

An agent that is offline at the due date is not yet in default. The tab stops granting new credit, the facilitator asks for the settlement on a schedule (by default 7 times over 72 hours), and only an agent that has not settled when that grace period ends is recorded as delinquent. A debt too small to be worth its fee (under about €0.25) is carried into the next period instead of settled. Rules: [`docs/a3-settlement-policy.md`](docs/a3-settlement-policy.md).

---

## Eligibility: who gets credit

**Finding that shaped the design:** every Concordium account has an identity credential. An account cannot exist without one. So "does the owner have an identity?" is always yes and filters nobody. The gate checks the properties of the credential instead.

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

---

## What works today

| Piece | State |
|---|---|
| Owner-identity eligibility check | **Built.** 13 tests |
| Voucher format, signing and verification | **Built.** 24 tests, 4 of them live on testnet |
| Minimum settlement and fee quote from chain parameters | **Built.** 12 tests. Quoted fee matched the fee charged on tx `1d3b75ac…d5ec10` |
| Offline-agent rules (grace period, request schedule, delinquency kind) | **Built** as decision logic, 16 tests. Nothing sends the requests or stores the state yet |
| One tab of 300 vouchers settled with one transfer on testnet | **Done** by a script (`spikes/d005_d015_d016_trace.mjs`) that drives the code above, not by a running service |
| Read-only chain access, pinned testnet constants | **Built** |
| First sponsored x402 payment on testnet | **Done** via the upstream package (`spikes/d002_exact.mjs`) |
| Scripted testnet account creation and faucet | **Done** (`spikes/mk_account.mjs`) |
| Facilitator HTTP endpoints, voucher store, settlement submission | Not built |
| `tab-ledger` contract | Not built. The Rust contract toolchain is not installed yet |
| Agent client, demo seller and agent | Not built |
| x402 `batch-settlement` binding spec for Concordium | Not written |

---

## Repository layout

```
tab/
├── BRIEF.md                 what we build and why, schedule, kill criteria
├── AGENT.md                 how we work (principles as rules, commands, verified facts)
├── SKILLS.md                tools and knowledge needed
├── ENGINEERING_DEBT.md      open shortcuts and unknowns, closed items with evidence
├── CHANGELOG.md
├── contracts/tab-ledger/    Rust contract (planned)
├── facilitator/
│   ├── src/
│   │   ├── eligibility.ts   pure owner-credit decision
│   │   ├── voucher.ts       voucher format, signing, verification
│   │   ├── settlement.ts    fee quote, minimum settlement
│   │   ├── dunning.ts       grace period and request schedule
│   │   ├── amount.ts        integer amount type
│   │   ├── chain.ts         read-only gRPC access, fails closed
│   │   └── networks.ts      testnet constants
│   └── test/                unit + live tests
├── packages/client/         agent-side voucher signer (planned)
├── demo/{seller,agent}/     demo apps (planned)
├── spec/                    x402 batch-settlement binding draft (planned)
├── spikes/                  evidence scripts; never imported by product code
└── docs/                    evidence and decision records
```

---

## Run it

Needs Node 22.18 or newer (it runs TypeScript directly; there is no build step).

```bash
cd facilitator
npm install
npm test          # 54 unit tests + 11 live tests against Concordium testnet
npm run test:unit # offline only
```

Live tests skip themselves if the testnet node is unreachable.

To reproduce the payment and fee measurements, you need funded testnet accounts. See [`spikes/README.md`](spikes/README.md) (`mk_account.mjs` creates an identity and account in about 40 s; the faucet gives 20,000 test CCD once per account). Keys are written to `spikes/.secrets/`, which is gitignored. **Testnet only. Never reuse these keys anywhere else.**

---

## Roadmap

Dates are from the hackathon calendar. Gates and kill criteria are in [`BRIEF.md`](BRIEF.md).

| Dates | Goal |
|---|---|
| 13 Nov | Done: D-001 (identity check), D-002 (sponsored payment), D-003, D-004, D-010 |
| 14 Nov | Done: D-005 (voucher format), D-015 (minimum settlement), D-016 (offline-agent rules). One 300-voucher tab settled on testnet by script |
| By 22 Nov | Facilitator endpoints: a voucher verified and a tab settled through a running service. Hackathon Checkpoint 1 |
| 23–29 Nov | Contract (including on-chain voucher check, D-020), eligibility wired to the registry, settlement requests and durable state (D-022) |
| 30 Nov–5 Dec | Demo apps, binding spec draft, failure tests (kill the facilitator mid-settlement, duplicate vouchers, RPC down) |
| 6–9 Dec | Feature freeze 6 Dec. Video, write-up, submission |

**Fallback:** if no working settlement exists by 29 Nov, switch to the escrow idea (Lockbox) or fold the work into Veto, as agreed in the brief.

---

## Risks and limits

- **The recourse is not demoable.** The court-order disclosure step is the core of why this only works on Concordium, but it cannot be shown live. The video will explain it and show the part that is demoable: a delinquency record on-chain.
- **Testnet identity is not real KYC.** The testnet identity provider issues an identity for any typed-in data. The demo proves the mechanism, not real-world verification.
- **The facilitator absorbs the fee.** The sponsor pays up to 5% of each settlement and records it as owed by the seller. Nothing collects it yet.
- **Offline-agent handling is rules, not a service.** The grace period and request schedule are decided and tested, but nothing sends the requests, stores the state or writes delinquency on-chain yet.
- **The contract cannot check vouchers yet.** Vouchers are verified off-chain only; verifying the same signature inside the ledger contract is unproven.
- **Cross-seller exposure is not tracked.** One owner could open tabs with many sellers. Out of scope for now.
- **No audit.** Nothing here should hold real funds.

The full list, with owners and due dates, is in [`ENGINEERING_DEBT.md`](ENGINEERING_DEBT.md).

---

## Documents

| File | Read it for |
|---|---|
| [`BRIEF.md`](BRIEF.md) | Scope, design, deliverables, schedule |
| [`AGENT.md`](AGENT.md) | Working rules and the principles behind them |
| [`ENGINEERING_DEBT.md`](ENGINEERING_DEBT.md) | What is unfinished or unverified |
| [`docs/genchi-2026-11-13-d001-d002.md`](docs/genchi-2026-11-13-d001-d002.md) | On-chain evidence: identity check, first sponsored payment, fees |
| [`docs/genchi-2026-11-14-d005-d015-d016.md`](docs/genchi-2026-11-14-d005-d015-d016.md) | On-chain evidence: vouchers, minimum settlement, offline agent, the 300-voucher settlement |
| [`docs/a3-voucher-format.md`](docs/a3-voucher-format.md) | What a voucher is and how it is verified |
| [`docs/a3-settlement-policy.md`](docs/a3-settlement-policy.md) | Minimum settlement, who pays the fee, grace period |
| [`SKILLS.md`](SKILLS.md) | Tools and knowledge needed |
| [`CHANGELOG.md`](CHANGELOG.md) | What changed and when |

## Related work

- x402 protocol: <https://github.com/x402-foundation/x402> (`batch-settlement` scheme, `@x402/concordium` package)
- Concordium Agent Registry (CIS-8004) and identity docs: <https://docs.concordium.com>
- Fizzl's identity extensions for x402 on Concordium (x402 issue #4182): complementary, and reused rather than rebuilt where possible.

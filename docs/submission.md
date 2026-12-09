# Tab: hackathon submission (Encode × Concordium Trusted Agents, closes 9 Dec 2026 23:59 UTC)

Copy-paste answers for the submission form, then the presentation deck. Every number and hash here is from a testnet run recorded in `docs/genchi-*.md`.

---

## Which Concordium components does your project use?

Tick these:
- [x] **Concordium ID / Verify and Access.** Credit is gated on the owner's on-chain identity credential:
  - not expired;
  - outlives the tab;
  - issued by an identity provider the seller accepts.

  Recourse on default is Concordium's court-ordered identity disclosure.
- [x] **Agent Registry & Verified by Concordium badge.** A tab is opened only for an Active CIS-8004 agent bound to the signing account. The `tab-ledger` contract reads `agentOf` itself in `openTab`, and defaults are recorded under the agent's registry token.
- [x] **x402 payments.**
  - The facilitator speaks x402: 402, `/verify`, `/settle`, `/supported`.
  - The agent pays per call with a new `batch-settlement` voucher, and the tab settles with the x402 `exact` scheme from `@x402/concordium`.
  - We drafted the missing binding: `spec/scheme_batch_settlement_concordium.md`.
- [x] **Sponsored transactions.** The single settlement transfer is a sponsored (V1) transaction: the facilitator pays the fee, and the agent needs no CCD for fees.
- [x] **Other.** The `tab-ledger` Rust smart contract (verifiable build) and CCDScan as the evidence trail.

Leave unticked:
- **Protocol-Level Tokens.** A EURQ settlement path is built and priced from chain parameters, but not yet settled on testnet (D-023). Tick it only if you want to claim the built-but-unrun path.
- **Agent Registry MCP server.** Used to build the registry transactions (`build_register`, `build_set_agent_wallet`) and in research. The product reads the registry contract directly. Tick it if "used during development" counts.
- **A2A.** Not used.

---

## a. Project description (high-level summary)

**Tab: pay-later credit for AI agents, backed by Concordium identity.**

AI agents buy in fractions of a cent: a search, a quote, a data lookup, hundreds of times a day. Paying each call on chain does not work. One sponsored transfer costs €0.0127 in fees, so a €0.001 call would carry a 1,270% fee.

Tab lets a seller extend a credit line, a "tab", to an agent it has never met. Two checks decide it:
- the agent is a verified, Active agent in the Concordium Agent Registry;
- its owner holds a Concordium identity that is valid, from an accepted identity provider, and will outlive the tab.

The agent pays each call with a signed voucher: a running total, not a transaction. When the tab is due, it signs one transfer for the total, and the facilitator sponsors the fee. 300 calls cost one fee instead of 300. If the agent never pays, the `tab-ledger` contract records the default on chain under the agent's registry token, and that agent gets no new credit anywhere the ledger is used until it pays.

The seller's last resort is Concordium's court-ordered identity disclosure. Credit can therefore go to a pseudonymous agent with no personal data collected, which only Concordium makes possible.

---

## b. Submission details

### What we built
| Part | What it does |
|---|---|
| `contracts/tab-ledger` (Rust, concordium-std 11), release 0.2.0, verifiable build `d70ddca7…` | Enforces the rules no matter what the facilitator does. See the contract rules below. |
| `facilitator/` (TypeScript, Node 22, SQLite) | An x402 facilitator for `batch-settlement`. See the facilitator duties below. |
| `packages/client` | The agent side: `TabClient` and `tabFetch` sign opens and vouchers, handle 402, and sign the settlement when due. |
| `demo/` | A paid API (an x402 resource server taking vouchers) and an agent that makes N paid calls and settles. |
| `spec/scheme_batch_settlement_concordium.md` | Draft x402 binding for batch settlement on Concordium: commitment format, verification, double-spend, expiry, redemption, trust model. |
| `explorer/` on Vercel | Live reads of ledgers and registry tokens, and a one-click live demo. |

Contract rules:
- `openTab` asks the Agent Registry (`agentOf`) whether the token is Active and bound to the agent.
- `recordVoucher` checks the agent's signature against its on-chain keys, plus increasing `seq` and the limit.
- `markDelinquent` is refused before due date plus grace, by block time.
- A per-agent record blocks new tabs while a default is unpaid.

Facilitator duties:
- Owner identity check, registry check, voucher verification and minimum settlement.
- Sponsored settlement with a write-ahead hash, and the dunning schedule.
- Delinquency on chain, crash recovery, seller API keys and rate limits.

### How it works
1. The agent calls a paid API and gets **402** offering `batch-settlement`.
2. **Open.** The agent signs the open terms. The facilitator reads the agent's CIS-8004 record and the owner's identity credential from chain, then calls `openTab`, which checks the registry again inside the contract.
3. **Spend.** Each call carries a cumulative voucher (`x402-tab-voucher/2`), bound to network, ledger, tab, agent, seller, asset, `seq`, total and expiry, and signed with the agent's account key. No transaction per call.
4. **Settle.** At the due date or the limit, the agent signs **one** transfer for the total. The facilitator sponsors the fee and waits for finality, about 6 s.
5. **Default.** No payment by due date plus grace means the latest voucher and `markDelinquent` go on chain under the registry token. A late payment clears the record.

### How it uses Concordium
- **Identity layer:** the account's identity credential decides credit, and disclosure is the recourse.
- **Agent Registry (CIS-8004):** checked off chain and inside the contract.
- **x402 with sponsored transactions:** agents hold no CCD for fees.
- **Smart contract:** native `check_account_signature`.
- **CCDScan:** every step is auditable.

### Run the demo
- **One click, nothing to install:** https://tab-explorer-iota.vercel.app → **"Run a tab on testnet"**. In about 20 s it runs the real facilitator, seller and agent code against testnet: a 402, a registry- and identity-checked open, 25 paid calls, and one sponsored settlement. It prints the `openTab` and settlement transactions with CCDScan links. One run a minute.
- **Read the evidence:** the same page lists the 7 Dec testnet run (deploy, open, settle, default, late payment), and "Tabs on a ledger" rebuilds ledger `13275,0` from its events.
- **From source:** `README.md` → "Run it". It covers 163 facilitator unit tests, 6 client tests, 6 end-to-end demo tests, 7 explorer tests and 20 contract tests, all in CI. The full testnet trace is `spikes/d026_testnet.mjs --token <id>` (needs funded testnet accounts; see `spikes/README.md`).
- **Testnet only:** testnet identities are not real KYC, and the demo's keys are testnet accounts made for it.

---

## c. CCDScan links (Concordium testnet)

| What | Link |
|---|---|
| **The `tab-ledger` contract** (0.2.0, instance `13275,0`) | https://testnet.ccdscan.io/?dcount=1&dentity=contract&dcontractAddressIndex=13275&dcontractAddressSubIndex=0 |
| Module deploy (verifiable build `d70ddca7…`) | https://testnet.ccdscan.io/?dcount=1&dentity=transaction&dhash=40b2fda376750c6d490a3a7e8eeae279a3a4e260ee96de35c8097bd70a428294 |
| Agent token 1939: wallet set to the agent's own account | https://testnet.ccdscan.io/?dcount=1&dentity=transaction&dhash=d1a154015c589e29cb5531a795f36151bc7342e599bafe511b93ad9fab11dcf1 |
| `openTab` (the contract checks the registry itself) | https://testnet.ccdscan.io/?dcount=1&dentity=transaction&dhash=30dae24cb7bfecbddaa20742c4bcb230e2c5f23296821f887cfdbcdb0b895a6d |
| **20 calls settled with one sponsored transfer** | https://testnet.ccdscan.io/?dcount=1&dentity=transaction&dhash=92096bb14de4c62e42f2c69c39f1b9b88a67d9d1cdce32bb73954a5475caf15a |
| Default recorded on chain (`markDelinquent`) | https://testnet.ccdscan.io/?dcount=1&dentity=transaction&dhash=2bae9687e00b6b920e2e9c63de9d2dff69a62e0f0e6c1792b55a8434c5086ebc |
| Live demo from Vercel: 25 calls, one settlement | https://testnet.ccdscan.io/?dcount=1&dentity=transaction&dhash=6d3fb3ef60c55fb6b503dda87d00b736c2c61adb3a3f9929f66f29c161f0f450 |
| The agent's account | https://testnet.ccdscan.io/?dcount=1&dentity=account&daddress=4kFxtiapMrCstpnyNPKUgJ8GeAq9c3aazLMbVcLCqNVGaoVkJD |

If the form takes one link, use the contract link above.

---

## d. Path to mainnet

**Who uses it.**
- **Sellers:** API sellers who price per call (data, search, inference, quotes) and want agents as customers without card billing or prepaid balances.
- **Agent builders:** they want their agents to buy without holding funds for every call.
- **Facilitator operators:** they run the service and earn a settlement fee.

**What is left to build:**
1. **Security first.**
   - An independent audit of `tab-ledger` and the facilitator (D-011).
   - Mainnet keys in an HSM or KMS, with the sponsor and operator kept separate, as they are today.
   - A bug bounty on testnet.
2. **A mainnet signing path, added on purpose.**
   - Today the code has no mainnet signing path at all; this is a deliberate safety lock.
   - Mainnet becomes a reviewed config change: network constants, registry `10082,0`, and the mainnet identity-provider allowlist (0, 1, 2, 3).
   - Then a verifiable build deployed to mainnet with its source link.
3. **A hosted, always-on facilitator** (D-040).
   - Containers with durable storage and TLS, plus seller onboarding and API keys.
   - Monitoring of the dunning scheduler and settlement finality.
   - Replicated state, today a single SQLite file (D-008).
4. **Stablecoin settlement.** Settle in EURQ or other PLTs (D-023), so sellers price in euros. Energy is already measured, and pricing comes from chain parameters.
5. **Economics.**
   - Seller billing for the sponsored fee, today absorbed (D-021).
   - Risk-based limits instead of one fixed limit (D-007).
   - A shared per-owner exposure record, so one identity cannot borrow from many facilitators at once (D-012).
6. **Standards.**
   - Submit the `batch-settlement` binding to the x402 Foundation.
   - File the two upstream reports we found: the SDK hash bug for sponsored transactions, and the drift between the spec and the package (D-018).

**How it rolls out:**
- **Phase 1:** a design-partner pilot on testnet with 2–3 API sellers and agent frameworks, to measure real call volumes and default rates.
- **Phase 2:** mainnet with low limits per agent (a few euros), CCD and EURQ, one facilitator.
- **Phase 3:** raise limits with history. An agent's on-chain record of paid tabs becomes its credit history, readable by any seller.
- Revenue is a small share of each settlement (well under the 5% fee floor already enforced), paid by sellers who gain customers they could not bill before.

---

## e. Presentation deck (12 slides)

Keep it under 3 minutes if it doubles as the video script; slide 7 is the live demo.

| # | Title | On the slide | Speaker notes |
|---|---|---|---|
| 1 | **Tab: pay-later credit for AI agents** | Logo/title. "Run up a tab, settle once. Backed by Concordium identity." Testnet live link. | "Agents need to buy things in tiny amounts. Tab lets them, on credit, safely." |
| 2 | **Problem: fees eat micropayments** | €0.001 call vs €0.0127 fee = **1,270%**. 300 calls: €3.81 in fees one by one. | "Per-call payment on chain is broken for agents. The cause is the fee, not the speed." |
| 3 | **Why credit is hard for agents** | Agents are pseudonymous; sellers cannot bill or chase them. x402's credit mode needs a "verified identity" it never defines. | "Credit needs someone accountable. With agents, nobody is." |
| 4 | **Insight: Concordium identity makes credit possible** | Every account carries an identity credential issued by a regulated provider; court-ordered disclosure (2 of 3 Privacy Guardians) is the recourse. No PII to the seller. | "Concordium is the only chain where a pseudonymous account has due process behind it." |
| 5 | **How a tab works** | 4 steps: 402 → Open (registry + identity) → Spend (signed vouchers, no tx) → Settle (1 sponsored transfer). Default → on-chain record. | "Vouchers are cumulative and signed, so replays and duplicates cannot raise the debt." |
| 6 | **Architecture** | Agent client · Seller API · Facilitator · `tab-ledger` contract · Agent Registry · Concordium node. Trust boundaries: the contract enforces the limit, the signature and the default timing. | "Even a buggy facilitator cannot raise a limit, forge a voucher or default someone early." |
| 7 | **Live demo** | Press "Run a tab on testnet": 25 calls, 2 transactions, about 20 s. Open the settlement on CCDScan. | Show 402 → open → 25 calls → one transfer. "25 calls, two transactions." |
| 8 | **When the agent doesn't pay** | Tab B: due → webhook → grace → `recordVoucher` + `markDelinquent` under registry token 1939 → new credit refused → late payment clears it. CCDScan links. | "The default is public, keyed to the agent's registry badge, by block time." |
| 9 | **Concordium components used** | Concordium ID · Agent Registry (CIS-8004, checked inside the contract) · x402 + sponsored transactions · Rust contract with verifiable build · CCDScan. | "Each component does real work; none is decoration." |
| 10 | **What's built, and proof** | 17/17 testnet checks twice; 300-voucher run with 2 crashes survived; 200+ tests in CI; D-013 answered from chain. | "We found and fixed a real SDK hash bug that loses track of paid sponsored transfers." |
| 11 | **Path to mainnet** | Audit → a deliberate mainnet signing path (registry `10082,0`, IdPs 0–3) → hosted facilitator → EURQ settlement → pilot with 2–3 API sellers → limits grow with on-chain payment history. | "An agent's paid tabs become its credit history." |
| 12 | **Ask and team** | Design partners (API sellers, agent frameworks), x402 Foundation review of the binding, Concordium support for an audit. Team and links. | "We want sellers and agent builders to try it on testnet now." |

Visuals: slide 2 a single fee-ratio bar, slide 5 the sequence diagram from `README.md`, slide 6 the component diagram, slides 7–8 screenshots of the explorer and CCDScan.

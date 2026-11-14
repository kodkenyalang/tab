# Tab — AGENT

Operating guide for any AI agent (or human) working in this repo. Read `BRIEF.md` first. This file says *how* we work; BRIEF says *what* we build.

## Ground rules
- **Testnet only.** Never sign or send a mainnet transaction. Mainnet is read-only (registry lookups).
- **Never commit keys.** Wallet exports (`*.export`), seeds and `.env` stay out of git.
- **Report honestly.** If a test fails or a step was skipped, say so with the output.
- **Record as you go.** Every user-visible change → `CHANGELOG.md`. Every shortcut or unverified assumption → `ENGINEERING_DEBT.md`.
- **Ask before** anything outward-facing: upstream PRs, public deploys, posting in hackathon channels.

## Layout
| Path | Purpose |
|---|---|
| `contracts/tab-ledger/` | Rust contract (concordium-std): tab limits, settlements, delinquency |
| `facilitator/` | TypeScript x402 facilitator: eligibility, vouchers, settlement |
| `packages/client/` | Agent-side voucher signer |
| `demo/seller`, `demo/agent` | Demo apps |
| `spec/` | Draft x402 batch-settlement binding for Concordium |
| `docs/` | A3s, decision records, evidence from chain |
| `spikes/` | Evidence scripts only. Never import from here into product code. |

## Commands
| Task | Command |
|---|---|
| Run all facilitator tests (unit + live testnet) | `cd facilitator && npm test` |
| Unit tests only (offline) | `cd facilitator && npm run test:unit` |
| Make a funded testnet account | see `spikes/README.md` |
| Trace one tab end to end on testnet (sends one transfer) | `cd spikes && node d005_d015_d016_trace.mjs` (`--dry` to skip the transfer) |

TypeScript runs directly on Node ≥ 22.18; there is no build step.

## Verified facts (13–14 Nov 2026 — re-check before relying on them)
- `@concordium/web-sdk` 12.0.2, `@x402/concordium` 2.31.0, protocol 10.
- Testnet registry: CIS-8004 `12802,0`, CIS-8 `12801,0`.
- One sponsored transfer: 635 energy = €0.0127, ~6 s to finality. The fee in CCD moves with the exchange rate (4.41 CCD on 13 Nov, 4.24 CCD on 14 Nov), so always quote it from chain parameters (`quoteFee`).
- Message signing: `sha256(address ‖ 8 zero bytes ‖ text)` with the account's keys; account nonces start at 1. The SDK's signature check throws on an unknown credential or key index, so wrap it and fail closed.
- SDK value objects do not stringify to raw values: read `.microCcdAmount`, `.address`, `.value`.
- Where the x402 spec and the package differ, the package is what runs.

## Principles and how each applies here

Each principle below is a working rule for Tab, not a slogan. ("Huawei IPD" appeared twice in the source list; it is covered once.)

### 1. Systems Thinking (Meadows)
- Model Tab as stocks and flows: **outstanding credit** (stock), vouchers (inflow), settlements (outflow), the limit (balancing loop).
- Watch for the reinforcing loop that hurts: more credit → more calls → larger default. The cap and grace period are the brakes.
- Prefer high-leverage changes (rules, information flows — e.g. making delinquency public on-chain) over parameter tuning.

### 2. Ishikawa root-cause analysis
- For any bug that costs more than 30 minutes, draw the fishbone in `docs/` before fixing. Branches: **Spec** (x402 text), **SDK** (`@x402/concordium`, `@concordium/web-sdk`), **Chain** (finality, nonces, energy), **Our code**, **Environment** (testnet, faucet, RPC), **Assumptions**.
- Known hot spot: spec vs package drift on Concordium (`sponsor.address` vs `sponsor.account`).

### 3. Lean / TPS
- Build only what the demo and the judging criteria pull. No credit scoring, no dashboards beyond what the video needs.
- One piece at a time: finish a vertical slice (voucher → verify → settle) before widening.
- Stop the line: a red test on `main` is fixed before any new work.

### 4. Distributed Systems
- Assume retries, duplicates, reordering and partial failure. Every facilitator endpoint is idempotent.
- Vouchers are **cumulative and monotonic** (`seq`, `cumulativeAmount`), so the latest voucher supersedes all others and replays are harmless.
- The chain is the source of truth for settlements; the facilitator's store is a cache that must be rebuildable from chain + vouchers.
- A settlement is "done" only at finality, never at submission. `settlement_pending` is a real state.

### 5. A3
- One page per significant decision or problem, in `docs/a3-<topic>.md`: background, current condition, goal, root cause, countermeasures, plan, follow-up.
- Required A3s: voucher format (`a3-voucher-format.md`, done), settlement policy (`a3-settlement-policy.md`, done), eligibility check method.

### 6. Huawei IPD
- Stage gates with explicit go/no-go, matching the BRIEF schedule: **Concept** (18 Nov: unknowns verified) → **Plan** (22 Nov: skeleton + Checkpoint 1) → **Develop** (29 Nov: core paths) → **Verify** (5 Dec: failure tests, spec) → **Launch** (9 Dec).
- At each gate, check the kill criteria in BRIEF. Requirements come from the judging rubric and the x402 binding checklist, not from what is fun to build.

### 7. Chaos Engineering
- State a hypothesis, inject one fault, observe. Minimum set before feature freeze:
  - facilitator killed mid-settlement → no double charge, state recovers;
  - duplicate and out-of-order vouchers → accepted total unchanged;
  - voucher above limit, expired voucher, voucher from a revoked agent → refused;
  - RPC node unreachable → fails closed (no new credit).
- Run chaos on testnet or the local stack only.

### 8. Poka-Yoke
- Make the wrong thing impossible, not merely discouraged:
  - network id is a typed constant; mainnet signing code path does not exist in this repo;
  - amounts are integer atomic units in a branded type — no floats, no bare numbers;
  - the contract rejects `cumulativeAmount > limit` and non-increasing `seq`, regardless of what the facilitator does;
  - config is validated at startup; missing values crash early.

### 9. Theory of Constraints
- Name the current bottleneck in the daily note and work only on it. Cleared: owner identity check (D-001, 13 Nov); voucher format, minimum settlement and offline-agent rules (D-005, D-015, D-016, 14 Nov). Current constraint: **the `tab-ledger` contract** — the toolchain is not installed, and D-020 and D-022 both wait on it. Next expected: facilitator HTTP endpoints and durable state.
- Don't optimise UI or docs while the constraint is unresolved.

### 10. UNIX Philosophy
- Small parts with one job: contract (truth), facilitator (verify/settle), client (sign), demo (show). They talk over plain HTTP + JSON.
- Each part runs and tests on its own. Prefer text logs and JSON over custom formats.

### 11. Blast Radius Minimisation
- One tab = one agent × one seller, with its own limit. A compromised agent can lose at most that limit.
- The facilitator's sponsor key pays fees only and holds a small balance; it never holds user funds.
- Separate keys for sponsor, seller, agent, and deployer. Changes land in small PRs behind the smallest possible surface.

### 12. Ikigai
- Work at the intersection of: what Concordium uniquely enables (identity + disclosure), what the ecosystem needs (a missing x402 binding), what we can ship in three weeks, and what could outlive the hackathon (an upstream spec PR).
- If a task serves none of the four, drop it.

### 13. Multi-layered, cross-sectional Genchi Genbutsu
- Go and see at every layer before trusting a claim: **spec text → SDK source → testnet transaction → explorer**. Docs and marketing pages are leads, not facts.
- Cross-section: trace one real payment through all layers end to end and keep the transcript in `docs/`.
- Re-check the live registry (via the agent-registry MCP) rather than quoting old numbers.

### 14. Dragonwell / AJDK ethos
- Stay compatible with upstream and contribute back: follow the x402 spec and `@x402/concordium` interfaces exactly (`SchemeNetworkClient` / `Server` / `Facilitator`); no private forks of core.
- Where upstream is wrong or missing, patch minimally, document the diff, and open an issue or PR. Production-hardening beats novelty.

### 15. Samsung TRIZ
- State contradictions explicitly and resolve them instead of compromising:
  - *credit without collateral* vs *seller safety* → resolve with identity-backed recourse;
  - *privacy* vs *accountability* → pseudonymous by default, disclosure only by court order;
  - *many payments* vs *few transactions* → separation in time (vouchers now, settlement later).
- When stuck, ask which TRIZ principle fits (segmentation, prior action, intermediary) before adding complexity.

### 16. Omotenashi
- Anticipate the next person's need. Error responses say what went wrong and what to do (`tab_exhausted` includes the amount due and how to settle).
- A new developer can run the demo with one command from the README. Judges get a video under 3 minutes and explorer links that open to the right transaction.

### 17. 5S
- **Sort:** delete dead code and unused deps. **Set in order:** files live where the layout table says. **Shine:** lint and format on every commit. **Standardise:** one script per task (`build`, `test`, `deploy:testnet`, `demo`). **Sustain:** a 5-minute tidy at the end of each session.

### 18. Kaizen
- End each session with one line in `docs/kaizen.md`: what slowed us down, and one small fix. Apply the fix next session.
- Repeated debt items get promoted to a rule in this file.

## Definition of done (per change)
1. Tests pass locally; new behaviour has a test, including one failure case.
2. `CHANGELOG.md` updated under *Unreleased*.
3. New assumptions or shortcuts logged in `ENGINEERING_DEBT.md`.
4. For on-chain changes: testnet transaction hash recorded in the PR or `docs/`.

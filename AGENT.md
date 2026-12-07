# Tab — AGENT

Operating guide for any AI agent (or human) working in this repo. Read `BRIEF.md` first. This file says *how* we work; BRIEF says *what* we build.

## Ground rules
- **Testnet only.** Never sign or send a mainnet transaction. Mainnet is read-only (registry lookups).
- **Never commit keys.** Wallet exports (`*.export`), seeds and `.env` stay out of git.
- **Report honestly.** If a test fails or a step was skipped, say so with the output.
- **Record as you go.** Every user-visible change → `CHANGELOG.md`. Every shortcut or unverified assumption → `ENGINEERING_DEBT.md`.
- **Ask before** anything outward-facing: upstream PRs, public deploys, posting in hackathon channels.
- **Never let a build starve the machine.** The dev VM has 3.7 GiB RAM and 12 cores. Use prebuilt tool binaries where they exist; run Rust builds through `contracts/tab-ledger/ledger.sh` (memory-fenced, 2 jobs). Two sessions were lost on 16 Nov to an unfenced `cargo install` (`docs/ishikawa-2026-11-16-session-freeze.md`).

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
| Run the facilitator service (testnet) | `cd facilitator && TAB_LEDGER=<0.2.0 ledger> TAB_OPERATOR_KEY=../spikes/.secrets/deployer.account.json TAB_SPONSOR_KEY=../spikes/.secrets/sponsor.account.json TAB_SELLER_KEYS=./sellers.json npm start` (listens on 127.0.0.1:4020; env vars in `src/main.ts`; `docs/runbook.md`) |
| Hash a seller API key for `TAB_SELLER_KEYS` | `cd facilitator && node src/main.ts --hash-key <key>` |
| Registry probe, read-only | `cd spikes && node d026_testnet.mjs --token <id> --probe` |
| Deploy ledger 0.2.0 and trace the service on testnet (registry, seller key, settle, delinquency by token, late payment) | `cd spikes && node d026_testnet.mjs --token <id>` (about 4 min; prints a RESULT line) |
| Trace the 0.1.0 service (evidence for 22 Nov) | `cd spikes && node d024_service_testnet.mjs` at commit `3fe68b3` |
| D-013 probe (on or after 1 Dec) | `cd spikes && node d013_lapsed_probe.mjs --send` |
| Agent client tests | `cd packages/client && npm test` |
| Demo end to end, offline (agent → seller → facilitator) | `cd demo && npm test` |
| CI (every push and PR) | `.github/workflows/ci.yml`: Node suites, audit, contract tests, release checksums; live testnet reads informational |
| Explorer: test, build, deploy (Vercel, read only) | `cd explorer && npm test`; `npx vercel build --prod && npx vercel deploy --prebuilt --prod` (`explorer/README.md`) |
| Demo on testnet | `demo/README.md` |
| Register the demo agent in CIS-8004 testnet | `cd spikes && node register_agent.mjs` (read-only), `--send` to register |
| Run all facilitator tests (unit + live testnet) | `cd facilitator && npm test` |
| Unit tests only (offline) | `cd facilitator && npm run test:unit` |
| Make a funded testnet account | see `spikes/README.md` |
| Trace one tab end to end on testnet (sends one transfer) | `cd spikes && node d005_d015_d016_trace.mjs` (`--dry` to skip the transfer) |
| Build the contract | `contracts/tab-ledger/ledger.sh build` → `concordium-out/module.wasm.v1` |
| Verifiable build of the contract (Docker) | `contracts/tab-ledger/ledger.sh verifiable` → module + source `.tar`, then `verify-build`. Needs `rustup toolchain install 1.85.1 --target wasm32v1-none` |
| Contract tests (local test chain, real-key fixture vouchers) | `contracts/tab-ledger/ledger.sh test` (about 2 min the first time) |
| Deploy the contract and trace a tab, settlement and delinquency on testnet | `cd spikes && node d020_ledger_testnet.mjs` (`--ledger 13057,0` to reuse an instance) |
| Re-sign the fixture vouchers (after a voucher format change) | `cd spikes && node sign_fixture_voucher.mjs` |

TypeScript runs directly on Node ≥ 22.18; there is no build step. Node only strips types, so TypeScript parameter properties (`constructor(private x)`) and `enum` fail at load time: declare fields explicitly.

### Contract toolchain
Install `cargo-concordium` from its release binary, never with `cargo install` (that compiles ~300 crates and froze this VM twice):
```bash
gh release download releases/cargo-concordium/5.0.0 -R Concordium/concordium-smart-contract-tools -p cargo-concordium-x86_64-unknown-linux-gnu
sha256sum cargo-concordium-x86_64-unknown-linux-gnu   # 2c35679ba33023a838feaca05d41e6fce8dcb6d7ca48ed7c60a283f832fa94ab
install -m 755 cargo-concordium-x86_64-unknown-linux-gnu ~/.cargo/bin/cargo-concordium
rustup target add wasm32v1-none
```
`contracts/.cargo/config.toml` caps cargo at 2 jobs. Arguments after `--` in `cargo concordium test` go to `cargo build`, not to the test binary (`--nocapture` there fails the build).

Verifiable builds (25 Nov): `cargo concordium build --verifiable` runs `cargo +<host rustc version>` inside `concordium/verifiable-sc-wasm32v1:1`, which ships Rust 1.85.1 without the `wasm32v1-none` target, so the container downloads the target at build time. `ledger.sh verifiable` sets `RUSTUP_TOOLCHAIN=1.85.1`. Do not pin 1.85.1 in a `rust-toolchain.toml`: the test chain crates need Rust ≥ 1.88. Behind a TLS-intercepting proxy the container needs the proxy's CA (a `docker run` wrapper passed as `CARGO_CONCORDIUM_CONTAINER_RUNTIME`); it changes nothing in the recorded build.

## Verified facts (13–14 Nov 2026 — re-check before relying on them)
- `@concordium/web-sdk` 12.0.2, `@x402/concordium` 2.31.0, protocol 10.
- Testnet registry: CIS-8004 `12802,0`, CIS-8 `12801,0`.
- One sponsored transfer: 635 energy = €0.0127, ~6 s to finality. The fee in CCD moves with the exchange rate (4.41 CCD on 13 Nov, 4.24 CCD on 14 Nov), so always quote it from chain parameters (`quoteFee`).
- Message signing: `sha256(address ‖ 8 zero bytes ‖ text)` with the account's keys; account nonces start at 1. The SDK's signature check throws on an unknown credential or key index, so wrap it and fail closed.
- SDK value objects do not stringify to raw values: read `.microCcdAmount`, `.address`, `.value`.
- Where the x402 spec and the package differ, the package is what runs.
- `spikes/` and `facilitator/` each have their own copy of `@concordium/web-sdk`, and the SDK refuses value objects made by the other copy (`Unsupported account identifier`). In spikes, build SDK objects for the spikes client only; call product code with strings.

## Verified facts (17 Nov 2026)
- `cargo-concordium` 5.0.0, `concordium-std` 11.0.0, `concordium-smart-contract-testing` 5.0.0, Rust 1.99.1, target `wasm32v1-none`.
- Testnet `tab-ledger`: module `ee1907a4…ab84ad`, instance **`13057,0`**, owner `deployer`. A plain local rebuild reproduces the module hash.
- `check_account_signature` in a contract accepts the `signMessage` framing, so the contract and `voucher.ts` verify the same voucher bytes.
- Fees (€0.00002 per energy): `recordVoucher` 1,521 energy = €0.0304; `openTab` €0.0242; `recordSettlement` €0.0226; `markDelinquent` €0.0222; module deploy €1.14. A refused call costs ~420 energy, a signature check ~790.
- Contracts read time as block time. To test anything time-gated on testnet, wait on the finalized block's `blockSlotTime`, not the local clock.

## Verified facts (27 Nov 2026, read over HTTPS: `docs/genchi-2026-11-27.md`)
- CIS-8004 testnet `12802,0`, module `0e574737…a7d3eb`, contract name `CIS-8004`. `agentOf(TokenIdU64)` returns `Option<{ owner_account, agent_wallet: Option<AccountAddress>, status: Active | Revoked, … }>`; an unknown token is `None`. Token ids are a u8 length 8 plus u64 little-endian.
- Testnet registry: 1,546 agents, 287 revoked; 85% name the owner as wallet, 2.6% a separate account. One owner holds 247 agents.
- CCDScan GraphQL is at `https://api-ccdscan.testnet.concordium.com/api/graphql` and decodes contract events with the module's embedded event schema (ours had none until 0.2.0).
- `@concordium/web-sdk` 12.0.3 and 12.1.0 still return the wrong hash for V1 transactions; `@x402/concordium` 2.32.0 is byte-identical to 2.31.0.
- Testnet identity providers: 0 Concordium testnet IP, 3 Digital Trust Solutions TestNet, 5 Dataspike.
- Identity disclosure is started by an investigating Authority under court orders, needs 2 of 3 Privacy Guardians, and is reserved for exceptional cases of malpractice.
- Cloud sessions behind the agent proxy get HTTPS on 443 only: no gRPC, so no `ConcordiumGRPCNodeClient`. Use CCDScan, wallet-proxy and the registry service to read, and run anything that sends from a machine with gRPC.

## Verified facts (7 Dec 2026: `docs/genchi-2026-12-07.md`)
- Testnet `tab-ledger` 0.2.0: module `d70ddca7…cafeb7` (verifiable release), instance **`13275,0`**, owner `deployer` `3UWPNsvU…`. Registry tokens: **1939** (owner `3GNZXf…`, agentWallet `agent` `4kFxti…`) and 1937 (agent is owner).
- The chain does not stop an account whose credentials have all expired from sending (three finalized examples, including the testnet faucet). The settle-by gate is Tab's own rule.
- The cloud session reaches testnet gRPC only through a Vercel Sandbox (`@vercel/sandbox`; give it a proxy-aware `fetch`) or a Vercel function. The GitHub Actions secrets API is blocked by the session proxy. The public node answers HTTP 429 to fast block walks.
- The 7 Dec keys exist only in the session's scratchpad, the sandbox (stopped) and the Vercel project's sensitive env vars (`TAB_DEMO_*`). Testnet only.

## Verified facts (29 Nov 2026, live through the explorer: `docs/genchi-2026-11-29.md`)
- Vercel functions reach `grpc.testnet.concordium.com:20000`; the cloud session's proxy does not. A read-only check that needs gRPC can run as an explorer route.
- `agentOf`'s return fields in byte order: `token_id, owner_account, agent_uri, metadata_hash, external_reference, agent_wallet, status, registered_at, revoked_at, revocation_reason, on_chain_metadata`. CCDScan's schema display sorts fields by name; never take byte order from it.
- A sponsored PLT transfer costs 783–787 energy on testnet; unsponsored 649–653. Our sponsored CCD settlement: 635.
- Explorer: https://tab-explorer-iota.vercel.app, Vercel project `tab-explorer`, team `kod-kenyalangs-projects`, Node 22.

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
  - the contract rejects `cumulativeAmount > limit` and non-increasing `seq`, regardless of what the facilitator does (built 17 Nov);
  - the contract refuses delinquency before due date + grace, or with nothing outstanding, and a settlement record above what the agent signed for;
  - config is validated at startup; missing values crash early. The facilitator checks `viewLedger` (owner, network, registry) before serving, and will not bind a non-loopback address without seller keys;
  - every byte layout we encode by hand is pinned to the contract's own serialization in a fixture both test suites read (`facilitator/test/fixtures.ledger-encoding.json`), and every precomputed hash to a value the chain reported (kaizen 21–22 Nov);
  - the owner whose identity backs a tab is read from the registry, never taken from the request.

### 9. Theory of Constraints
- Name the current bottleneck in the daily note and work only on it. Cleared: owner identity check (D-001, 13 Nov); voucher format, minimum settlement and offline-agent rules (D-005, D-015, D-016, 14 Nov); the `tab-ledger` contract with on-chain voucher check and delinquency (D-020, contract half of D-022, 17 Nov). Cleared 22 Nov: the facilitator as a running service (D-022, D-024). Built 25 Nov, offline: the registry check and ledger 0.2.0 (D-026). Cleared 7 Dec: the 0.2.0 write path on testnet (D-032), a separate agent wallet (D-017) and D-013. Current constraint: **submission** (video, write-up); after it, a public always-on facilitator (D-040).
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

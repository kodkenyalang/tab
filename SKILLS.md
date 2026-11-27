# Tab — SKILLS

What to reach for, and when. Three parts: Claude Code skills, MCP tools, and the knowledge the team must have.

## 1. Claude Code skills (invoke with `/<name>`)

| When | Skill | Notes |
|---|---|---|
| Any x402 work — 402 flow, facilitator, payment headers | `x402` | Written for EVM/Solana; use for protocol shape, then follow `@x402/concordium` for chain details. |
| Agent Registry, CIS-8004, badge, registering the demo agents, Concordium contract build/deploy | `build-veto` | Written for the Veto project; reuse its registry and toolchain sections only. |
| Checking an idea change against the market | `validate-idea`, `competitive-landscape` | Run before any scope change. |
| Before each stage gate | `review-and-iterate`, `code-review` | Code quality and correctness. |
| Before submission, and after any key-handling change | `cso`, `security-review` | Secrets, dependencies, signing paths. |
| Honest critique before recording the video | `roast-my-product`, `product-review` | |
| Demo seller UI (if any) | `frontend-design-guidelines`, `design-taste`, `number-formatting` | Keep UI minimal; amounts must be formatted correctly. |
| Hosting the facilitator and demo | `vercel:deploy`, `vercel:env` | Ask before public deploys. |
| Calling Claude from the demo agent | `claude-api` | |
| Submission package | `submit-to-hackathon`, `create-pitch-deck`, `marketing-video` | Solana-flavoured; adapt wording to Encode/Concordium. |
| Lessons across sessions | `learn` | Pair with `docs/kaizen.md`. |

Skills written for Solana (`solana-dev`, `scaffold-project`, `build-defi-protocol`, etc.) do **not** apply to Concordium contracts.

## 2. MCP tools — Concordium Agent Registry

Server: `concordium-agent-registry` (hosted twin: `https://agent-registry-mcp.concordium.com/mcp`).

| Need | Tool |
|---|---|
| Confirm contracts and network before anything else | `contract_info`, `network_status` |
| Is this agent eligible for a tab? | `agent_of`, `is_active`, `check_badge`, `verify_agent_card` |
| Which wallet pays? | `get_agent_wallet` |
| Register the demo agents (testnet) | `build_agent_card`, `build_register`, `build_set_agent_wallet` |
| Demo the "revoked agent loses credit" path | `build_revoke` |
| See what others are shipping | `recent_registrations`, `search_agents`, `list_agents` |

The `build_*` tools only build transactions; signing happens in the wallet. Always pass `network: "testnet"` for writes.

## 3. Knowledge the team needs

| Area | Must know | Source |
|---|---|---|
| x402 v2 | `PAYMENT-REQUIRED` / `PAYMENT-SIGNATURE` / `PAYMENT-RESPONSE`; facilitator `/verify`, `/settle`, `/supported`; `batch-settlement` and its 7 binding requirements | `x402-foundation/x402` → `specs/` |
| Concordium x402 | Sponsored V1 transactions, `extra.feePayer`, CAIP-2 ids, CCD (6 decimals) and PLT by symbol. Fee per transfer €0.0127; signed transfers expire within 600 s | `@x402/concordium` 2.31.0 source (trust it over the spec text), `docs/genchi-2026-11-13-d001-d002.md` |
| Vouchers and settlement rules | Signed text, verification order, minimum settlement, grace period | `docs/a3-voucher-format.md`, `docs/a3-settlement-policy.md` |
| Test accounts | Scripted identity + account creation and faucet on testnet | `spikes/README.md` |
| Concordium contracts | Rust + `concordium-std` 11, `cargo concordium build/test` (5.0.0, target `wasm32v1-none`), `check_account_signature`, block time as the contract's clock. We deploy with `@concordium/web-sdk` from a script, not `concordium-client` | `contracts/tab-ledger`, `spikes/d020_ledger_testnet.mjs`, AGENT.md "Contract toolchain" |
| Concordium identity | Identity providers, account credentials, ZK attribute proofs, disclosure process (2-of-3 Privacy Guardians, court order) | Concordium identity docs |
| Reading testnet without gRPC | CCDScan GraphQL (`/api/graphql`: contracts, decoded events, module schemas, transactions), wallet-proxy (`/v0/accBalance`, `/v0/accNonce`, `/v1/ip_info`, faucet), registry service (`/mcp` tools, `/v1/*` REST), registry indexer (`/agents`, `/status`) | `docs/genchi-2026-11-27.md` |
| Agent Registry | CIS-8004 state and entrypoints, badge extension, card hash check. `agentOf(TokenIdU64)` on contract `CIS-8004` returns owner, wallet and status; a badge is the Base58Check CIS-2 token address (`tokenAddressFromBase58`) | docs.concordium.com technical-reference/agent-registry; `facilitator/src/registry.ts`; `docs/a3-eligibility.md` |
| A2A v1.0 | AgentCard fields, extensions mechanism | a2a-protocol.org spec |
| Distributed-systems basics | Idempotency, monotonic counters, finality vs submission, write-ahead of a transaction hash | AGENT.md §4, `facilitator/src/service.ts` |
| Node built-ins | `node:sqlite` (`DatabaseSync`, experimental in Node 22, no dependency), `node:http`, `node:test`. Type stripping refuses TypeScript parameter properties and enums | `facilitator/src/store.ts` |

## 4. Gaps to close first
1. ~~Reading an account's identity credential from chain (D-001)~~ — done 13 Nov; see `facilitator/src/eligibility.ts`.
2. ~~Running the upstream Concordium `exact` flow on testnet (D-002)~~ — done 13 Nov; see `spikes/d002_exact.mjs`.
3. ~~Signing and verifying an arbitrary message with a Concordium account key (D-005)~~ — done 14 Nov; see `facilitator/src/voucher.ts`.
4. ~~Rust contract testing with `concordium-smart-contract-testing`~~ — done 17 Nov; install `cargo-concordium` from its release binary (AGENT.md).
5. ~~Verifying an account signature inside a contract (D-020)~~ — done 17 Nov; see `contracts/tab-ledger/src/lib.rs`.
6. ~~Running the facilitator as an HTTP service with durable state (D-022)~~: done 21 Nov; see `facilitator/src/service.ts` and `docs/genchi-2026-11-22-d024-skeleton.md`.
7. ~~Reading the agent's owner and Active status from the CIS-8004 registry, and putting the token id on the ledger (D-026)~~: built 25 Nov, straight from the contract with its embedded schema (`facilitator/src/registry.ts`); testnet run pending (D-032).
8. Running a verifiable contract build: `contracts/tab-ledger/ledger.sh verifiable` (AGENT.md "Contract toolchain").

Workshops in the hackathon programme cover registry (Workshop 2) and x402 (Workshop 3) — attend or watch both before 19 Nov.

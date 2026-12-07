# Changelog

All notable changes to Tab are recorded here. Format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versions follow [Semantic Versioning](https://semver.org/).

Sections: **Added**, **Changed**, **Fixed**, **Removed**, **Security**. Include the testnet transaction hash for any on-chain change.

## [Unreleased]

### 7 Dec 2026: the write path on testnet, a separate agent wallet, D-013 answered, live demo on Vercel
#### Added
- **Testnet deployment of `tab-ledger` 0.2.0** (D-032): the verifiable module `d70ddca7…` (tx `40b2fda376750c6d490a3a7e8eeae279a3a4e260ee96de35c8097bd70a428294`) and ledger **`13275,0`** for registry `12802,0` (tx `165369465cc51ecddab53df6bafbb6cf338a735dd4aad151fed532ad54bce656`). `spikes/d026_testnet.mjs` passed 17 of 17 checks twice, with tokens 1937 and 1939. Key transactions: settlement `92096bb14de4c62e42f2c69c39f1b9b88a67d9d1cdce32bb73954a5475caf15a`, default `2bae9687e00b6b920e2e9c63de9d2dff69a62e0f0e6c1792b55a8434c5086ebc`, late settlement `a5ddb2ab3d48297fa2188bd8693eed014867c5b2d09925fb3bcadf4e722f1759`. Evidence: `docs/genchi-2026-12-07.md`.
- **Agent with its own account** (D-017): token 1939 owned by a separate `owner` identity, with its `agentWallet` set to the agent (tx `d1a154015c589e29cb5531a795f36151bc7342e599bafe511b93ad9fab11dcf1`). New spike `spikes/set_agent_wallet.mjs` checks the registry's 162-byte canonical message before the agent signs it.
- **`spikes/d013_chain_scan.mjs`** (read-only, D-013): finds finalized transactions from accounts whose credentials had all expired. Result: the chain does not stop them, so Tab's settle-by gate is the stricter rule.
- **Live demo on Vercel**: `POST /api/demo` on https://tab-explorer-iota.vercel.app runs one tab on testnet in about 20 s. It wires the facilitator, demo seller and demo agent in-process: a 402, a signed open, 25 vouchers, one sponsored settlement (live run: `6d3fb3ef60c55fb6b503dda87d00b736c2c61adb3a3f9929f66f29c161f0f450`). Guards: one run at a time, a one-minute cooldown, a low-balance refusal. 4 new explorer tests.
- Explorer page: "Run a live tab" and a table of the 7 Dec testnet evidence with CCDScan links; default ledger `13275,0` and token 1939.
- `docs/submission.md`: hackathon submission answers and the presentation deck outline.

#### Changed
- `spikes/mk_account.mjs` is idempotent: an account that already exists for the seed is found, not re-created, and `--fund` tops up from the faucet.
- ENGINEERING_DEBT: closed D-032, D-013 and D-017; narrowed D-040 to the long-running facilitator; opened D-045 (demo keys on Vercel).

### 30 Nov 2026: review fixes, CI
#### Security
- **Signed opens (D-041).** `POST /tabs` needs the agent's signature over the open terms (`x402-tab-open/1`) and an `openKey`; refusals `open_not_signed`, `open_authorization_expired`. Before, anyone could open tabs in an agent's name and exhaust its owner's credit cap. `TabClient` signs (it reads network and ledger from `GET /supported`). Breaking for callers of `POST /tabs` that do not use the client.
- **Webhook SSRF closed (D-042).** https to public hosts only, resolved addresses checked at connect time; loopback only with `TAB_ALLOW_LOOPBACK_WEBHOOKS=1`.
- `uuid` overridden to 11.1.1 (npm audit: 0 vulnerabilities).

#### Fixed
- Per-client rate limit behind a reverse proxy (`TAB_TRUST_PROXY=1`, D-043).

#### Added
- CI: `.github/workflows/ci.yml` (D-044). First run green on all jobs; on GitHub's runners the 11 live testnet tests run against the node instead of skipping (174 tests, none skipped). Actions on v5 (Node 20 actions are deprecated).

Tests: facilitator 163 unit (was 157), client 6, demo 6, explorer 3, contract 20.

### 29 Nov 2026: explorer on Vercel, the chain checks the registry, remaining debt
#### Added
- **`explorer/`, deployed to Vercel: https://tab-explorer-iota.vercel.app.** Read-only, testnet, no keys. Functions bundle the facilitator's own modules: `/api/status`, `/api/ledger` (every tab on a ledger rebuilt from its events), `/api/tab` (`viewTab`), `/api/agent` (the registry check, live; `raw=1` adds the contract's bytes), `/api/registry-schema`. 3 tests (CCDScan live). Vercel reaches the node over gRPC, which made it the instrument for `docs/genchi-2026-11-29.md`.
- **D-031: `openTab` checks the registry on chain.** `tab-ledger` reads `agentOf` itself and refuses an unknown, revoked, re-owned or unbound agent (5 new errors). Layout from the registry module's embedded schema read live; parser tested on the live bytes. `contracts/mock-registry`: a stand-in CIS-8004 for the local test chain. 20 contract tests. Verifiable release `d70ddca7c39474baabd3d6467afe2376dc152281cc85f6d83d17249fb8cafeb7` (supersedes `9d8007a6…`).
- **D-033:** `POST /tabs/:id/resolve`, operator only (`TAB_ADMIN_KEY_SHA256`): resolves a held tab with a transaction checked on chain (`ChainReader.transaction`).
- **D-023:** `SPONSORED_PLT_TRANSFER_ENERGY = 800` (measured 783–787 on testnet), euro-pegged tokens priced from chain parameters, `TAB_ASSETS=CCD,EURQ:eur:6`.
- `decodeLedgerEvent` (0.1.0 and 0.2.0) and `decodeViewTabV1`, pinned to the 15 real events of ledger `13057,0` and to the contract's own 0.2.0 bytes.
- Tests: release error names equal the contract's error enum; product code never imports `spikes/` and every spike parses (D-019); live `agentOf` bytes through the production decode path.

#### Changed
- **D-036:** voucher reservations persist in SQLite (`inflight`), surviving restarts.
- **D-034:** rate limits persist in SQLite (`hits`); seller keys reload when the key file changes.
- Ledger client: execution energy 60,000 (the `openTab` registry call); 23 error names.
- `ChainReader.feeQuote(asset)`.

#### Verified live (read only, through the deployed explorer)
- `GrpcRegistry` on testnet for active, revoked, separate-wallet, no-wallet and unknown tokens: every answer matched the registry service. D-032's read half.

Tests: facilitator 157 unit (was 141), contract 20 (was 18), client 5, demo 6, explorer 3.

### 27 Nov 2026: genchi genbutsu, demo, binding draft
Genchi over HTTPS (this session had no gRPC): CCDScan GraphQL, the hosted registry service and indexer, wallet-proxy, npm tarballs, the x402 spec repo and Concordium's docs. Record: `docs/genchi-2026-11-27.md`.

#### Added
- `demo/seller` (`TabSeller`: the x402 resource-server half for `batch-settlement`; `GET /quote` demo API) and `demo/agent` (`runAgent`). `demo/test/e2e.test.ts`: agent → seller → facilitator over HTTP with seller keys on: 300 calls and one transfer for exactly their total; a failed call costs nothing; 10 parallel calls are 10 prices; revoked and ineligible agents get no tab; a forged header never reaches the handler. 6 tests.
- `spec/scheme_batch_settlement_concordium.md`: draft binding covering the seven required items (commitment format, verification rules, storage, double-spend prevention, expiry, redemption, trust model), with error codes and what is not supported.
- `spikes/register_agent.mjs`: registers the demo agent in CIS-8004 testnet with the parameter from the registry's own builder (none of our accounts owned a token).
- `facilitator/test/fixtures.registry.testnet.json` and four tests pinning the decoder to the schema embedded in the live CIS-8004 module (rendered back identically through the SDK), to live records, and to a live `Registered` event's token-id bytes.
- `facilitator/test/release.unit.test.ts`: the committed ledger release matches `SHA256SUMS` and embeds the event schema and every entrypoint the facilitator calls.
- Chaos tests: the node unreachable on every path (fails closed, nothing written); a settlement in flight across a node outage is never reopened.

#### Changed
- **x402 lifecycle (breaking for sellers).** `POST /verify` checks a voucher and stores nothing; `POST /settle` with a `batch-settlement` payload stores it and returns the commitment id `<ledger>/<tab>/<seq>` as `transaction`; `cancel: true` releases a voucher whose request failed. Redemption moved to `POST /tabs/:id/settle` (`POST /settle` with `tabId` still works). The charged amount must equal the voucher's price (`dynamic_pricing_unsupported`, D-037).
- **Reservations (D-039):** a voucher checked by `/verify` is reserved for its request for 120 s. New refusals `voucher_pending`, `voucher_already_used`; out-of-order requests are accepted where a full price separates neighbours.
- **Ledger 0.2.0 declares its event type** (D-038); new verifiable release, module `9d8007a6608e2ec06c8fff7ac0ec8e5878cc20df89f9d066fae03469f1667a8e`.
- `packages/client`: x402 v2 `PaymentPayload` shape (`accepted`, no top-level `scheme`/`network`); concurrent `voucher()` calls take distinct `seq`s; `settle()` uses `POST /tabs/:id/settle`.
- `spikes/d026_testnet.mjs`: each paid call is `/verify` then `/settle`. `spikes/d013_lapsed_probe.mjs` refuses to send without funds.
- Disclosure wording in `BRIEF.md`, `README.md`, `docs/limitations.md`: disclosure is started by an investigating Authority under court orders and reserved for exceptional cases of malpractice; a seller cannot start it.

#### Fixed
- Explorers could not decode the ledger's events (D-038).
- Double spend across concurrent requests (D-039), and the client's same-`seq` race.

#### Testnet actions
- Funded the `lapsed` test account from the faucet (20,000 CCD, tx `4300c7f64b6daa4c6e2c06b2a5c9a305b383d201baea715a95898316e735adb6`) so D-013 tests the credential, not the balance.

### 25–26 Nov 2026 (not yet run on testnet: D-032)
#### Added
- **Agent Registry check (D-026, D-009).** `facilitator/src/registry.ts`: reads the agent's CIS-8004 record (`agentOf`) straight from the registry contract over gRPC, decoded with the schema embedded in the registry's module; no hosted MCP or indexer. `POST /tabs` takes `agentTokenId` or `agentBadge` (Base58Check token address). The agent must be Active and the signing account must be its owner or `agentWallet`. The owner whose identity is checked is the registry owner. New refusals: `agent_not_registered`, `agent_revoked`, `agent_not_bound`, `owner_mismatch`, `registry_unavailable`. Each voucher re-checks the registry (60 s cache), so a revoked agent loses credit.
- **`tab-ledger` 0.2.0.** Init takes the registry address. `openTab` takes the agent token id and the owner; both are stored per tab and logged in `TabOpened` and `AgentDelinquent`. A per-agent record (`viewAgent`: tabs opened, delinquencies, unpaid delinquent debt, last delinquent tab), reduced by a late `recordSettlement`. `viewLedger` returns owner, network and registry. 18 contract tests (5 new), one of them a byte-for-byte pin of every parameter and view shared with the TypeScript tests (`facilitator/test/fixtures.ledger-encoding.json`).
- Verifiable build (D-027): `ledger.sh verifiable`, release in `contracts/releases/tab-ledger-0.2.0` (module `0fc9eecd…d79a31c`, "Source and module match"). Not deployed yet.
- Unpaid delinquency on the ledger refuses new tabs for that agent token (`agent_delinquent`).
- **Late payment.** A delinquent tab can be paid in full; after finality the tab is `recording` until `recordSettlement` is on the ledger, which clears the agent's unpaid record. Idempotent and retried by the scheduler.
- **Exposure cap per owner identity (D-012):** `maxOwnerExposure` (default 3,000 CCD, `TAB_MAX_OWNER_EXPOSURE`), refusal `owner_exposure_exceeded`.
- **Push channel (D-022):** `notifyUrl` at open; each settlement request is POSTed as a `tab_due` event (`facilitator/src/notify.ts`). A new signed voucher after the due date now counts as contact (`agent_seen`).
- **Seller authentication and rate limits (D-029):** `TAB_SELLER_KEYS` (hashed keys bound to a `payTo`), `/verify` and `/tabs/:id/record` need the tab's own seller key; `POST /tabs` only for configured sellers and rate-limited per agent and per client (429, `Retry-After`). `node src/main.ts --hash-key <key>`.
- **Nonce check (D-030):** a settlement whose hash the node never saw is reopened only if the agent's nonce shows it was never sent; otherwise the tab is `held` for review (`docs/runbook.md`).
- **Rollover (D-028):** `rolloverFrom` + agent-chosen `tabId` + carry voucher moves a small due debt into a new tab; old tab `rolled_over`; undone if the new tab never opens.
- **`packages/client`** (BRIEF deliverable 3): `TabClient` (open, sign vouchers, sync, settle, rollover) and `tabFetch`, which pays an x402 402 offering `batch-settlement` with a voucher (`PAYMENT-SIGNATURE`). 5 tests against a real facilitator on fakes; every voucher is checked by the facilitator's own verifier.
- `spikes/d026_testnet.mjs` (registry probe, ledger 0.2.0 deploy and trace, read-only first, timeouts on every wait, RESULT line) and `spikes/d013_lapsed_probe.mjs` (D-013, for 1 Dec).
- Docs: `docs/a3-eligibility.md` (the A3 AGENT.md required), A3 settlement policy Part 4, `docs/limitations.md` (write-up text, including the disclosure flow for D-006), `docs/runbook.md`, `docs/upstream-issues.md` (D-018 drafts, not filed).
- Tests: facilitator 126 unit (was 94), contract 18 (was 13), client 5.

#### Changed
- **Breaking:** the facilitator needs a tab-ledger 0.2.0 instance (checked at startup with `viewLedger`: owner, network, registry) and a registry token in every `POST /tabs`. The 0.1.0 ledger `13057,0` and databases from before 25 Nov do not work with it; `spikes/d020_*` and `d024_*` are kept as evidence for commit `3fe68b3`.
- The settlement write-ahead hook also records the transfer's nonce.
- `GET /tabs/:id` adds `agentToken`, `owner`, `carried`, `rolledInto`; new statuses `rolled_over`, `held`, `recording`.

#### Fixed
- When the node reported a different transaction hash than the precomputed one, the second write-ahead call threw "settlement still pending" in the dunning state, so the node's hash was never stored (the D-030 fallback could not work). The stale pending hash is now cleared first.

### Added (13–22 Nov)
- `contracts/tab-ledger`: Rust contract (`concordium-std` 11). `openTab` (owner only, one tab per id, due date and grace period), `recordVoucher` (anyone may deliver; the agent's signature is checked on chain against the agent account's keys, and the limit, order and expiry are enforced), `recordSettlement` (owner only, capped at the voucher total recorded on chain), `markDelinquent` (owner only, refused before due date + grace or with nothing outstanding; freezes the tab), `viewTab` (D-020, D-022).
- 13 contract tests on a local test chain, using vouchers signed with the real testnet agent key. `contracts/tab-ledger/ledger.sh build|test` runs them in a memory fence.
- Testnet deployment: module `ee1907a4342ff226dad4432a528f98a317fbca3307f91714709d31c0e1ab84ad`, ledger `13057,0`. Vouchers recorded (tx `325c2120…33597e`, `44f1baff…e9a8e8`), settlement recorded (tx `80943cc5…3334b6`), delinquency recorded (tx `305899c5…c5a98a`); 17 fault dry runs refused as expected.
- `spikes/d020_ledger_testnet.mjs` (deploy and trace on testnet), `spikes/sign_fixture_voucher.mjs` (writes the long-lived fixture vouchers).
- `docs/genchi-2026-11-17-d020-d022.md` (evidence, fees per entrypoint), `docs/ishikawa-2026-11-16-session-freeze.md` (why two sessions froze, and the fix).
- `contracts/.cargo/config.toml`: cargo capped at 2 jobs.
- `facilitator/src/voucher.ts`: voucher format `x402-tab-voucher/1`, signing, wire encoding and verification against the agent's keys on chain (D-005). Replays, duplicates and out-of-order vouchers cannot change the total.
- `facilitator/src/settlement.ts`: fee quote and minimum settlement from live chain parameters; carry-forward, closing and dust rules; a tab limit below the minimum is refused at open (D-015).
- `facilitator/src/dunning.ts`: grace period and settlement-request schedule before delinquency; records whether a delinquent agent was unreachable or unresponsive (D-016).
- `facilitator/src/amount.ts`: branded integer amount type. `chain.ts`: `fetchAccountKeys`, `fetchFeeRates`.
- 52 new tests (65 in total: 54 unit, 11 live on testnet). `npm run test:unit` now runs every unit test file.
- `spikes/d005_d015_d016_trace.mjs`: one tab traced end to end on testnet. 300 vouchers signed with the real agent key, settled by one sponsored transfer, tx `1d3b75acc10245dc0aed7ead130df85ecca9b537ef9053b1b5ae4f15e2d5ec10`.
- `docs/a3-voucher-format.md`, `docs/a3-settlement-policy.md`, `docs/genchi-2026-11-14-d005-d015-d016.md`, `docs/kaizen.md`.
- `README.md`: problem, design, six Mermaid diagrams (context, components, trust boundaries, sequence, tab lifecycle, eligibility), status of what is built versus planned, roadmap and risks.

### Changed (13–22 Nov)
- **Voucher format `x402-tab-voucher/2`** (breaking): adds a `ledger:<index>,<subindex>` line, so a voucher verifies on one ledger instance only. New refusal `wrong_ledger`. `/1` vouchers are refused. Fixture vouchers re-signed.
- ENGINEERING_DEBT: closed D-020; D-022 narrowed to the facilitator side; opened D-024 (when vouchers go on chain), D-025, D-026, D-027.
- AGENT: contract toolchain install from the release binary, build commands, a rule against unfenced builds, verified facts of 17 Nov, current constraint moved to the facilitator service.
- ENGINEERING_DEBT: closed D-005, D-015, D-016; opened D-020 to D-023.
- BRIEF, AGENT, SKILLS, README: voucher fields, settlement and grace-period rules, status and test counts brought up to date.

## [0.1.0] — 2026-11-13
### Added
- `facilitator/src/eligibility.ts`: owner-identity gate. Checks credential expiry, that the credential outlives the settle-by date, and a provider allowlist; fails closed.
- `facilitator/src/chain.ts`, `networks.ts`: read-only testnet access and pinned network constants (registry `12802,0`).
- 13 tests (8 unit, 5 live on testnet). Run with `cd facilitator && npm test`.
- `spikes/`: scripts that create testnet accounts without a wallet app, run the upstream x402 exact flow, and measure fees.
- `docs/genchi-2026-11-13-d001-d002.md`: evidence, including first sponsored settlement on testnet, tx `2177d3d9a3c87b5ebde5eb4df2f407c8778bf250b5d312a432bbfa0d7e9a0bb9`.

### Changed
- BRIEF: eligibility rule rewritten (every account has an identity, so presence alone gates nothing); fee numbers added; settlement model fixed as "agent signs when due".
- ENGINEERING_DEBT: closed D-001, D-002, D-003, D-004, D-010; opened D-013 to D-019.
- AGENT, SKILLS: layout, commands and verified facts updated.

### Security
- `.secrets/` ignored at repo root and in `spikes/`. Test wallet keys stay local.

## [0.0.0] — 2026-11-13
### Added
- Project scaffold: folder layout (`contracts/tab-ledger`, `facilitator`, `packages/client`, `demo`, `spec`, `docs`).
- `BRIEF.md`, `AGENT.md`, `SKILLS.md`, `ENGINEERING_DEBT.md`, this changelog.
- No product code yet.

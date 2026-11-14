# Changelog

All notable changes to Tab are recorded here. Format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versions follow [Semantic Versioning](https://semver.org/).

Sections: **Added**, **Changed**, **Fixed**, **Removed**, **Security**. Include the testnet transaction hash for any on-chain change.

## [Unreleased]
### Added
- `facilitator/src/voucher.ts`: voucher format `x402-tab-voucher/1`, signing, wire encoding and verification against the agent's keys on chain (D-005). Replays, duplicates and out-of-order vouchers cannot change the total.
- `facilitator/src/settlement.ts`: fee quote and minimum settlement from live chain parameters; carry-forward, closing and dust rules; a tab limit below the minimum is refused at open (D-015).
- `facilitator/src/dunning.ts`: grace period and settlement-request schedule before delinquency; records whether a delinquent agent was unreachable or unresponsive (D-016).
- `facilitator/src/amount.ts`: branded integer amount type. `chain.ts`: `fetchAccountKeys`, `fetchFeeRates`.
- 52 new tests (65 in total: 54 unit, 11 live on testnet). `npm run test:unit` now runs every unit test file.
- `spikes/d005_d015_d016_trace.mjs`: one tab traced end to end on testnet. 300 vouchers signed with the real agent key, settled by one sponsored transfer, tx `1d3b75acc10245dc0aed7ead130df85ecca9b537ef9053b1b5ae4f15e2d5ec10`.
- `docs/a3-voucher-format.md`, `docs/a3-settlement-policy.md`, `docs/genchi-2026-11-14-d005-d015-d016.md`, `docs/kaizen.md`.
- `README.md`: problem, design, six Mermaid diagrams (context, components, trust boundaries, sequence, tab lifecycle, eligibility), status of what is built versus planned, roadmap and risks.

### Changed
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

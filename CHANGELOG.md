# Changelog

All notable changes to Tab are recorded here. Format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versions follow [Semantic Versioning](https://semver.org/).

Sections: **Added**, **Changed**, **Fixed**, **Removed**, **Security**. Include the testnet transaction hash for any on-chain change.

## [Unreleased]
### Added
- `README.md`: problem, design, six Mermaid diagrams (context, components, trust boundaries, sequence, tab lifecycle, eligibility), status of what is built versus planned, roadmap and risks.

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

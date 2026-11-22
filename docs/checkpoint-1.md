# Checkpoint 1 draft: project, team, idea (due Sun 22 Nov 2026, 23:59 UTC)

A draft for the person submitting. Nothing has been submitted. Fill in the team line, then paste.

**Project name:** Tab

**One line:** Pay-later credit for AI agents on Concordium. An agent whose owner holds a valid Concordium identity runs up a tab of tiny API calls and settles it in one sponsored transaction.

**Team:** _(names, roles, contact)_

**Repository:** https://github.com/kodkenyalang/tab

**Problem.** Agents buy in fractions of a cent. On Concordium, one sponsored transfer costs €0.0127 in fees (measured on testnet, same rate on mainnet). A €0.001 call paid on its own carries a 1,270% fee. x402's `batch-settlement` scheme fixes this with signed vouchers and one settlement. Its credit variant needs a "verified identity associated with a billing account" but does not define one. Concordium has no batch binding at all.

**Idea.** A seller extends credit only to an agent whose owner's identity credential is valid, will outlive the tab, and comes from an identity provider the seller accepts. The agent pays each call with a signed voucher, which is not a transaction. When the tab falls due, it signs one transfer for the total and the facilitator pays the fee. If the agent never pays, the `tab-ledger` contract records the delinquency on chain by its own clock. The seller's recourse is Concordium's court-ordered identity disclosure. No personal data is collected up front, and no other chain offers that recourse.

**Concordium integration:**
- **Identity:** credit is gated on the owner's on-chain identity credential.
- **Payments:** x402 `exact` with sponsored transactions; the agent holds no CCD for fees.
- **Contract:** `tab-ledger` checks the agent's voucher signature on chain, the limit and the due date, and records delinquency.
- **Agent Registry:** CIS-8004 badge check and delinquency keyed to the agent token id, both planned (D-026).

**Status on 22 Nov (all on testnet):**
- The facilitator runs as a service.
- 300 vouchers were verified over HTTP and the tab was settled with one sponsored transfer.
- The service was killed twice during that run, once mid-stream and once right after sending the settlement, and recovered both times from its own records and the chain.
- A second tab went unpaid, and the service recorded the delinquency in the contract by itself.
- The crash test first found a bug: the SDK computes the wrong hash for sponsored transactions, and the service lost track of a paid tab. It was fixed and pinned with a test against the real transaction.
- Evidence: `docs/genchi-2026-11-22-d024-skeleton.md`.

**Next:**
- Registry check and token id on the ledger.
- Agent client and demo seller.
- x402 `batch-settlement` binding draft for Concordium.
- Failure tests.
- 3-minute video.

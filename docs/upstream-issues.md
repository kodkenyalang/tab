# Upstream issue drafts (D-018)

Drafts only. Nothing has been filed. Filing is outward-facing, so it waits for the project owner's go-ahead (AGENT.md ground rules). Each draft is written to stand on its own in the other project's tracker.

---

## 1. `Concordium/concordium-node-sdk-js`: `Transaction.getAccountTransactionHash` returns a hash the chain never reports for V1 (sponsored) transactions

**Versions:** `@concordium/web-sdk` 12.0.2, 12.0.3 and 12.1.0 (the finalized fixture below gives the wrong hash in all three; checked 27 Nov 2026).

**What happens.** For a version-1 transaction (a sponsored transaction with a sponsor signature), `Transaction.getAccountTransactionHash(tx)` returns a hash that differs from the hash the node reports when the transaction is submitted, and from the hash under which it finalizes. For version-0 transactions the two agree.

**Evidence (testnet, 21 Nov 2026).** A sponsored CCD transfer built and signed through `@x402/concordium` 2.31.0:
- SDK hash: `baaa0952…`
- Hash the node returned from `sendBlockItem` and the hash it finalized under: `743d8833…`

`sha256(Transaction.serializeBlockItem(tx))` gives the chain's hash. Our reading is that the SDK hashes the account transaction without the block-item-kind byte for V1, while the chain hashes the whole block item.

**Why it matters.** A service that computes the hash before sending (to record it write-ahead, so a crash cannot lose track of a payment) watches a hash that never appears. Ours marked a paid settlement as never sent and reopened the debt.

**Reproduce.** A finalized testnet transaction and both hashes are in our repository: `facilitator/test/fixtures.sponsored-tx.testnet.json` (signed transaction JSON, `chainHash`, `sdkHash`), with a test in `facilitator/test/exact.unit.test.ts`.

**Suggested fix.** For V1 transactions, hash the serialized block item (kind byte included), or document that `getAccountTransactionHash` is V0 only and add a V1 helper.

---

## 2. `x402-foundation/x402`: `scheme_exact_concordium.md` and `@x402/concordium` 2.31.0 / 2.32.0 disagree

**What differs** (found 13 Nov 2026 while running the exact flow on Concordium testnet):

| Point | Spec text | Package 2.31.0 (observed) |
|---|---|---|
| Sponsor field | `header.sponsor.address` | `header.sponsor.account` |
| Sponsor rule | must equal `extra.feePayer` | `extra.feePayer` must be one of the facilitator's own signers |
| Expiry cap | `maxTimeoutSeconds` | `maxExpiryOffsetSeconds`, default 600 |
| Extra header field | (none) | `executionEnergyAmount` (300 for a CCD transfer) |

**Why it matters.** A client written from the spec can be refused by a facilitator that runs the package, and a facilitator author cannot tell which is normative.

**Suggested fix.** Align the spec text with the package (or the reverse) and state which one is normative. Our notes and the four refusal cases we ran are in `docs/genchi-2026-11-13-d001-d002.md` of github.com/kodkenyalang/tab.

---

## 3. (optional) `x402-foundation/x402`: a batch-settlement binding for Concordium

Not an issue yet: the draft binding (`spec/scheme_batch_settlement_concordium.md`) is planned for 30 Nov–5 Dec. Open an issue first, linking the evidence, before any spec PR (D-011).

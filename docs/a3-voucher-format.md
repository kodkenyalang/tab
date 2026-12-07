# A3: Voucher format and signature scheme (D-005, D-020)

Decided 14 Nov 2026 (format `/1`). Revised 17 Nov 2026 to format `/2`, which adds the `ledger` line, once the contract could verify vouchers (D-020). Code: `facilitator/src/voucher.ts`, `contracts/tab-ledger/src/lib.rs`. Evidence: `docs/genchi-2026-11-14-d005-d015-d016.md`, `docs/genchi-2026-11-17-d020-d022.md`.

## Background
An agent on a tab pays per call with an off-chain voucher instead of a transaction. The voucher is the only proof the seller holds until settlement, so its format and signature decide whether the debt is provable.

## Current condition (before)
BRIEF named the fields `{tabId, seq, cumulativeAmount, expiry}` and "signed by the agent's account key". Not fixed: which key, how the bytes are framed, and what stops a signature from being reused somewhere else.

## Goal
A voucher that:
1. anyone can verify against the chain, with no key and no cooperation from the agent;
2. cannot be replayed on another tab, seller, asset or network, or as a transaction;
3. is harmless when duplicated, reordered or replayed;
4. a person can read in a wallet prompt before signing.

## Decision

### Fields
| Field | Type | Rule |
|---|---|---|
| `network` | string | CAIP-2 id, `ccd:<32 hex>` |
| `ledger` | string | the `tab-ledger` contract instance holding the tab, `<index>,<subindex>` in canonical decimal, each within u64 |
| `tabId` | string | 32 lowercase hex chars, random, issued by the facilitator at tab open |
| `agent` | string | agent account, base58. The signer |
| `payTo` | string | seller account, base58 |
| `asset` | string | symbol, e.g. `CCD` |
| `seq` | integer | starts at 1, strictly increasing per tab |
| `cumulativeAmount` | integer, atomic units | running total owed; never decreases. A decimal string on the wire |
| `expiry` | integer | unix seconds; after this the voucher cannot be newly accepted |

### Signed text
UTF-8, one field per line, fixed order, `\n` between lines, no trailing newline. The verifier rebuilds this text from the fields; it never trusts text from the wire.

```
x402-tab-voucher/2
network:ccd:4221332d34e1694168c2a0c0b3fd0f27
ledger:13057,0
tab:f32a8e3b4ff8f6820aa8fbc8399f8309
agent:4pQRX8s97sBYxgMCT6voX14qtvQtFZrsVsbteyNmm98hmnEQB3
payTo:34Z1c3ctjxkiedTWDJRRN22g71iu7iYg6gAfnXuHkbAA3z4HG3
asset:CCD
seq:2
cumulativeAmount:2500
expiry:1794891974
```

The contract builds the same text byte for byte from its stored terms and its own address (`voucher_text` in `contracts/tab-ledger/src/lib.rs`), including the base58check spelling of both accounts. `/1` vouchers are no longer accepted.

### Signature
- **Digest:** `sha256( agent address (32 bytes) || 8 zero bytes || text )`. This is the framing of `signMessage` in `@concordium/web-sdk` 12.0.2 and of the Concordium wallets, so a wallet can sign a voucher unchanged.
- **Keys:** the agent account's own keys. The verifier reads `credentialPublicKeys` and both thresholds from chain with `getAccountInfo` and requires threshold-many valid Ed25519 signatures.
- **Shape:** `{ credentialIndex: { keyIndex: hex } }`, the same shape the SDK uses for transactions.

### Wire form
```json
{ "voucher": { "network": "…", "ledger": "13057,0", "tabId": "…", "agent": "…", "payTo": "…", "asset": "CCD",
               "seq": 300, "cumulativeAmount": "86481300", "expiry": 1794648805 },
  "signature": { "0": { "0": "<128 hex>" } } }
```

### Verification rules, in order
Cheap checks run first and the signature last, so nothing unsigned changes state.

| # | Check | Refusal |
|---|---|---|
| 1 | network, ledger, tab, agent, seller, asset equal the tab's terms | `wrong_network`, `wrong_ledger`, `wrong_tab`, `wrong_agent`, `wrong_pay_to`, `wrong_asset` |
| 2 | `expiry` is in the future | `voucher_expired` |
| 3 | `seq` is not below the latest accepted | `voucher_stale` |
| 4 | same `seq` as the latest: contents must be identical (then accepted again, nothing changes) | `seq_conflict` |
| 5 | total does not decrease | `amount_decreased` |
| 6 | total rises by at least the price of this call | `amount_insufficient` |
| 7 | total does not exceed the limit | `tab_exhausted` |
| 8 | keys supplied belong to the agent account | `wrong_signer` |
| 9 | signature is valid for threshold-many keys on chain | `invalid_signature` |

Every refusal carries the amount due and the limit, and a sentence saying what to do next.

The contract's `recordVoucher` applies the same rules to the same bytes, except the price check (6), which belongs to the seller. It names its refusals `UnknownTab`, `TabFrozen`, `VoucherExpired`, `VoucherStale`, `AmountDecreased`, `TabExhausted`, `WrongSigner` and `InvalidSignature`. Network, ledger, agent, seller and asset need no check there: the contract takes them from its own state, so a voucher signed for anything else fails the signature check.

## Why this resists reuse (root causes addressed)
| Threat | Countermeasure |
|---|---|
| Replayed as a transaction | The 8 zero bytes sit where a transaction carries its nonce. Account nonces start at 1 (checked on testnet), so no valid transaction has this digest. |
| Reused on another tab, ledger, seller, asset or network | All five are in the signed text. Changing any one breaks the signature (tested off-chain, in the contract, and on testnet). |
| Reused by another protocol that signs messages | First line is the tag `x402-tab-voucher/2`. |
| Reused by another account | The address is in the digest and in the text. |
| Replay, duplicate, reordering | Cumulative total plus strictly increasing `seq`: only the highest counts. |
| Two spellings of one voucher | Strict field patterns; addresses are round-tripped through the SDK; amounts must be canonical decimals. |
| Field injection (a newline inside a value) | Every field is pattern-checked before the text is built. |

## Follow-up
- ~~The `tab-ledger` contract must verify the same digest (D-020).~~ Done 17 Nov: `check_account_signature` accepts this framing; testnet ledger `13057,0`.
- ~~The tab id is not bound to a ledger address (D-020).~~ Done 17 Nov: the `ledger` line, and the contract refuses a second tab with the same id.
- When the latest voucher is written on chain is open: recording costs €0.0304, more than a transfer (D-024).
- The demo agent signs with its owner's account key (D-017, unchanged).
- `packages/client` (25 Nov) builds the same text in its own `voucherText`; its tests check every voucher it signs with the facilitator's verifier.
- 27 Nov (x402 lifecycle, D-039): a seller checks a voucher with `POST /verify` before serving and stores it with `POST /settle` after. A checked voucher is reserved for its request for 120 s: it cannot pay for a second request, and requests in flight must each leave a full price between neighbouring vouchers. See `spec/scheme_batch_settlement_concordium.md`, "Double-spend prevention".

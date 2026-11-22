# Genchi genbutsu: the walking skeleton as a service (D-024, D-022), 21–22 Nov 2026

The facilitator ran as a real process (`facilitator/src/main.ts`) against the testnet ledger `13057,0`. A script talked to it over HTTP only, as an agent and a seller would, and killed and restarted it at chosen points. Script: `spikes/d024_service_testnet.mjs` (about 2½ minutes). Logs: `spikes/.run/d024-run1.log`, `spikes/.run/d024-run2.log` (not committed).

The first run, on 21 Nov, found a bug that lost track of a paid settlement. It was fixed, and the second run, on 22 Nov, passed **22 of 22 checks**.

## Layers visited
| Layer | What was looked at |
|---|---|
| HTTP | `GET /supported`, `POST /tabs`, `POST /verify` (300 vouchers and 8 faults), `GET /tabs/:id/settlement`, `POST /settle`, `GET /tabs/:id/events` |
| Process | `kill -9` while vouchers were arriving; a forced exit right after the settlement transfer was sent (`TAB_CHAOS=exit_after_submit`); restart and startup reconciliation |
| Disk | The SQLite store, read directly while the process was down |
| Testnet, write | 2 × `openTab`, 1 sponsored transfer, `recordVoucher`, `markDelinquent` |
| Testnet, read | `getBlockItemStatus` for the settlement, account balances before and after, `viewTab` on the ledger |
| Libraries | `@x402/concordium` 2.31.0 `submitTransaction`; `@concordium/web-sdk` 12.x `getAccountTransactionHash` and `serializeBlockItem` for V1 transactions |

## Run 1 (21 Nov): the service lost track of money that moved

Everything up to settlement passed. Then, with the facilitator set to exit right after it sent the transfer:

1. The facilitator computed the transfer's hash, `baaa0952…086e779`, and wrote it to disk before sending (write-ahead).
2. The node accepted the transfer and reported its hash as `743d8833…80dfffd`.
3. The hashes differed, so the code threw. The chaos exit never ran, and `POST /settle` answered 402.
4. Reconciliation kept looking up `baaa0952…`, which does not exist. After the transaction's expiry plus 60 s, it marked the settlement `expired_unsent` and **reopened tab A**.
5. On chain, `743d8833…` had **finalized**: 101,516,700 µCCD from the agent to the seller.

The tab was paid, but the service said it was open and would have asked the agent to pay again. This is the failure the write-ahead record exists to prevent. The script also hung, because it waited for a process exit that never came.

### Root cause
Ed25519 is deterministic, so the hash can be known before sending, but only if it is computed the way the chain computes it. `Transaction.getAccountTransactionHash` in `@concordium/web-sdk` returns `sha256(signatures ‖ header ‖ payload)`. For a V1 (sponsored) transaction the chain hashes the whole block item, which begins with the block-item-kind byte. Rebuilt from the stored payload and the sponsor's deterministic signature:

| | Hash |
|---|---|
| `getAccountTransactionHash(tx)` (what we stored) | `baaa09524c4fc7d83340a69a00ccf0ed6a72cf8bfd3fc2d2d640702f9086e779`, not found on chain |
| `sha256(serializeBlockItem(tx))` | `743d88339a348bb5fa881e632928848c39121f86d46909dd6b4abba7480dfffd`, finalized transfer |

Every earlier testnet run used the package's own `settle`, which reads the hash back from the node, so none of them exercised the precomputed hash. D-030 had named this risk.

### Fix (`facilitator/src/exact.ts`)
- `sponsoredTxHash` hashes `serializeBlockItem(tx)` for V1. V0 still uses the SDK function, which matches the chain for V0.
- `writeAheadSubmit`: if the node ever reports a different hash, the transaction has been sent, so the node's hash is stored and reconciliation watches the transaction that exists. Throwing there was what lost the payment.
- `test/exact.unit.test.ts` pins the hash to the transaction the chain finalized (`test/fixtures.sponsored-tx.testnet.json`, public data only), and tests the write-ahead order and the mismatch path.
- The script now waits at most 60 s for the chaos exit, then fails the check instead of hanging.

## Run 2 (22 Nov): 22 of 22 checks passed

### Tab A: normal path
| Step | Result |
|---|---|
| Owner whose identity ends before settlement | refused: 403 `owner_not_eligible` (`credential_expires_before_settlement`) |
| Minimum settlement, from live chain parameters | 98,329,380 µCCD; price per call 327,765 µCCD; limit 196,659,000 |
| `openTab` | `1f9d255c39e8e54fb3099e2b1ccf47da24d1f0f7f09815bbd8c0c9ebbf31127c`, 9.68 CCD fee; on chain: seq 0, limit as agreed |
| 150 vouchers over HTTP | 2.1 s |
| `kill -9`, restart | tab intact: open, seq 150, total 49,164,750 |
| 150 more vouchers | 2.6 s; total 98,329,500 |
| 8 faults | duplicate absorbed; `voucher_stale`, `voucher_expiry_too_soon`, `tab_exhausted`, `invalid_signature` ×2, `wrong_ledger`, `wrong_tab`; total unchanged |
| `POST /settle` with exit right after send | no answer; exit 137; on disk: `settling`, `submitted`, hash `e8263863…` |
| Restart | startup reconciliation found it on chain: **settled 10.8 s after `POST /settle`**, with the precomputed hash |
| Settlement on chain | `e8263863412459c3bd4574483f4e86b4d1c6d234edad15a3126692f41e8f6ea9`, finalized, 635 energy |
| Balances | agent −98,329,500, seller +98,329,500, sponsor −4,916,469 (the fee) |
| Repeat `POST /settle` | same transaction, nothing sent |
| Ledger after settlement | seq 0, total 0, settled 0: nothing on chain but `openTab` (D-024) |
| Voucher on the settled tab | 402 `tab_not_open` |

### Tab B: agent never settles
Opened with a 60 s period and 60 s grace (`openTab` `8605f7ac6ecd4a1ca6e43c506e60efc2b172299e8e1e805c34a3520439b297cd`), 3 vouchers, total 9,832,950 µCCD.

| Time (UTC) | Event |
|---|---|
| 09:11:13 | due: settlement requested (attempt 1) |
| 09:12:13 | grace over |
| 09:12:20 | `recordVoucher` seq 3: `c394f36ab257f27d844b3a8f0583fd235c754559d3e5d0f35078bb2e2cfaef43` (12.19 CCD) |
| | `markDelinquent` `unreachable`: `4ac96f39a2b843d897cfb100e00c621371b9830178de57d15e9491feb9740abf` (8.88 CCD) |

On chain afterwards: seq 3, total 9,832,950, settled 0, delinquent `unreachable` with 9,832,950 outstanding. A later voucher was refused with `tab_not_open`. Nobody called an endpoint: the scheduler did it.

## What this does not show
- Only the crash after send was tested. A crash between the hash write and the send leaves a hash the chain never sees; it is resolved as `expired_unsent` after expiry, which is correct but untested here.
- `expired_unsent` still rests on looking up one hash. A nonce check would catch a wrong hash however it arises (D-030).
- One agent, one seller, one facilitator, all on one machine. No authentication on the endpoints (D-029).
- Fees here are testnet fees in CCD. The euro figures in A3 come from the chain's exchange rate.

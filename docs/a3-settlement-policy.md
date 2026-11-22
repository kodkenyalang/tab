# A3: Settlement policy — minimum size, fee bearer, offline agents, ledger writes (D-015, D-016, D-024)

Parts 1–2 decided 14 Nov 2026; Part 3 decided 21 Nov 2026. Code: `facilitator/src/settlement.ts`, `facilitator/src/dunning.ts`. Evidence: `docs/genchi-2026-11-14-d005-d015-d016.md`.

## Background
A tab settles with one sponsored transfer. Two gaps were open: nothing stopped a settlement that costs more in fees than it is worth (D-015), and an agent that is offline when payment falls due looked the same as one that will not pay (D-016).

## Current condition (measured 14 Nov 2026)
- One sponsored CCD transfer uses **635 energy**, both times it was measured.
- The fee in CCD moves with the exchange rate: 4,406,237 µCCD on 13 Nov, 4,239,269 µCCD on 14 Nov. In euro it is fixed at €0.0127.
- The fee computed from chain parameters before sending equalled the fee charged, to the µCCD.
- Settlement cannot be pre-signed (D-004), so the agent must be online at some point after the due date.

## Part 1 — Minimum settlement (D-015)

### Rule
```
fee        = ceil( energy × euroPerEnergy × microCcdPerEuro )     from live chain parameters
minSettle  = ceil( fee / maxFeeShare )                            maxFeeShare = 5%  →  20 × fee
```
On 14 Nov: fee 4.239269 CCD, minimum 84.78538 CCD (€0.254). Nothing is hard-coded except the energy.

### What happens to the amount outstanding
| Situation | Decision |
|---|---|
| Nothing owed | `nothing_due` |
| At or above the minimum | `settle` |
| Below the minimum, tab stays open | `carry_forward`: the debt stays on the tab and rolls into the next period. The limit still caps it. |
| Below the minimum, tab is closing, debt larger than the fee | `settle`, flagged `belowMinimum` (fee share above 5%, but the value is still worth collecting) |
| Tab is closing, debt no larger than the fee | `waive_dust`: recorded, not settled |

A tab is "closing" when it cannot roll over: the seller closes it, the agent lost its badge, or the owner's credential would not outlive another period.

### Mistake-proofing
A tab whose **limit** is below the minimum could never reach a settlement worth its fee. `assertLimitCoversMinimum` refuses it at tab open.

### Who bears the fee
The rail leaves one option for who *pays*: the sponsor. The transfer moves the full amount agent → seller and the chain charges the sponsor separately; nothing can be deducted in the same transaction.

**Decision:** the facilitator's sponsor account pays the fee and records it per settlement as a cost to bill to the seller, the way a card acquirer charges the merchant. The agent pays face value only. The 5% cap is the seller's worst case on any settlement at or above the minimum.

Not built: collecting that fee from the seller (D-021). Until it is, the facilitator absorbs it.

## Part 2 — Offline agents (D-016)

### Root cause
At the due date the facilitator has one observation, "no signature yet", for two different causes. No single moment can tell them apart; time and evidence can.

### Rule
| When | What happens |
|---|---|
| Before the due date | Vouchers accepted. |
| At the due date | The tab stops granting new credit. An offline agent is not spending, so this costs an honest agent nothing. First settlement request goes out. |
| During the grace period | Requests repeat on a fixed schedule. Any request from the agent is answered with the amount due, so it can settle the moment it is back. |
| Agent signs, facilitator submits | State is `settlement_pending`. Finality decides the outcome, not the clock: a settlement submitted in time is never delinquent for being slow. |
| Settlement fails on chain | Back to asking. The grace clock never stopped. |
| Grace period ends with nothing in flight | Delinquency is recorded, with its kind. |

Default policy: requests at 0, 5 min, 30 min, 2 h, 6 h, 24 h and 48 h after the due date; delinquent after **72 h**. Both are configuration and are validated at startup.

### What the record says
| Kind | Meaning |
|---|---|
| `unreachable` | No authenticated contact from the agent between the due date and the end of the grace period. |
| `unresponsive` | The agent was seen in that window (a signed voucher or a settlement attempt) and still did not settle. |

The seller sees the difference; the consequence (frozen tab, on-chain record) is the same, because the debt is.

### Properties (each has a test)
- Requests missed while the facilitator was down collapse into one, not a burst.
- All events are idempotent; a second settlement cannot overlap a pending one.
- Delinquency cannot be recorded early or while a settlement is in flight.
- Contact before the due date does not count as "seen".

## Part 3 — When the facilitator writes to the ledger (D-024)

### Background
Each write to `tab-ledger` costs more than the settlement it protects (measured 17 Nov, €0.00002 per energy):

| Write | Fee |
|---|---|
| Sponsored settlement transfer (not a ledger write) | €0.0127 |
| `openTab` | €0.0242 |
| `recordVoucher` | €0.0304 |
| `recordSettlement` | €0.0226 |
| `markDelinquent` | €0.0222 |

Writing the latest voucher and the settlement at every settlement would make a settlement cost about €0.066 and push the 5% minimum from €0.25 to about €1.31.

### Two constraints found in the contract (21 Nov)
1. **`openTab` refuses a due date that is not in the future.** A tab cannot be put on the ledger after the fact with its agreed due date. Opening late with a later due date would let the facilitator choose when the contract's grace clock starts. So the tab goes on the ledger when it opens, or the contract's guarantee that delinquency cannot come early is lost.
2. **`recordVoucher` refuses a voucher whose expiry is not after the block time.** If vouchers are recorded only at delinquency, the latest voucher must still be valid at the end of the grace period. A voucher with a short expiry would be unrecordable exactly when it is needed.

### Decision
| Event | Ledger writes | Why |
|---|---|---|
| Tab opens | `openTab` (once per tab) | The terms, due date and grace period are public from the start, and the contract's own clock governs delinquency |
| Each call | none | Vouchers stay off chain; the facilitator verifies them against the agent's keys on chain |
| Settled in time | none; the transfer is the record | Nobody needs on-chain evidence of a debt that was paid |
| Grace period over, debt outstanding | `recordVoucher` (latest), then `markDelinquent` | The contract checks the agent's signature and the limit itself, and decides by block time |
| A seller asks | `recordVoucher` (latest), via `POST /tabs/:id/record` | Evidence on demand. The fee is the seller's (billing is D-021) |

Cost per tab: €0.0369 for a tab settled in time (`openTab` + one transfer). A defaulting tab costs €0.077 (`openTab` + `recordVoucher` + `markDelinquent`). The per-settlement minimum stays fee ÷ 5%. `openTab` is a fixed cost per tab and is billed to the seller like the settlement fee.

**Mistake-proofing for constraint 2:** at open the facilitator fixes `minVoucherExpiry = dueAt + grace + 1 h` and returns it in the voucher template. A voucher with an earlier expiry is refused (`voucher_expiry_too_soon`), so every accepted voucher can still be recorded at the end of the grace period.

### Consequence: one period per ledger tab
A ledger tab has one due date. Every settlement therefore closes the tab (`final = true` in `decideSettlement`): a debt below the minimum settles anyway if it is worth more than its fee, and is waived as dust if it is not. Carry-forward into a next period needs a rollover design (D-028).

### Verified
Unit tests: `facilitator/test/service.unit.test.ts` (fake ledger with the contract's rules). Testnet: `docs/genchi-2026-11-22-d024-skeleton.md`.

## Follow-up
- Parts 2 and 3 run in the facilitator service since 21 Nov (`facilitator/src/service.ts`). There is still no push channel for settlement requests: the agent learns that a tab is due from `GET /tabs/:id/settlement` or from a `tab_due` refusal (D-022).
- The minimum covers CCD only. A stablecoin (PLT) transfer has a different energy cost and needs its own measurement (D-023).
- The rate can move between the quote and the settlement block, so the realised fee share can differ slightly from the quoted one (D-023).

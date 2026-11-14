// Minimum settlement size and who bears the fee (ENGINEERING_DEBT D-015, docs/a3-settlement-policy.md).
//
// One sponsored CCD transfer costs a fixed 635 energy (measured on tx 2177d3d9…, re-measured 2026-11-14).
// The fee in CCD follows the chain's exchange rate, so the minimum is computed from live chain
// parameters, never hard-coded.
//
// Fee decision: the facilitator's sponsor account pays the chain fee (the rail allows nothing else:
// the transfer moves agent -> seller in full and the sponsor is charged separately). The fee is
// recorded per settlement as a cost to bill to the seller. The minimum keeps it at or under
// maxFeeBps of the value settled.
import { atomic, ceilDiv, type Atomic, type Ratio } from './amount.ts';

/** Energy of one sponsored simple CCD transfer with a single-key sender and a single-key sponsor. */
export const SPONSORED_CCD_TRANSFER_ENERGY = 635n;

export type FeeRates = { euroPerEnergy: Ratio; microCcdPerEuro: Ratio };

export type SettlementPolicy = {
  /** Largest acceptable fee as a share of the amount settled, in basis points. 500 = 5%. */
  maxFeeBps: bigint;
  /** Energy of one settlement transaction. */
  energy: bigint;
};

export const DEFAULT_SETTLEMENT_POLICY: SettlementPolicy = { maxFeeBps: 500n, energy: SPONSORED_CCD_TRANSFER_ENERGY };

export type FeeQuote = {
  /** Fee for one settlement, in microCCD, rounded up. */
  fee: Atomic;
  /** Smallest amount that keeps fee / amount <= maxFeeBps. */
  minSettle: Atomic;
  energy: bigint;
  maxFeeBps: bigint;
};

function assertRatio(r: Ratio, name: string): void {
  if (typeof r?.numerator !== 'bigint' || typeof r?.denominator !== 'bigint' || r.numerator <= 0n || r.denominator <= 0n) {
    throw new Error(`${name} must be a positive ratio`);
  }
}

/** Pure. Exact integer arithmetic on the chain's ratios; both results round up (never under-quote). */
export function quoteFee(rates: FeeRates, policy: SettlementPolicy = DEFAULT_SETTLEMENT_POLICY): FeeQuote {
  assertRatio(rates.euroPerEnergy, 'euroPerEnergy');
  assertRatio(rates.microCcdPerEuro, 'microCcdPerEuro');
  if (policy.energy <= 0n) throw new Error('energy must be positive');
  if (policy.maxFeeBps <= 0n || policy.maxFeeBps > 10000n) throw new Error('maxFeeBps must be in 1..10000');
  const fee = ceilDiv(
    policy.energy * rates.euroPerEnergy.numerator * rates.microCcdPerEuro.numerator,
    rates.euroPerEnergy.denominator * rates.microCcdPerEuro.denominator,
  );
  return { fee: atomic(fee), minSettle: atomic(ceilDiv(fee * 10000n, policy.maxFeeBps)), energy: policy.energy, maxFeeBps: policy.maxFeeBps };
}

/**
 * A tab whose limit is below the minimum could never reach a settlement worth its fee.
 * Call at tab open; a too-small limit is a configuration error, not a runtime condition.
 */
export function assertLimitCoversMinimum(limit: Atomic, quote: FeeQuote): void {
  if (limit < quote.minSettle) {
    throw new Error(`tab limit ${limit} is below the minimum settlement ${quote.minSettle}; raise the limit to at least ${quote.minSettle}`);
  }
}

export type SettleDecision =
  /** Ask the agent to sign a transfer of `amount`. `feeShareBps` is the fee as a share of the amount, rounded up. */
  | { action: 'settle'; amount: Atomic; fee: Atomic; feeShareBps: bigint; belowMinimum: boolean }
  /** Too small to be worth a transaction now. The debt stays on the tab and rolls into the next period. */
  | { action: 'carry_forward'; amount: Atomic; minSettle: Atomic }
  /** The tab is closing and the debt is no larger than the fee to collect it. Record it; do not settle. */
  | { action: 'waive_dust'; amount: Atomic; fee: Atomic }
  | { action: 'nothing_due' };

/**
 * What to do with a tab's outstanding amount.
 * `final` is true when the tab cannot roll over: it is closing, the agent lost eligibility,
 * or the owner's credential would not outlive another period.
 */
export function decideSettlement(outstanding: Atomic, quote: FeeQuote, final: boolean): SettleDecision {
  if (outstanding === 0n) return { action: 'nothing_due' };
  const feeShareBps = ceilDiv(quote.fee * 10000n, outstanding);
  if (outstanding >= quote.minSettle) return { action: 'settle', amount: outstanding, fee: quote.fee, feeShareBps, belowMinimum: false };
  if (!final) return { action: 'carry_forward', amount: outstanding, minSettle: quote.minSettle };
  // Closing: collect anything worth more than its fee, even though the fee share exceeds the target.
  if (outstanding > quote.fee) return { action: 'settle', amount: outstanding, fee: quote.fee, feeShareBps, belowMinimum: true };
  return { action: 'waive_dust', amount: outstanding, fee: quote.fee };
}

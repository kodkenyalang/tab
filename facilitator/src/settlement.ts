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

/**
 * Energy of one sponsored PLT transfer, upper bound (D-023). Measured on testnet 29 Nov 2026 through
 * CCDScan: six sponsored single-transfer token updates cost 783 energy, one 787; unsponsored ones
 * 649-653 (docs/genchi-2026-11-29.md). Rounded up to 800 so the minimum is never under-quoted.
 */
export const SPONSORED_PLT_TRANSFER_ENERGY = 800n;

/**
 * How an asset's fee is priced. The sponsor pays the fee in CCD; the debt is in the asset. The chain
 * publishes CCD per euro and euro per energy, so a minimum can be computed for CCD and for a token
 * pegged to the euro (its atomic unit is 10^-decimals EUR). Other pegs would need an outside price.
 */
export type AssetQuoting = { kind: 'ccd' } | { kind: 'eur-pegged'; decimals: number };

/** quoteFee for any supported asset. For a euro-pegged token, `fee` and `minSettle` are in its atomic units. */
export function quoteFeeForAsset(rates: FeeRates, q: AssetQuoting, policy: SettlementPolicy = DEFAULT_SETTLEMENT_POLICY): FeeQuote {
  if (q.kind === 'ccd') return quoteFee(rates, policy);
  assertRatio(rates.euroPerEnergy, 'euroPerEnergy');
  if (!Number.isInteger(q.decimals) || q.decimals < 0 || q.decimals > 18) throw new Error('decimals must be 0..18');
  const energy = policy.energy === SPONSORED_CCD_TRANSFER_ENERGY ? SPONSORED_PLT_TRANSFER_ENERGY : policy.energy;
  const fee = ceilDiv(energy * rates.euroPerEnergy.numerator * 10n ** BigInt(q.decimals), rates.euroPerEnergy.denominator);
  return { fee: atomic(fee), minSettle: atomic(ceilDiv(fee * 10000n, policy.maxFeeBps)), energy, maxFeeBps: policy.maxFeeBps };
}

/** Parse "CCD,EURQ:eur:6" (TAB_ASSETS) into quoting rules. Asset ids: 1-16 letters or digits (the voucher format). */
export function parseAssets(spec: string): Record<string, AssetQuoting> {
  const out: Record<string, AssetQuoting> = {};
  for (const part of spec.split(',').map((x) => x.trim()).filter(Boolean)) {
    const [id, kind, dec] = part.split(':');
    if (!/^[A-Za-z0-9]{1,16}$/.test(id)) throw new Error(`asset ${JSON.stringify(id)}: 1-16 letters or digits`);
    if (id === 'CCD') { if (kind) throw new Error('CCD takes no peg'); out.CCD = { kind: 'ccd' }; continue; }
    if (kind !== 'eur' || !/^\d{1,2}$/.test(dec ?? '')) throw new Error(`asset ${id}: write ${id}:eur:<decimals>; only euro-pegged tokens can be priced from chain parameters`);
    out[id] = { kind: 'eur-pegged', decimals: Number(dec) };
  }
  if (!Object.keys(out).length) throw new Error('no assets');
  return out;
}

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

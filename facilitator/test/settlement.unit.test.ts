import { test } from 'node:test';
import assert from 'node:assert/strict';
import { atomic } from '../src/amount.ts';
import { assertLimitCoversMinimum, decideSettlement, quoteFee, DEFAULT_SETTLEMENT_POLICY } from '../src/settlement.ts';

// Rates read from testnet on 2026-11-14 (docs/genchi-2026-11-14-d005-d015-d016.md).
const rates = {
  euroPerEnergy: { numerator: 1n, denominator: 50000n },
  microCcdPerEuro: { numerator: 4421020471681526080n, denominator: 13244492789n },
};
const quote = quoteFee(rates);

test('fee for 635 energy matches the chain rate, rounded up', () => {
  // 635 / 50000 EUR = 0.0127 EUR; at 333.8 CCD per EUR that is about 4.24 CCD.
  assert.equal(quote.fee, 4239269n);
  assert.equal(quote.energy, 635n);
});

test('minimum settlement is 20x the fee at a 5% cap', () => {
  assert.equal(quote.minSettle, quote.fee * 20n);
  assert.ok(quote.fee * 10000n <= quote.minSettle * DEFAULT_SETTLEMENT_POLICY.maxFeeBps);
});

test('rounding never under-quotes', () => {
  const q = quoteFee({ euroPerEnergy: { numerator: 1n, denominator: 3n }, microCcdPerEuro: { numerator: 1n, denominator: 1n } }, { energy: 1n, maxFeeBps: 300n });
  assert.equal(q.fee, 1n); // 1/3 rounds up
  assert.equal(q.minSettle, 34n); // 1 / 3% = 33.3 rounds up
});

test('bad rates or policy are rejected', () => {
  assert.throws(() => quoteFee({ ...rates, euroPerEnergy: { numerator: 0n, denominator: 1n } }));
  assert.throws(() => quoteFee({ ...rates, microCcdPerEuro: { numerator: 1n, denominator: 0n } }));
  assert.throws(() => quoteFee(rates, { energy: 635n, maxFeeBps: 0n }));
  assert.throws(() => quoteFee(rates, { energy: 0n, maxFeeBps: 500n }));
});

test('nothing owed means nothing to do', () => {
  assert.deepEqual(decideSettlement(atomic(0n), quote, true), { action: 'nothing_due' });
});

test('at or above the minimum settles, with the fee share at or under 5%', () => {
  const d = decideSettlement(quote.minSettle, quote, false);
  assert.equal(d.action, 'settle');
  assert.ok(d.action === 'settle' && d.feeShareBps <= 500n && !d.belowMinimum);
});

test('one unit below the minimum is carried forward while the tab stays open', () => {
  const d = decideSettlement(atomic(quote.minSettle - 1n), quote, false);
  assert.deepEqual(d, { action: 'carry_forward', amount: quote.minSettle - 1n, minSettle: quote.minSettle });
});

test('a closing tab below the minimum still settles if the debt exceeds the fee', () => {
  const d = decideSettlement(atomic(quote.fee + 1n), quote, true);
  assert.ok(d.action === 'settle' && d.belowMinimum && d.feeShareBps > 500n);
});

test('a closing tab whose debt is no more than the fee is waived, not settled', () => {
  assert.equal(decideSettlement(quote.fee, quote, true).action, 'waive_dust');
  assert.equal(decideSettlement(atomic(1n), quote, true).action, 'waive_dust');
});

test('a tab limit below the minimum settlement is a configuration error', () => {
  assert.throws(() => assertLimitCoversMinimum(atomic(quote.minSettle - 1n), quote), /raise the limit/);
  assert.doesNotThrow(() => assertLimitCoversMinimum(quote.minSettle, quote));
});

// D-023 (29 Nov): PLT settlement energy measured on testnet; euro-pegged tokens priced from chain rates.
import { SPONSORED_PLT_TRANSFER_ENERGY, parseAssets, quoteFeeForAsset } from '../src/settlement.ts';
test('PLT: a euro-pegged token is quoted in its own units from the chain\'s euro-per-energy rate', () => {
  const r = { euroPerEnergy: { numerator: 1n, denominator: 50000n }, microCcdPerEuro: { numerator: 4421020471681526080n, denominator: 13244492789n } };
  const q = quoteFeeForAsset(r, { kind: 'eur-pegged', decimals: 6 });
  assert.equal(q.energy, SPONSORED_PLT_TRANSFER_ENERGY);
  assert.equal(q.fee, 16_000n, '800 energy x €0.00002 = €0.016 = 16,000 units of a 6-decimal euro token');
  assert.equal(q.minSettle, 320_000n, '€0.32 keeps the fee at 5%');
  assert.deepEqual(quoteFeeForAsset(r, { kind: 'ccd' }), quoteFee(r), 'CCD unchanged');
});

test('TAB_ASSETS: CCD and euro-pegged tokens only, ids the voucher format can carry', () => {
  assert.deepEqual(parseAssets('CCD,EURQ:eur:6'), { CCD: { kind: 'ccd' }, EURQ: { kind: 'eur-pegged', decimals: 6 } });
  assert.throws(() => parseAssets('USDQ:usd:6'), /euro-pegged/);
  assert.throws(() => parseAssets('hh-VFUSD:eur:6'), /letters or digits/, 'testnet ids with a hyphen do not fit the voucher format yet');
  assert.throws(() => parseAssets(''), /no assets/);
});

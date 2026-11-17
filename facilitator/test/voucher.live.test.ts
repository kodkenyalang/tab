// Live read-only checks against Concordium TESTNET for D-005 and D-015. No keys needed. Skips if the node is unreachable.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { AccountAddress, TransactionHash } from '@concordium/web-sdk';
import { atomic } from '../src/amount.ts';
import { fetchAccountKeys, fetchFeeRates, testnetClient } from '../src/chain.ts';
import { quoteFee, SPONSORED_CCD_TRANSFER_ENERGY } from '../src/settlement.ts';
import { fromWire, verifyVoucher, type TabTerms } from '../src/voucher.ts';

const read = (f: string) => JSON.parse(fs.readFileSync(new URL(f, import.meta.url), 'utf8'));
const fx = read('./fixtures.testnet.json');
// Signed on 2026-11-14 with the real agent account key (spikes/d005_d015_d016_trace.mjs).
const signed = fromWire(read('./fixtures.voucher.testnet.json'));
const client = testnetClient();
const reachable = await client.getConsensusStatus().then(() => true, () => false);
const opts = { skip: reachable ? false : 'testnet node unreachable' };
const v = signed.voucher;
const terms: TabTerms = { network: v.network, ledger: v.ledger, tabId: v.tabId, agent: v.agent, payTo: v.payTo, asset: v.asset, limit: atomic(1000n) };
const check = { now: 1_800_000_000, price: atomic(1000n) };

test('a voucher signed by the real agent key verifies against the keys on chain', opts, async () => {
  const keys = await fetchAccountKeys(client, fx.agent);
  const verdict = await verifyVoucher(signed, terms, { latest: null }, keys, check);
  assert.deepEqual(verdict, { ok: true, applied: true, cumulativeAmount: 1000n });
});

test('the same voucher with one unit changed fails against the keys on chain', opts, async () => {
  const keys = await fetchAccountKeys(client, fx.agent);
  const forged = { ...signed, voucher: { ...v, cumulativeAmount: atomic(999n) } };
  const verdict = await verifyVoucher(forged, terms, { latest: null }, keys, { ...check, price: atomic(1n) });
  assert.equal(!verdict.ok && verdict.reason, 'invalid_signature');
});

test("the agent's voucher does not verify against another account's keys", opts, async () => {
  const keys = await fetchAccountKeys(client, fx.seller);
  const verdict = await verifyVoucher(signed, terms, { latest: null }, keys, check);
  assert.equal(!verdict.ok && verdict.reason, 'wrong_signer');
});

test('account nonces start at 1, so the zero nonce slot in a voucher digest is never a valid transaction', opts, async () => {
  // `lapsed` has never sent a transaction.
  const next = await client.getNextAccountNonce(AccountAddress.fromBase58(fx.lapsed));
  assert.equal(next.nonce.value ?? next.nonce, 1n);
});

test('a real settlement used exactly the pinned energy, and the fee was what the quote formula gives', opts, async () => {
  const st: any = await client.getBlockItemStatus(TransactionHash.fromHexString(fx.settlementTx));
  assert.equal(st.status, 'finalized');
  const s = st.outcome.summary;
  assert.equal(s.energyCost.value, SPONSORED_CCD_TRANSFER_ENERGY);
  assert.equal(s.sponsor.sponsor.address, fx.sponsor);
  assert.equal(s.sponsor.cost.microCcdAmount.toString(), fx.settlementFee);
  assert.equal(quoteFee({
    euroPerEnergy: { numerator: BigInt(fx.settlementRates.euroPerEnergy[0]), denominator: BigInt(fx.settlementRates.euroPerEnergy[1]) },
    microCcdPerEuro: { numerator: BigInt(fx.settlementRates.microCcdPerEuro[0]), denominator: BigInt(fx.settlementRates.microCcdPerEuro[1]) },
  }).fee.toString(), fx.settlementFee);
});

test('live chain rates give a fee and a minimum that respect the 5% cap', opts, async () => {
  const q = quoteFee(await fetchFeeRates(client));
  assert.ok(q.fee > 0n);
  assert.ok(q.fee * 10000n <= q.minSettle * 500n);
  assert.ok((q.minSettle - 1n) * 500n < q.fee * 10000n, 'minimum is the smallest such amount');
});

test.after(() => setTimeout(() => process.exit(0), 100));

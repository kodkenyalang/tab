import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { AccountAddress, buildBasicAccountSigner, sha256 } from '@concordium/web-sdk';
import { atomic } from '../src/amount.ts';
import {
  applyVoucher, fromWire, signVoucher, toWire, verifyVoucher, voucherMessage,
  type AccountKeys, type TabProgress, type TabTerms, type Voucher,
} from '../src/voucher.ts';
import fs from 'node:fs';

const fx = JSON.parse(fs.readFileSync(new URL('./fixtures.testnet.json', import.meta.url), 'utf8'));
const NET = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const LEDGER = '12900,0';
const TAB = '00112233445566778899aabbccddeeff';

// A local ed25519 key standing in for an account key. Addresses are real testnet ones; keys are not.
function keypair() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  const hex = (k: crypto.KeyObject, f: 'd' | 'x') => Buffer.from(k.export({ format: 'jwk' })[f]!, 'base64url').toString('hex');
  return { signKey: hex(privateKey, 'd'), verifyKey: hex(publicKey, 'x') };
}
const keysFor = (address: string, verifyKey: string, threshold = 1): AccountKeys => ({
  accountAddress: AccountAddress.fromBase58(address),
  accountThreshold: threshold,
  accountCredentials: { 0: { value: { contents: { credentialPublicKeys: { threshold: 1, keys: { 0: { schemeId: 'Ed25519', verifyKey } } } } } } },
} as unknown as AccountKeys);

const agentKey = keypair();
const signer = buildBasicAccountSigner(agentKey.signKey);
const chainKeys = keysFor(fx.agent, agentKey.verifyKey);
const terms: TabTerms = { network: NET, ledger: LEDGER, tabId: TAB, agent: fx.agent, payTo: fx.seller, asset: 'CCD', limit: atomic(1000n) };
const now = 1_800_000_000;
const opts = { now, price: atomic(10n) };
const voucher = (seq: number, total: bigint, over: Partial<Voucher> = {}): Voucher =>
  ({ network: NET, ledger: LEDGER, tabId: TAB, agent: fx.agent, payTo: fx.seller, asset: 'CCD', seq, cumulativeAmount: atomic(total), expiry: now + 600, ...over });
const empty: TabProgress = { latest: null };

async function accepted(...steps: [number, bigint][]): Promise<TabProgress> {
  let p = empty;
  for (const [seq, total] of steps) {
    const sv = await signVoucher(voucher(seq, total), signer);
    const verdict = await verifyVoucher(sv, terms, p, chainKeys, opts);
    assert.equal(verdict.ok, true, JSON.stringify(verdict, (_, x) => (typeof x === 'bigint' ? x.toString() : x)));
    p = applyVoucher(p, sv, verdict);
  }
  return p;
}
const refusal = async (sv: Awaited<ReturnType<typeof signVoucher>>, p: TabProgress, keys = chainKeys, o = opts, t = terms) => {
  const verdict = await verifyVoucher(sv, t, p, keys, o);
  assert.equal(verdict.ok, false);
  return verdict.ok ? '' : verdict.reason;
};

test('the signed text is fixed: one field per line, in order', () => {
  assert.equal(voucherMessage(voucher(7, 70n)), [
    'x402-tab-voucher/2', `network:${NET}`, `ledger:${LEDGER}`, `tab:${TAB}`, `agent:${fx.agent}`, `payTo:${fx.seller}`,
    'asset:CCD', 'seq:7', 'cumulativeAmount:70', `expiry:${now + 600}`,
  ].join('\n'));
});

test('a voucher signed by the agent key is accepted and moves the total', async () => {
  const p = await accepted([1, 10n], [2, 20n]);
  assert.equal(p.latest?.voucher.cumulativeAmount, 20n);
});

test('an exact duplicate is accepted again and changes nothing', async () => {
  const p = await accepted([1, 10n]);
  const verdict = await verifyVoucher(p.latest!, terms, p, chainKeys, opts);
  assert.deepEqual(verdict, { ok: true, applied: false, cumulativeAmount: 10n });
  assert.equal(applyVoucher(p, p.latest!, verdict), p);
});

test('an out-of-order (older) voucher is refused and the total is unchanged', async () => {
  const p = await accepted([1, 10n], [2, 20n], [3, 30n]);
  const verdict = await verifyVoucher(await signVoucher(voucher(2, 20n), signer), terms, p, chainKeys, opts);
  assert.equal(verdict.ok, false);
  assert.equal(!verdict.ok && verdict.reason, 'voucher_stale');
  assert.equal(!verdict.ok && verdict.amountDue, 30n);
});

test('the same seq with different contents is refused', async () => {
  const p = await accepted([1, 10n]);
  assert.equal(await refusal(await signVoucher(voucher(1, 999n), signer), p), 'seq_conflict');
});

test('a total that goes down is refused', async () => {
  const p = await accepted([1, 50n]);
  assert.equal(await refusal(await signVoucher(voucher(2, 40n), signer), p), 'amount_decreased');
});

test('a total that rises by less than the price is refused', async () => {
  const p = await accepted([1, 10n]);
  assert.equal(await refusal(await signVoucher(voucher(2, 19n), signer), p), 'amount_insufficient');
});

test('a voucher above the limit is refused with the amount due', async () => {
  const p = await accepted([1, 990n]);
  const verdict = await verifyVoucher(await signVoucher(voucher(2, 1001n), signer), terms, p, chainKeys, opts);
  assert.equal(!verdict.ok && verdict.reason, 'tab_exhausted');
  assert.equal(!verdict.ok && verdict.amountDue, 990n);
  assert.equal(!verdict.ok && verdict.limit, 1000n);
});

test('exactly at the limit is accepted', async () => {
  assert.equal((await accepted([1, 1000n])).latest?.voucher.cumulativeAmount, 1000n);
});

test('an expired voucher is refused', async () => {
  assert.equal(await refusal(await signVoucher(voucher(1, 10n, { expiry: now }), signer), empty), 'voucher_expired');
});

test('a voucher for another tab, ledger, seller, asset or network is refused', async () => {
  assert.equal(await refusal(await signVoucher(voucher(1, 10n, { ledger: '12901,0' }), signer), empty), 'wrong_ledger');
  assert.equal(await refusal(await signVoucher(voucher(1, 10n, { tabId: 'f'.repeat(32) }), signer), empty), 'wrong_tab');
  assert.equal(await refusal(await signVoucher(voucher(1, 10n, { payTo: fx.sponsor }), signer), empty), 'wrong_pay_to');
  assert.equal(await refusal(await signVoucher(voucher(1, 10n, { asset: 'EURe' }), signer), empty), 'wrong_asset');
  assert.equal(await refusal(await signVoucher(voucher(1, 10n, { network: 'ccd:' + '0'.repeat(32) }), signer), empty), 'wrong_network');
});

test('a signature from a different key is refused', async () => {
  const sv = await signVoucher(voucher(1, 10n), buildBasicAccountSigner(keypair().signKey));
  assert.equal(await refusal(sv, empty), 'invalid_signature');
});

test('a voucher altered after signing is refused', async () => {
  const sv = await signVoucher(voucher(1, 10n), signer);
  assert.equal(await refusal({ ...sv, voucher: { ...sv.voucher, cumulativeAmount: atomic(11n) } }, empty), 'invalid_signature');
});

test('a signature made for one tab does not verify on another (domain separation)', async () => {
  const other = 'f'.repeat(32);
  const sv = await signVoucher(voucher(1, 10n), signer);
  const moved = { ...sv, voucher: { ...sv.voucher, tabId: other } };
  assert.equal(await refusal(moved, empty, chainKeys, opts, { ...terms, tabId: other }), 'invalid_signature');
});

test('a signature made for one ledger does not verify on another (D-020)', async () => {
  const sv = await signVoucher(voucher(1, 10n), signer);
  const moved = { ...sv, voucher: { ...sv.voucher, ledger: '12901,0' } };
  assert.equal(await refusal(moved, empty, chainKeys, opts, { ...terms, ledger: '12901,0' }), 'invalid_signature');
});

test('too few signatures for the account threshold is refused', async () => {
  const sv = await signVoucher(voucher(1, 10n), signer);
  assert.equal(await refusal(sv, empty, keysFor(fx.agent, agentKey.verifyKey, 2)), 'invalid_signature');
});

test('a signature naming a credential the account does not have is refused, not thrown', async () => {
  const sv = await signVoucher(voucher(1, 10n), signer);
  assert.equal(await refusal({ ...sv, signature: { 5: sv.signature[0] } }, empty), 'invalid_signature');
});

test('keys of a different account are refused', async () => {
  const sv = await signVoucher(voucher(1, 10n), signer);
  assert.equal(await refusal(sv, empty, keysFor(fx.seller, agentKey.verifyKey)), 'wrong_signer');
});

test('wire format round-trips and carries the amount as a string', async () => {
  const sv = await signVoucher(voucher(3, 12345678901234567890n), signer);
  const wire = JSON.parse(JSON.stringify(toWire(sv)));
  assert.equal(wire.voucher.cumulativeAmount, '12345678901234567890');
  assert.deepEqual(fromWire(wire), sv);
});

test('malformed wire input is rejected', async () => {
  const wire = toWire(await signVoucher(voucher(1, 10n), signer));
  const bad = (patch: object, sig: unknown = wire.signature) => () => fromWire({ voucher: { ...wire.voucher, ...patch }, signature: sig });
  assert.throws(bad({ cumulativeAmount: '-1' }));
  assert.throws(bad({ cumulativeAmount: '010' }));
  assert.throws(bad({ cumulativeAmount: 10 }));
  assert.throws(bad({ seq: 0 }));
  assert.throws(bad({ seq: 1.5 }));
  assert.throws(bad({ tabId: 'ABC' }));
  assert.throws(bad({ ledger: '012,0' }));
  assert.throws(bad({ ledger: '12' }));
  assert.throws(bad({ ledger: '18446744073709551616,0' }));
  assert.throws(bad({ ledger: undefined }));
  assert.throws(bad({ agent: 'not-an-address' }));
  assert.throws(bad({ asset: 'CCD\nseq:9' }));
  assert.throws(bad({}, { 0: { 0: 'zz' } }));
  assert.throws(() => fromWire(null));
});

test('a voucher digest can never equal a transaction digest: the nonce slot is zero', async () => {
  // Transaction digests hash a header that starts sender(32) || nonce(8); voucher digests hash
  // sender(32) || 0x00*8 || text. Nonce 0 is never valid on chain (accounts start at 1; live test).
  const sender = AccountAddress.fromBase58(fx.agent);
  const text = voucherMessage(voucher(1, 10n));
  const digest = sha256([AccountAddress.toBuffer(sender), Buffer.alloc(8, 0), Buffer.from(text, 'utf8')]);
  const sv = await signVoucher(voucher(1, 10n), { getSignatureCount: () => 1n, sign: async (d) => { assert.deepEqual(Buffer.from(d), Buffer.from(digest)); return signer.sign(d); } });
  assert.ok(sv.signature[0][0]);
});

test('minExpiry: a voucher that would expire before it can be recorded at delinquency is refused (D-024)', async () => {
  const sv = await signVoucher(voucher(1, 100n, { expiry: now + 600 }), signer);
  const r = await verifyVoucher(sv, terms, empty, chainKeys, { ...opts, minExpiry: now + 601 });
  assert.equal(!r.ok && r.reason, 'voucher_expiry_too_soon');
  const ok = await verifyVoucher(sv, terms, empty, chainKeys, { ...opts, minExpiry: now + 600 });
  assert.equal(ok.ok, true);
});

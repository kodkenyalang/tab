import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { AccountAddress } from '@concordium/web-sdk';
import {
  decodeViewTab, encodeMarkDelinquent, encodeOpenTab, encodeRecordSettlement, encodeRecordVoucher, encodeSignatures,
  parseLedgerAddress, u64, LEDGER_ERRORS,
} from '../src/ledger.ts';
import { atomic } from '../src/amount.ts';

const fx = JSON.parse(fs.readFileSync(new URL('./fixtures.testnet.json', import.meta.url), 'utf8'));
const TAB = '00112233445566778899aabbccddeeff';
const raw = (a: string) => Buffer.from(AccountAddress.fromBase58(a).decodedAddress);

test('openTab parameter: tab id, two accounts, length-prefixed asset, three u64 little-endian', () => {
  const b = encodeOpenTab({ tabId: TAB, agent: fx.agent, payTo: fx.seller, asset: 'CCD', limit: 5000n, dueAt: 1_800_000_000, graceSeconds: 259200 });
  assert.equal(b.length, 16 + 32 + 32 + 4 + 3 + 24);
  assert.equal(b.subarray(0, 16).toString('hex'), TAB);
  assert.deepEqual(b.subarray(16, 48), raw(fx.agent));
  assert.deepEqual(b.subarray(48, 80), raw(fx.seller));
  assert.equal(b.readUInt32LE(80), 3);
  assert.equal(b.subarray(84, 87).toString(), 'CCD');
  assert.equal(b.readBigUInt64LE(87), 5000n);
  assert.equal(b.readBigUInt64LE(95), 1_800_000_000n);
  assert.equal(b.readBigUInt64LE(103), 259200n);
});

test('signatures: credentials and keys sorted, ed25519 scheme tag 0', () => {
  const s1 = 'aa'.repeat(64), s2 = 'bb'.repeat(64);
  const b = encodeSignatures({ 1: { 0: s2 }, 0: { 1: s2, 0: s1 } });
  assert.equal(b.toString('hex'), '02' + '0002' + '0000' + s1 + '0100' + s2 + '0101' + '0000' + s2);
});

test('recordVoucher parameter carries seq, total, expiry and the signatures', () => {
  const sv = { voucher: { network: 'ccd:' + '0'.repeat(32), ledger: '1,0', tabId: TAB, agent: fx.agent, payTo: fx.seller, asset: 'CCD', seq: 7, cumulativeAmount: atomic(900n), expiry: 1_900_000_000 }, signature: { 0: { 0: 'cd'.repeat(64) } } };
  const b = encodeRecordVoucher(sv);
  assert.equal(b.readBigUInt64LE(16), 7n);
  assert.equal(b.readBigUInt64LE(24), 900n);
  assert.equal(b.readBigUInt64LE(32), 1_900_000_000n);
  assert.equal(b.subarray(40).toString('hex'), '01' + '0001' + '0000' + 'cd'.repeat(64));
});

test('recordSettlement and markDelinquent parameters', () => {
  const h = 'ef'.repeat(32);
  assert.equal(encodeRecordSettlement(TAB, 42n, h).toString('hex'), TAB + u64(42n).toString('hex') + h);
  assert.equal(encodeMarkDelinquent(TAB, 'unreachable').toString('hex'), TAB + '00');
  assert.equal(encodeMarkDelinquent(TAB, 'unresponsive').toString('hex'), TAB + '01');
});

test('encoders refuse values the contract could not hold', () => {
  assert.throws(() => u64(-1n));
  assert.throws(() => u64(2n ** 64n));
  assert.throws(() => encodeRecordSettlement('XYZ', 1n, 'ef'.repeat(32)), /tabId/);
  assert.throws(() => encodeRecordSettlement(TAB, 1n, 'ef'), /hash/);
});

function viewBytes(delinquent: Buffer | null): Buffer {
  const nums = [5000n, 3n, 2500n, 1_800_000_000n, 60n, 1000n].map((n) => u64(n));
  return Buffer.concat([Buffer.from([1]), raw(fx.agent), raw(fx.seller), Buffer.from([3, 0, 0, 0]), Buffer.from('CCD'), ...nums, delinquent ?? Buffer.from([0])]);
}

test('viewTab decodes a tab, with and without a delinquency record', () => {
  const t = decodeViewTab(viewBytes(null))!;
  assert.equal(t.agent, fx.agent);
  assert.equal(t.payTo, fx.seller);
  assert.deepEqual([t.asset, t.limit, t.seq, t.cumulativeAmount, t.dueAt, t.graceSeconds, t.settledAmount, t.delinquent], ['CCD', 5000n, 3n, 2500n, 1_800_000_000n, 60n, 1000n, null]);
  const d = decodeViewTab(viewBytes(Buffer.concat([Buffer.from([1, 1]), u64(1_800_000_100n), u64(1500n)])))!;
  assert.deepEqual(d.delinquent, { kind: 'unresponsive', at: 1_800_000_100n, outstanding: 1500n });
  assert.equal(decodeViewTab(Buffer.from([0])), null);
});

test('viewTab refuses trailing or malformed bytes', () => {
  assert.throws(() => decodeViewTab(Buffer.concat([viewBytes(null), Buffer.from([0])])), /trailing/);
  assert.throws(() => decodeViewTab(Buffer.from([2])), /option tag/);
});

test('ledger address parses only canonical "<index>,<subindex>"', () => {
  assert.equal(parseLedgerAddress('13057,0').index, 13057n);
  for (const bad of ['13057', '013057,0', '1, 0', '-1,0', '']) assert.throws(() => parseLedgerAddress(bad));
});

test('error names match the contract enum order', () => {
  assert.equal(LEDGER_ERRORS.length, 18);
  assert.equal(LEDGER_ERRORS[1], 'Unauthorized');
  assert.equal(LEDGER_ERRORS[15], 'GraceNotOver');
});

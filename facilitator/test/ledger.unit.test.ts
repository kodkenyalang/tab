import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { AccountAddress } from '@concordium/web-sdk';
import {
  decodeViewAgent, decodeViewLedger, decodeViewTab, encodeInit, encodeMarkDelinquent, encodeOpenTab, encodeRecordSettlement, encodeRecordVoucher, encodeSignatures,
  parseLedgerAddress, u64, LEDGER_ERRORS,
} from '../src/ledger.ts';
import { atomic } from '../src/amount.ts';

const fx = JSON.parse(fs.readFileSync(new URL('./fixtures.testnet.json', import.meta.url), 'utf8'));
const TAB = '00112233445566778899aabbccddeeff';
const raw = (a: string) => Buffer.from(AccountAddress.fromBase58(a).decodedAddress);

test('openTab parameter (0.2.0): tab id, token id, three accounts, length-prefixed asset, three u64 little-endian', () => {
  const b = encodeOpenTab({ tabId: TAB, agentToken: 42n, agent: fx.agent, owner: fx.sponsor, payTo: fx.seller, asset: 'CCD', limit: 5000n, dueAt: 1_800_000_000, graceSeconds: 259200 });
  assert.equal(b.length, 16 + 8 + 32 * 3 + 4 + 3 + 24);
  assert.equal(b.subarray(0, 16).toString('hex'), TAB);
  assert.equal(b.readBigUInt64LE(16), 42n);
  assert.deepEqual(b.subarray(24, 56), raw(fx.agent));
  assert.deepEqual(b.subarray(56, 88), raw(fx.sponsor));
  assert.deepEqual(b.subarray(88, 120), raw(fx.seller));
  assert.equal(b.readUInt32LE(120), 3);
  assert.equal(b.subarray(124, 127).toString(), 'CCD');
  assert.equal(b.readBigUInt64LE(127), 5000n);
  assert.equal(b.readBigUInt64LE(135), 1_800_000_000n);
  assert.equal(b.readBigUInt64LE(143), 259200n);
});

test('init parameter: length-prefixed network, then the registry address as two u64', () => {
  const net = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
  const b = encodeInit(net, { index: 12802n, subindex: 0n });
  assert.equal(b.toString('hex'), Buffer.from([36, 0, 0, 0]).toString('hex') + Buffer.from(net).toString('hex') + u64(12802n).toString('hex') + u64(0n).toString('hex'));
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
  return Buffer.concat([Buffer.from([1]), u64(42n), raw(fx.agent), raw(fx.sponsor), raw(fx.seller), Buffer.from([3, 0, 0, 0]), Buffer.from('CCD'), ...nums, delinquent ?? Buffer.from([0])]);
}

test('viewTab decodes a tab, with and without a delinquency record', () => {
  const t = decodeViewTab(viewBytes(null))!;
  assert.deepEqual([t.agentToken, t.agent, t.owner], [42n, fx.agent, fx.sponsor]);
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

test('viewAgent decodes Option<AgentRecord>, with and without a last delinquent tab', () => {
  assert.equal(decodeViewAgent(Buffer.from([0])), null);
  const none = decodeViewAgent(Buffer.concat([Buffer.from([1]), u64(2n), u64(0n), u64(0n), Buffer.from([0])]))!;
  assert.deepEqual(none, { tabsOpened: 2n, delinquencies: 0n, delinquentOutstanding: 0n, lastDelinquentTab: null });
  const some = decodeViewAgent(Buffer.concat([Buffer.from([1]), u64(3n), u64(1n), u64(1500n), Buffer.from([1]), Buffer.from(TAB, 'hex')]))!;
  assert.deepEqual(some, { tabsOpened: 3n, delinquencies: 1n, delinquentOutstanding: 1500n, lastDelinquentTab: TAB });
  assert.throws(() => decodeViewAgent(Buffer.concat([Buffer.from([1]), u64(3n), u64(1n), u64(1n), Buffer.from([0, 0])])));
});

test('viewLedger decodes owner, network and registry', () => {
  const net = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
  const b = Buffer.concat([raw(fx.sponsor), Buffer.from([36, 0, 0, 0]), Buffer.from(net), u64(12802n), u64(0n)]);
  assert.deepEqual(decodeViewLedger(b), { owner: fx.sponsor, network: net, registry: '12802,0' });
  assert.throws(() => decodeViewLedger(Buffer.concat([b, Buffer.from([0])])), /trailing/);
});

test('ledger address parses only canonical "<index>,<subindex>"', () => {
  assert.equal(parseLedgerAddress('13057,0').index, 13057n);
  for (const bad of ['13057', '013057,0', '1, 0', '-1,0', '']) assert.throws(() => parseLedgerAddress(bad));
});

test('error names match the contract enum order', () => {
  assert.equal(LEDGER_ERRORS.length, 23);
  assert.equal(LEDGER_ERRORS[18], 'AgentNotRegistered');
  assert.equal(LEDGER_ERRORS[22], 'RegistryUnreadable');
  assert.equal(LEDGER_ERRORS[1], 'Unauthorized');
  assert.equal(LEDGER_ERRORS[15], 'GraceNotOver');
});

// The same bytes the contract test checks (contracts/tab-ledger/tests/ledger.rs, cross-language pin).
const enc = JSON.parse(fs.readFileSync(new URL('./fixtures.ledger-encoding.json', import.meta.url), 'utf8'));
test('encoders and decoders match the bytes the contract itself produces (fixture shared with the Rust test)', () => {
  const { agent, owner, payTo } = enc.accounts;
  const net = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
  assert.equal(encodeInit(net, { index: 12802n, subindex: 0n }).toString('hex'), enc.init);
  assert.equal(encodeOpenTab({ tabId: TAB, agentToken: 42n, agent, owner, payTo, asset: 'CCD', limit: 5000n, dueAt: 1_800_000_000, graceSeconds: 259200 }).toString('hex'), enc.openTab);
  const t = decodeViewTab(Buffer.from(enc.viewTab, 'hex'))!;
  assert.deepEqual([t.agentToken, t.agent, t.owner, t.payTo, t.limit, t.seq, t.cumulativeAmount, t.settledAmount, t.delinquent], [42n, agent, owner, payTo, 5000n, 3n, 2500n, 1000n, { kind: 'unresponsive', at: 1_800_000_100n, outstanding: 1500n }]);
  assert.deepEqual(decodeViewAgent(Buffer.from(enc.viewAgent, 'hex')), { tabsOpened: 3n, delinquencies: 1n, delinquentOutstanding: 1500n, lastDelinquentTab: TAB });
  assert.deepEqual(decodeViewLedger(Buffer.from(enc.viewLedger, 'hex')), { owner, network: net, registry: '12802,0' });
});

// Genchi 29 Nov: the 15 events ledger 13057,0 (0.1.0) logged on testnet, as CCDScan returns them.
import { decodeLedgerEvent, decodeViewTabV1 } from '../src/ledger.ts';
const real = JSON.parse(fs.readFileSync(new URL('./fixtures.ledger-events.testnet.json', import.meta.url), 'utf8'));
test('events: every real 0.1.0 event from testnet decodes, with the type its entrypoint logs', () => {
  const want: Record<string, string> = { openTab: 'TabOpened', recordVoucher: 'VoucherRecorded', recordSettlement: 'SettlementRecorded', markDelinquent: 'AgentDelinquent' };
  for (const e of real.events) {
    const d = decodeLedgerEvent(Buffer.from(e.hex, 'hex'), '0.1.0');
    assert.equal(d.type, want[e.entrypoint], e.tx);
    if (d.type === 'TabOpened') assert.deepEqual([d.agent, d.payTo], [fx.agent, fx.seller], 'opened for the testnet agent and seller');
  }
  // The 22 Nov delinquency (tx 4ac96f39…): tab B, 9,832,950 µCCD outstanding, unreachable (docs/genchi-2026-11-22-d024-skeleton.md).
  const d22 = real.events.find((e: any) => e.tx.startsWith('4ac96f39'));
  const d = decodeLedgerEvent(Buffer.from(d22.hex, 'hex'), '0.1.0');
  assert.deepEqual([d.type, (d as any).kind, (d as any).outstanding], ['AgentDelinquent', 'unreachable', 9_832_950n]);
  assert.throws(() => decodeLedgerEvent(Buffer.from(real.events[0].hex, 'hex'), '0.2.0'), /wrong ledger version/, 'wrong version is detected, not misread');
});

test('viewTab of a 0.1.0 ledger decodes without token and owner', () => {
  const nums = [5000n, 3n, 2500n, 1_800_000_000n, 60n, 1000n].map((n) => u64(n));
  const b = Buffer.concat([Buffer.from([1]), raw(fx.agent), raw(fx.seller), Buffer.from([3, 0, 0, 0]), Buffer.from('CCD'), ...nums, Buffer.from([0])]);
  const t = decodeViewTabV1(b)!;
  assert.deepEqual([t.agent, t.payTo, t.limit, t.seq, t.settledAmount, t.delinquent], [fx.agent, fx.seller, 5000n, 3n, 1000n, null]);
});

test('0.2.0 events decode from the bytes the contract itself produces (shared fixture with the Rust test)', () => {
  const { agent, owner, payTo } = enc.accounts;
  assert.deepEqual(decodeLedgerEvent(Buffer.from(enc.eventTabOpened, 'hex'), '0.2.0'), { type: 'TabOpened', tabId: TAB, agentToken: 42n, agent, owner, payTo, limit: 5000n });
  assert.deepEqual(decodeLedgerEvent(Buffer.from(enc.eventAgentDelinquent, 'hex'), '0.2.0'), { type: 'AgentDelinquent', tabId: TAB, agentToken: 42n, agent, owner, kind: 'unresponsive', outstanding: 1500n });
});

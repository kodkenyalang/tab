// The whole tab flow on fakes: no node, no keys on chain. The fake ledger enforces the same rules as
// contracts/tab-ledger (owner-only writes, due date in the future, seq order, grace by its own clock).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AccountAddress, buildBasicAccountSigner } from '@concordium/web-sdk';
import { atomic } from '../src/amount.ts';
import type { ExactRequirements, Settler } from '../src/exact.ts';
import { LedgerRejected, type Ledger, type LedgerTab, type OnChainTerms } from '../src/ledger.ts';
import { quoteFee } from '../src/settlement.ts';
import { DEFAULT_SERVICE_CONFIG, TabError, TabService, type ChainReader, type TxStatus } from '../src/service.ts';
import { TabStore } from '../src/store.ts';
import { signVoucher, toWire, type AccountKeys, type SignedVoucher, type Voucher } from '../src/voucher.ts';

const fx = JSON.parse(fs.readFileSync(new URL('./fixtures.testnet.json', import.meta.url), 'utf8'));
const NET = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const rates = { euroPerEnergy: { numerator: 1n, denominator: 50000n }, microCcdPerEuro: { numerator: 4421020471681526080n, denominator: 13244492789n } };
const QUOTE = quoteFee(rates); // fee 4,239,269 µCCD, minimum 84,785,380 µCCD
const LIMIT = 100_000_000n;
const PRICE = 1_000_000n;

function keypair() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  const hex = (k: crypto.KeyObject, f: 'd' | 'x') => Buffer.from(k.export({ format: 'jwk' })[f]!, 'base64url').toString('hex');
  return { signKey: hex(privateKey, 'd'), verifyKey: hex(publicKey, 'x') };
}
const agentKey = keypair();
const signer = buildBasicAccountSigner(agentKey.signKey);
const agentKeys = {
  accountAddress: AccountAddress.fromBase58(fx.agent), accountThreshold: 1,
  accountCredentials: { 0: { value: { contents: { credentialPublicKeys: { threshold: 1, keys: { 0: { schemeId: 'Ed25519', verifyKey: agentKey.verifyKey } } } } } } },
} as unknown as AccountKeys;

class FakeLedger implements Ledger {
  readonly address = '13057,0';
  tabs = new Map<string, LedgerTab>();
  writes: string[] = [];
  failOpen: 'reject' | 'network' | null = null;
  private clock: () => number;
  constructor(clock: () => number) { this.clock = clock; }
  private w(name: string) { this.writes.push(name); return { txHash: crypto.randomBytes(32).toString('hex'), energy: 1n, fee: 1n }; }
  async openTab(t: OnChainTerms) {
    if (this.failOpen === 'reject') throw new LedgerRejected('openTab', 'BadTerms');
    if (t.dueAt <= this.clock() / 1000) throw new LedgerRejected('openTab', 'BadTerms');
    if (this.tabs.has(t.tabId)) throw new LedgerRejected('openTab', 'TabExists');
    this.tabs.set(t.tabId, { agent: t.agent, payTo: t.payTo, asset: t.asset, limit: t.limit, seq: 0n, cumulativeAmount: 0n, dueAt: BigInt(t.dueAt), graceSeconds: BigInt(t.graceSeconds), settledAmount: 0n, delinquent: null });
    if (this.failOpen === 'network') throw new Error('deadline exceeded');
    return this.w('openTab');
  }
  async recordVoucher(sv: SignedVoucher) {
    const t = this.tabs.get(sv.voucher.tabId);
    if (!t) throw new LedgerRejected('recordVoucher', 'UnknownTab');
    if (sv.voucher.expiry <= this.clock() / 1000) throw new LedgerRejected('recordVoucher', 'VoucherExpired');
    if (BigInt(sv.voucher.seq) <= t.seq) throw new LedgerRejected('recordVoucher', 'VoucherStale');
    t.seq = BigInt(sv.voucher.seq); t.cumulativeAmount = sv.voucher.cumulativeAmount;
    return this.w('recordVoucher');
  }
  async recordSettlement(tabId: string, amount: bigint) { this.tabs.get(tabId)!.settledAmount += amount; return this.w('recordSettlement'); }
  async markDelinquent(tabId: string, kind: 'unreachable' | 'unresponsive') {
    const t = this.tabs.get(tabId)!;
    const now = BigInt(Math.floor(this.clock() / 1000));
    if (t.delinquent) throw new LedgerRejected('markDelinquent', 'AlreadyDelinquent');
    if (now < t.dueAt + t.graceSeconds) throw new LedgerRejected('markDelinquent', 'GraceNotOver');
    const outstanding = t.cumulativeAmount - t.settledAmount;
    if (outstanding === 0n) throw new LedgerRejected('markDelinquent', 'NothingOutstanding');
    t.delinquent = { kind, at: now, outstanding };
    return this.w('markDelinquent');
  }
  async viewTab(tabId: string) { return this.tabs.get(tabId) ?? null; }
}

class FakeSettler implements Settler {
  readonly sponsor = fx.sponsor;
  mode: 'ok' | 'reject_unsent' | 'lost_after_submit' = 'ok';
  submitted: string[] = [];
  requirements(amount: bigint, payTo: string, asset: string): ExactRequirements {
    return { scheme: 'exact', network: NET, amount: amount.toString(), asset, payTo, maxTimeoutSeconds: 300, extra: { feePayer: this.sponsor } };
  }
  async verify(p: any, req: ExactRequirements) {
    if (p.amount !== req.amount) return { isValid: false, invalidReason: 'amount_mismatch', payer: p.payer };
    return { isValid: true, payer: p.payer };
  }
  async settle(p: any, _req: ExactRequirements, beforeSubmit: (h: string, e: number) => void) {
    if (this.mode === 'reject_unsent') return { success: false, transaction: '', errorReason: 'submission_failed: nonce' };
    const h = crypto.createHash('sha256').update(JSON.stringify(p)).digest('hex');
    beforeSubmit(h, 2_000_000_000);
    this.submitted.push(h);
    if (this.mode === 'lost_after_submit') return { success: false, transaction: h, errorReason: 'finalization_failed: deadline' };
    return { success: true, transaction: h, payer: p.payer };
  }
}

function setup(opts: { eligible?: boolean; db?: string } = {}) {
  let now = 1_800_000_000_000;
  const clock = { now: () => now, advance: (ms: number) => { now += ms; } };
  const ledger = new FakeLedger(clock.now);
  const settler = new FakeSettler();
  const txs = new Map<string, TxStatus>();
  const chain: ChainReader = {
    ownerVerdict: async () => opts.eligible === false
      ? { eligible: false, reasons: ['credential_expires_before_settlement', 'not_enough_valid_credentials'], validCredentials: 0, threshold: 1, earliestValidTo: null }
      : { eligible: true, reasons: [], validCredentials: 1, threshold: 1, earliestValidTo: '202711' },
    accountKeys: async () => agentKeys,
    feeQuote: async () => QUOTE,
    transactionStatus: async (h) => txs.get(h) ?? 'absent',
  };
  const store = new TabStore(opts.db ?? ':memory:');
  const svc = new TabService({ store, chain, ledger, settler, now: clock.now, config: { ...DEFAULT_SERVICE_CONFIG, network: NET } });
  return { svc, store, ledger, settler, clock, txs, chain };
}

type Env = ReturnType<typeof setup>;
async function openTab(e: Env, extra: Record<string, unknown> = {}) {
  return e.svc.open({ agent: fx.agent, payTo: fx.seller, limit: LIMIT.toString(), dueInSeconds: 3600, graceSeconds: 600, ...extra });
}
async function voucherFor(tpl: { network: string; ledger: string; tabId: string; agent: string; payTo: string; asset: string; minExpiry: number }, seq: number, total: bigint, over: Partial<Voucher> = {}) {
  const { minExpiry, ...base } = tpl;
  return toWire(await signVoucher({ ...base, seq, cumulativeAmount: atomic(total), expiry: minExpiry, ...over }, signer));
}
const verify = (e: Env, tabId: string, voucher: unknown, price = PRICE) => e.svc.verify({ tabId, price: price.toString(), voucher });
const payment = (amount: string, payer = fx.agent) => ({ amount, payer });

test('open: an eligible owner gets a tab, written to the ledger once', async () => {
  const e = setup();
  const r = await openTab(e);
  assert.equal(r.created, true);
  assert.equal(r.tab.status, 'open');
  assert.equal(r.tab.ledger, '13057,0');
  assert.equal(r.voucherTemplate.minExpiry, r.tab.dueAt + 600 + 3600);
  assert.deepEqual(e.ledger.writes, ['openTab']);
  assert.ok(r.tab.openTx);
});

test('open: an ineligible owner is refused with reasons and nothing is written', async () => {
  const e = setup({ eligible: false });
  await assert.rejects(openTab(e), (err: TabError) => err.code === 'owner_not_eligible' && err.status === 403 && (err.details.reasons as string[]).includes('credential_expires_before_settlement'));
  assert.deepEqual(e.ledger.writes, []);
});

test('open: the same openKey returns the same tab and opens nothing new', async () => {
  const e = setup();
  const a = await openTab(e, { openKey: 'retry-key-1' });
  const b = await openTab(e, { openKey: 'retry-key-1' });
  assert.equal(b.created, false);
  assert.equal(b.tab.tabId, a.tab.tabId);
  assert.deepEqual(e.ledger.writes, ['openTab']);
});

test('open: refuses an owner other than the agent, a limit below the minimum, and bad terms', async () => {
  const e = setup();
  await assert.rejects(openTab(e, { owner: fx.sponsor }), (err: TabError) => err.code === 'owner_unverified');
  await assert.rejects(openTab(e, { limit: (QUOTE.minSettle - 1n).toString() }), (err: TabError) => err.code === 'limit_below_minimum');
  await assert.rejects(openTab(e, { limit: '1.5' }), (err: TabError) => err.code === 'bad_request');
  await assert.rejects(openTab(e, { graceSeconds: 0 }), (err: TabError) => err.code === 'bad_request');
  await assert.rejects(openTab(e, { payTo: fx.agent }), (err: TabError) => err.code === 'bad_request');
  assert.deepEqual(e.ledger.writes, []);
});

test('open: a refused openTab fails the tab; a lost reply is reconciled from the ledger', async () => {
  const e = setup();
  e.ledger.failOpen = 'reject';
  await assert.rejects(openTab(e), (err: TabError) => err.code === 'ledger_refused');
  e.ledger.failOpen = 'network';
  let tabId = '';
  await assert.rejects(openTab(e), (err: TabError) => { tabId = String(err.details.tabId); return err.code === 'open_pending'; });
  assert.equal(e.svc.get(tabId).status, 'opening');
  const acts = await e.svc.tick();
  assert.deepEqual(acts, [{ tabId, action: 'opened' }]);
  assert.equal(e.svc.get(tabId).status, 'open');
});

test('verify: vouchers move the total; a duplicate is accepted without moving it', async () => {
  const e = setup();
  const { tab, voucherTemplate: t } = await openTab(e);
  for (let i = 1; i <= 5; i++) {
    const r = await verify(e, tab.tabId, await voucherFor(t, i, BigInt(i) * PRICE));
    assert.equal(r.isValid, true);
  }
  const again = await verify(e, tab.tabId, await voucherFor(t, 5, 5n * PRICE));
  assert.deepEqual([again.isValid, again.isValid && again.applied], [true, false]);
  const s = e.svc.get(tab.tabId);
  assert.deepEqual([s.seq, s.cumulativeAmount, s.outstanding, s.remaining], [5, '5000000', '5000000', (LIMIT - 5n * PRICE).toString()]);
  assert.deepEqual(e.ledger.writes, ['openTab'], 'D-024: no ledger write per voucher');
});

test('verify: refusals name the rule, and none of them changes the total', async () => {
  const e = setup();
  const { tab, voucherTemplate: t } = await openTab(e);
  await verify(e, tab.tabId, await voucherFor(t, 2, PRICE));
  const cases: [string, unknown][] = [
    ['voucher_expiry_too_soon', await voucherFor(t, 3, 2n * PRICE, { expiry: t.minExpiry - 1 })],
    ['voucher_stale', await voucherFor(t, 1, 3n * PRICE)],
    ['seq_conflict', await voucherFor(t, 2, 3n * PRICE)],
    ['amount_insufficient', await voucherFor(t, 3, PRICE + 1n)],
    ['tab_exhausted', await voucherFor(t, 3, LIMIT + 1n)],
    ['wrong_ledger', await voucherFor({ ...t, ledger: '13058,0' }, 3, 2n * PRICE)],
  ];
  const forged = await voucherFor(t, 3, 2n * PRICE);
  (forged as any).voucher.cumulativeAmount = String(3n * PRICE);
  cases.push(['invalid_signature', forged]);
  for (const [reason, v] of cases) {
    const r = await verify(e, tab.tabId, v);
    assert.equal(!r.isValid && r.invalidReason, reason);
  }
  assert.equal(e.svc.get(tab.tabId).cumulativeAmount, PRICE.toString());
});

test('verify: concurrent vouchers for one tab are applied in order, never lost', async () => {
  const e = setup();
  const { tab, voucherTemplate: t } = await openTab(e);
  const vs = await Promise.all([1, 2, 3, 4, 5, 6, 7, 8].map((i) => voucherFor(t, i, BigInt(i) * PRICE)));
  const results = await Promise.all(vs.map((v) => verify(e, tab.tabId, v)));
  assert.ok(results.every((r) => r.isValid));
  assert.equal(e.svc.get(tab.tabId).seq, 8);
});

test('verify: after the due date the tab takes no new credit', async () => {
  const e = setup();
  const { tab, voucherTemplate: t } = await openTab(e);
  await verify(e, tab.tabId, await voucherFor(t, 1, PRICE));
  e.clock.advance(3600_000);
  const r = await verify(e, tab.tabId, await voucherFor(t, 2, 2n * PRICE));
  assert.equal(!r.isValid && r.invalidReason, 'tab_due');
});

test('settle: one transfer for the outstanding total, finality closes the tab, a retry returns the same answer', async () => {
  const e = setup();
  const { tab, voucherTemplate: t } = await openTab(e);
  await verify(e, tab.tabId, await voucherFor(t, 1, 90n * PRICE, {}), 90n * PRICE);
  const info = await e.svc.settlementInfo(tab.tabId);
  assert.equal(info.required, true);
  assert.equal(info.required && info.paymentRequirements.amount, '90000000');
  const p = payment('90000000');
  const r = await e.svc.settle(tab.tabId, p);
  assert.deepEqual([r.success, r.state, r.tab.status, r.tab.settled], [true, 'finalized', 'settled', '90000000']);
  const again = await e.svc.settle(tab.tabId, p);
  assert.deepEqual([again.success, again.transaction], [true, r.transaction]);
  assert.equal(e.settler.submitted.length, 1, 'no second transfer');
  assert.deepEqual(e.ledger.writes, ['openTab'], 'D-024: a tab settled in time writes nothing after openTab');
  const types = e.svc.events(tab.tabId).map((x) => x.type);
  assert.deepEqual(types, ['opening', 'opened', 'voucher', 'settlement_prepared', 'settlement_submitting', 'settled']);
});

test('settle: wrong amount or wrong payer is refused before anything is sent', async () => {
  const e = setup();
  const { tab, voucherTemplate: t } = await openTab(e);
  await verify(e, tab.tabId, await voucherFor(t, 1, 90n * PRICE), 90n * PRICE);
  await assert.rejects(e.svc.settle(tab.tabId, payment('89000000')), (err: TabError) => err.code === 'invalid_payment');
  await assert.rejects(e.svc.settle(tab.tabId, payment('90000000', fx.seller)), (err: TabError) => err.code === 'wrong_payer');
  assert.equal(e.settler.submitted.length, 0);
  assert.equal(e.svc.get(tab.tabId).status, 'open');
});

test('settle: below the minimum but worth more than the fee still settles at close (single-period tab)', async () => {
  const e = setup();
  const { tab, voucherTemplate: t } = await openTab(e);
  await verify(e, tab.tabId, await voucherFor(t, 1, 10n * PRICE), 10n * PRICE);
  const info = await e.svc.settlementInfo(tab.tabId);
  assert.equal(info.required && info.decision.action === 'settle' && info.decision.belowMinimum, true);
});

test('settle: a failure before submission reopens the tab; nothing is lost', async () => {
  const e = setup();
  const { tab, voucherTemplate: t } = await openTab(e);
  await verify(e, tab.tabId, await voucherFor(t, 1, 90n * PRICE), 90n * PRICE);
  e.settler.mode = 'reject_unsent';
  const r = await e.svc.settle(tab.tabId, payment('90000000'));
  assert.deepEqual([r.success, r.state, r.tab.status], [false, 'failed', 'open']);
  e.settler.mode = 'ok';
  const r2 = await e.svc.settle(tab.tabId, payment('90000000'));
  assert.equal(r2.success, true);
});

test('crash after submit: the write-ahead hash survives a restart and the chain decides', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tab-'));
  const db = path.join(dir, 'tab.db');
  const e = setup({ db });
  const { tab, voucherTemplate: t } = await openTab(e);
  await verify(e, tab.tabId, await voucherFor(t, 1, 90n * PRICE), 90n * PRICE);
  e.settler.mode = 'lost_after_submit';
  const r = await e.svc.settle(tab.tabId, payment('90000000'));
  assert.deepEqual([r.success, r.state], [false, 'submitted']);
  const hash = e.settler.submitted[0];
  assert.equal(r.transaction, hash);
  e.store.close();

  // "Restart": a new service on the same file. The transfer finalized while we were down.
  const e2 = setup({ db });
  e2.ledger.tabs = e.ledger.tabs;
  assert.equal(e2.svc.get(tab.tabId).status, 'settling');
  const blocked = await verify(e2, tab.tabId, await voucherFor(t, 2, 91n * PRICE));
  assert.equal(!blocked.isValid && blocked.invalidReason, 'tab_not_open', 'no new credit while a settlement is in flight');
  e2.txs.set(hash, 'pending');
  await e2.svc.tick();
  assert.equal(e2.svc.get(tab.tabId).status, 'settling', 'pending stays pending');
  e2.txs.set(hash, 'finalized');
  await e2.svc.tick();
  const s = e2.svc.get(tab.tabId);
  assert.deepEqual([s.status, s.settled, s.settlement?.txHash], ['settled', '90000000', hash]);
  fs.rmSync(dir, { recursive: true });
});

test('a submitted settlement that the chain never saw is released after its expiry', async () => {
  const e = setup();
  const { tab, voucherTemplate: t } = await openTab(e);
  await verify(e, tab.tabId, await voucherFor(t, 1, 90n * PRICE), 90n * PRICE);
  e.settler.mode = 'lost_after_submit';
  await e.svc.settle(tab.tabId, payment('90000000'));
  e.clock.advance((2_000_000_000 - 1_800_000_000 + 61) * 1000);
  await e.svc.tick();
  const s = e.svc.get(tab.tabId);
  assert.deepEqual([s.status, s.settlement?.state], ['open', 'failed']);
});

test('delinquency (D-024): requests during grace, then the latest voucher and markDelinquent go on chain', async () => {
  const e = setup();
  const { tab, voucherTemplate: t } = await openTab(e);
  for (let i = 1; i <= 3; i++) await verify(e, tab.tabId, await voucherFor(t, i, BigInt(i) * 30n * PRICE), 30n * PRICE);
  e.clock.advance(3600_000);
  assert.deepEqual((await e.svc.tick()).map((a) => a.action), ['settlement_requested_1']);
  assert.deepEqual(await e.svc.tick(), [], 'no burst');
  e.clock.advance(5 * 60_000);
  assert.deepEqual((await e.svc.tick()).map((a) => a.action), ['settlement_requested_2']);
  e.clock.advance(5 * 60_000);
  assert.deepEqual((await e.svc.tick()).map((a) => a.action), ['delinquent_unreachable']);
  assert.deepEqual(e.ledger.writes, ['openTab', 'recordVoucher', 'markDelinquent']);
  const onChain = e.ledger.tabs.get(tab.tabId)!;
  assert.deepEqual([onChain.seq, onChain.cumulativeAmount, onChain.delinquent?.outstanding], [3n, 90_000_000n, 90_000_000n]);
  assert.equal(e.svc.get(tab.tabId).status, 'delinquent');
  assert.deepEqual(await e.svc.tick(), [], 'terminal');
});

test('delinquency waits for the contract clock when the local clock is ahead', async () => {
  const e = setup();
  const { tab, voucherTemplate: t } = await openTab(e);
  await verify(e, tab.tabId, await voucherFor(t, 1, 90n * PRICE), 90n * PRICE);
  e.clock.advance(3600_000);
  await e.svc.tick();
  e.clock.advance(5 * 60_000);
  await e.svc.tick();
  e.clock.advance(5 * 60_000);
  // Pretend block time lags: the fake ledger reads a clock 10 s behind.
  const lag = new FakeLedger(() => e.clock.now() - 10_000);
  lag.tabs = e.ledger.tabs;
  (e.svc as any).d.ledger = lag;
  assert.deepEqual((await e.svc.tick()).map((a) => a.action), ['waiting_for_block_time']);
  e.clock.advance(10_000);
  assert.deepEqual((await e.svc.tick()).map((a) => a.action), ['delinquent_unreachable']);
});

test('an agent that tried to settle during grace is recorded as unresponsive', async () => {
  const e = setup();
  const { tab, voucherTemplate: t } = await openTab(e);
  await verify(e, tab.tabId, await voucherFor(t, 1, 90n * PRICE), 90n * PRICE);
  e.clock.advance(3600_000 + 1000);
  e.settler.mode = 'reject_unsent';
  await e.svc.settle(tab.tabId, payment('90000000'));
  e.clock.advance(600_000);
  const acts = (await e.svc.tick()).map((a) => a.action);
  assert.deepEqual(acts, ['delinquent_unresponsive']);
});

test('a tab with nothing owed closes at its due date without any ledger write', async () => {
  const e = setup();
  const { tab } = await openTab(e);
  e.clock.advance(3600_000);
  assert.deepEqual((await e.svc.tick()).map((a) => a.action), ['closed_nothing_due']);
  assert.deepEqual(e.ledger.writes, ['openTab']);
});

test('a seller can ask for the latest voucher on chain at any time; asking twice writes once', async () => {
  const e = setup();
  const { tab, voucherTemplate: t } = await openTab(e);
  await verify(e, tab.tabId, await voucherFor(t, 1, PRICE));
  const a = await e.svc.recordLatest(tab.tabId);
  const b = await e.svc.recordLatest(tab.tabId);
  assert.ok(a.txHash);
  assert.equal(b.txHash, null);
  assert.deepEqual(e.ledger.writes, ['openTab', 'recordVoucher']);
});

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
import { LedgerRejected, type AgentRecord, type Ledger, type LedgerTab, type OnChainTerms } from '../src/ledger.ts';
import type { Notifier, TabDueEvent } from '../src/notify.ts';
import type { Registry, RegistryAgent } from '../src/registry.ts';
import { quoteFee } from '../src/settlement.ts';
import { DEFAULT_SERVICE_CONFIG, TabError, TabService, type ChainReader, type TxStatus } from '../src/service.ts';
import { TabStore } from '../src/store.ts';
import { signOpen, signVoucher, toWire, type AccountKeys, type SignedVoucher, type Voucher } from '../src/voucher.ts';

const fx = JSON.parse(fs.readFileSync(new URL('./fixtures.testnet.json', import.meta.url), 'utf8'));
const NET = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const rates = { euroPerEnergy: { numerator: 1n, denominator: 50000n }, microCcdPerEuro: { numerator: 4421020471681526080n, denominator: 13244492789n } };
const QUOTE = quoteFee(rates); // fee 4,239,269 µCCD, minimum 84,785,380 µCCD
const LIMIT = 100_000_000n;
const PRICE = 1_000_000n;
const TOKEN = 42n;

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
  agents = new Map<bigint, AgentRecord>();
  writes: string[] = [];
  opened: OnChainTerms[] = [];
  failOpen: 'reject' | 'network' | null = null;
  private clock: () => number;
  constructor(clock: () => number) { this.clock = clock; }
  private w(name: string) { this.writes.push(name); return { txHash: crypto.randomBytes(32).toString('hex'), energy: 1n, fee: 1n }; }
  async openTab(t: OnChainTerms) {
    if (this.failOpen === 'reject') throw new LedgerRejected('openTab', 'BadTerms');
    if (t.dueAt <= this.clock() / 1000) throw new LedgerRejected('openTab', 'BadTerms');
    if (this.tabs.has(t.tabId)) throw new LedgerRejected('openTab', 'TabExists');
    this.opened.push(t);
    const a = this.agents.get(t.agentToken) ?? { tabsOpened: 0n, delinquencies: 0n, delinquentOutstanding: 0n, lastDelinquentTab: null };
    this.agents.set(t.agentToken, { ...a, tabsOpened: a.tabsOpened + 1n });
    this.tabs.set(t.tabId, { agentToken: t.agentToken, agent: t.agent, owner: t.owner, payTo: t.payTo, asset: t.asset, limit: t.limit, seq: 0n, cumulativeAmount: 0n, dueAt: BigInt(t.dueAt), graceSeconds: BigInt(t.graceSeconds), settledAmount: 0n, delinquent: null });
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
  failRecordSettlement = false;
  async recordSettlement(tabId: string, amount: bigint) {
    if (this.failRecordSettlement) throw new Error('node down');
    const t = this.tabs.get(tabId)!;
    if (amount === 0n || t.settledAmount + amount > t.cumulativeAmount) throw new LedgerRejected('recordSettlement', 'SettlementTooLarge');
    t.settledAmount += amount;
    if (t.delinquent) {
      const a = this.agents.get(t.agentToken)!;
      this.agents.set(t.agentToken, { ...a, delinquentOutstanding: a.delinquentOutstanding > amount ? a.delinquentOutstanding - amount : 0n });
    }
    return this.w('recordSettlement');
  }
  async markDelinquent(tabId: string, kind: 'unreachable' | 'unresponsive') {
    const t = this.tabs.get(tabId)!;
    const now = BigInt(Math.floor(this.clock() / 1000));
    if (t.delinquent) throw new LedgerRejected('markDelinquent', 'AlreadyDelinquent');
    if (now < t.dueAt + t.graceSeconds) throw new LedgerRejected('markDelinquent', 'GraceNotOver');
    const outstanding = t.cumulativeAmount - t.settledAmount;
    if (outstanding === 0n) throw new LedgerRejected('markDelinquent', 'NothingOutstanding');
    t.delinquent = { kind, at: now, outstanding };
    const a = this.agents.get(t.agentToken)!;
    this.agents.set(t.agentToken, { ...a, delinquencies: a.delinquencies + 1n, delinquentOutstanding: a.delinquentOutstanding + outstanding, lastDelinquentTab: tabId });
    return this.w('markDelinquent');
  }
  async viewTab(tabId: string) { return this.tabs.get(tabId) ?? null; }
  failViewAgent = false;
  async viewAgent(token: bigint) { if (this.failViewAgent) throw new Error('node down'); return this.agents.get(token) ?? null; }
}

class FakeSettler implements Settler {
  readonly sponsor = fx.sponsor;
  mode: 'ok' | 'reject_unsent' | 'lost_after_submit' | 'hash_mismatch' = 'ok';
  /** Nonce of the agent's transfer, as the write-ahead hook reports it. */
  nonce: number | null = 5;
  submitted: string[] = [];
  requirements(amount: bigint, payTo: string, asset: string): ExactRequirements {
    return { scheme: 'exact', network: NET, amount: amount.toString(), asset, payTo, maxTimeoutSeconds: 300, extra: { feePayer: this.sponsor } };
  }
  async verify(p: any, req: ExactRequirements) {
    if (p.amount !== req.amount) return { isValid: false, invalidReason: 'amount_mismatch', payer: p.payer };
    return { isValid: true, payer: p.payer };
  }
  async settle(p: any, _req: ExactRequirements, beforeSubmit: (h: string, e: number, n: number | null) => void) {
    if (this.mode === 'reject_unsent') return { success: false, transaction: '', errorReason: 'submission_failed: nonce' };
    let h = crypto.createHash('sha256').update(JSON.stringify(p)).digest('hex');
    beforeSubmit(h, 2_000_000_000, this.nonce);
    if (this.mode === 'hash_mismatch') {
      // writeAheadSubmit: the node reported another hash; the hook runs again with it (D-030).
      h = crypto.createHash('sha256').update(h).digest('hex');
      beforeSubmit(h, 2_000_000_000, this.nonce);
    }
    this.submitted.push(h);
    if (this.mode === 'lost_after_submit') return { success: false, transaction: h, errorReason: 'finalization_failed: deadline' };
    return { success: true, transaction: h, payer: p.payer };
  }
}

class FakeRegistry implements Registry {
  readonly address = '12802,0';
  agents = new Map<bigint, RegistryAgent>([[TOKEN, { tokenId: TOKEN, owner: fx.agent, agentWallet: null, status: 'Active' }]]);
  down = false;
  reads = 0;
  async agent(id: bigint) { this.reads++; if (this.down) throw new Error('node down'); return this.agents.get(id) ?? null; }
}

class FakeNotifier implements Notifier {
  sent: { url: string; event: TabDueEvent }[] = [];
  ok = true;
  async notify(url: string, event: TabDueEvent) { this.sent.push({ url, event }); return this.ok ? { delivered: true, status: 204 } : { delivered: false, error: 'connect ECONNREFUSED' }; }
}

function setup(opts: { eligible?: boolean; db?: string; config?: Partial<typeof DEFAULT_SERVICE_CONFIG> } = {}) {
  let now = 1_800_000_000_000;
  const clock = { now: () => now, advance: (ms: number) => { now += ms; } };
  const ledger = new FakeLedger(clock.now);
  const settler = new FakeSettler();
  const txs = new Map<string, TxStatus>();
  const registry = new FakeRegistry();
  const notifier = new FakeNotifier();
  const asked: string[] = [];
  const nonce = { next: 5 };
  const chain: ChainReader = {
    nextNonce: async () => nonce.next,
    ownerVerdict: async (owner) => (asked.push(owner), opts.eligible === false)
      ? { eligible: false, reasons: ['credential_expires_before_settlement', 'not_enough_valid_credentials'], validCredentials: 0, threshold: 1, earliestValidTo: null }
      : { eligible: true, reasons: [], validCredentials: 1, threshold: 1, earliestValidTo: '202711' },
    accountKeys: async () => agentKeys,
    feeQuote: async () => QUOTE,
    transactionStatus: async (h) => txs.get(h) ?? 'absent',
  };
  const store = new TabStore(opts.db ?? ':memory:');
  const svc = new TabService({ store, chain, registry, ledger, settler, notifier, now: clock.now, config: { ...DEFAULT_SERVICE_CONFIG, ...opts.config, network: NET } });
  return { svc, store, ledger, settler, clock, txs, chain, registry, notifier, asked, nonce };
}

type Env = ReturnType<typeof setup>;
let openSeq = 0;
/** The open terms an agent signs for this request (x402-tab-open/1), as the facilitator rebuilds them. */
function openTerms(e: Env, req: any, expiry: number) {
  let notifyUrl = '';
  if (typeof req.notifyUrl === 'string') { try { notifyUrl = new URL(req.notifyUrl).toString(); } catch { notifyUrl = req.notifyUrl; } }
  return {
    network: NET, ledger: e.ledger.address, agent: req.agent, agentToken: String(req.agentTokenId ?? (req.agentBadge ? 42 : '')), payTo: req.payTo,
    asset: req.asset ?? 'CCD', limit: String(req.limit), dueInSeconds: req.dueInSeconds ?? DEFAULT_SERVICE_CONFIG.defaultDueSeconds,
    graceSeconds: req.graceSeconds ?? DEFAULT_SERVICE_CONFIG.defaultGraceSeconds, notifyUrl, rolloverFrom: req.rolloverFrom ?? '', openKey: req.openKey, expiry,
  };
}
async function authorize(e: Env, req: any, over: Record<string, unknown> = {}) {
  const expiry = Math.floor(e.clock.now() / 1000) + 300;
  return { expiry, signature: await signOpen({ ...openTerms(e, req, expiry), ...over } as any, signer) };
}
/** Open a tab as the agent would: the request plus its signature over the open terms. */
async function openTab(e: Env, extra: Record<string, unknown> = {}) {
  const req: any = { agent: fx.agent, agentTokenId: TOKEN.toString(), payTo: fx.seller, limit: LIMIT.toString(), dueInSeconds: 3600, graceSeconds: 600, ...extra };
  if (req.openKey === undefined) req.openKey = `open-key-${++openSeq}`;
  if (req.authorization === undefined) req.authorization = await authorize(e, req);
  return e.svc.open(req);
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

test('open: refuses a claimed owner that is not the registry owner, a limit below the minimum, and bad terms', async () => {
  const e = setup();
  await assert.rejects(openTab(e, { owner: fx.sponsor }), (err: TabError) => err.code === 'owner_mismatch' && err.status === 400);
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
  lag.agents = e.ledger.agents;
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

// ---------------------------------------------------------------- registry (D-026, D-009)
test('registry: unknown, revoked or unbound agents are refused before anything is written; a registry error fails closed', async () => {
  const e = setup();
  await assert.rejects(openTab(e, { agentTokenId: '7' }), (err: TabError) => err.code === 'agent_not_registered' && err.status === 403);
  e.registry.agents.set(TOKEN, { tokenId: TOKEN, owner: fx.agent, agentWallet: null, status: 'Revoked' });
  await assert.rejects(openTab(e), (err: TabError) => err.code === 'agent_revoked');
  e.registry.agents.set(TOKEN, { tokenId: TOKEN, owner: fx.sponsor, agentWallet: fx.seller, status: 'Active' });
  await assert.rejects(openTab(e), (err: TabError) => err.code === 'agent_not_bound');
  e.registry.down = true;
  await assert.rejects(openTab(e), (err: TabError) => err.code === 'registry_unavailable' && err.status === 503);
  await assert.rejects(openTab(e, { agentTokenId: undefined }), (err: TabError) => err.code === 'bad_request');
  assert.deepEqual(e.ledger.writes, []);
  assert.deepEqual(e.asked, [], 'no identity check for an agent the registry does not vouch for');
});

test('registry: an agent with its own wallet account is backed by the registry owner, and the ledger gets token and owner', async () => {
  const e = setup();
  e.registry.agents.set(TOKEN, { tokenId: TOKEN, owner: fx.sponsor, agentWallet: fx.agent, status: 'Active' });
  const r = await openTab(e);
  assert.deepEqual([r.tab.owner, r.tab.agent, r.tab.agentToken], [fx.sponsor, fx.agent, '42']);
  assert.deepEqual(e.asked, [fx.sponsor], 'the identity checked is the registry owner, not the agent account');
  assert.deepEqual([e.ledger.opened[0].agentToken, e.ledger.opened[0].owner], [TOKEN, fx.sponsor]);
  assert.equal(e.store.get(r.tab.tabId)!.binding, 'agent_wallet');
});

test('registry: a badge (CIS-2 token address) works as the agent reference; one for another registry is refused', async () => {
  const e = setup();
  const r = await openTab(e, { agentTokenId: undefined, agentBadge: 'JyP9UgNRAN9MhhXHfGpp3' }); // (12802,0) token 42
  assert.equal(r.tab.agentToken, '42');
  await assert.rejects(openTab(e, { agentTokenId: undefined, agentBadge: 'Mf22soLh1NuZYFgBK8iSs' }), (err: TabError) => err.code === 'bad_request' && /10082,0/.test(err.message));
});

test('registry: a revoked agent loses credit on its next voucher; so does one whose token changed owner', async () => {
  const e = setup();
  const { tab, voucherTemplate: t } = await openTab(e);
  assert.equal((await verify(e, tab.tabId, await voucherFor(t, 1, PRICE))).isValid, true);
  e.registry.agents.set(TOKEN, { tokenId: TOKEN, owner: fx.agent, agentWallet: null, status: 'Revoked' });
  const r = await verify(e, tab.tabId, await voucherFor(t, 2, 2n * PRICE));
  assert.equal(!r.isValid && r.invalidReason, 'agent_revoked');
  e.registry.agents.set(TOKEN, { tokenId: TOKEN, owner: fx.sponsor, agentWallet: fx.agent, status: 'Active' });
  const r2 = await verify(e, tab.tabId, await voucherFor(t, 2, 2n * PRICE));
  assert.equal(!r2.isValid && r2.invalidReason, 'agent_not_bound');
  e.registry.down = true;
  const r3 = await verify(e, tab.tabId, await voucherFor(t, 2, 2n * PRICE));
  assert.equal(!r3.isValid && r3.invalidReason, 'registry_unavailable');
  assert.equal(e.svc.get(tab.tabId).cumulativeAmount, PRICE.toString());
});

test('ledger record: unpaid delinquent debt on the ledger stops new credit for that agent; a read error fails closed', async () => {
  const e = setup();
  e.ledger.agents.set(TOKEN, { tabsOpened: 1n, delinquencies: 1n, delinquentOutstanding: 9_832_950n, lastDelinquentTab: 'ab'.repeat(16) });
  await assert.rejects(openTab(e), (err: TabError) => err.code === 'agent_delinquent' && err.details.delinquentOutstanding === '9832950');
  e.ledger.agents.set(TOKEN, { tabsOpened: 1n, delinquencies: 1n, delinquentOutstanding: 0n, lastDelinquentTab: 'ab'.repeat(16) });
  assert.equal((await openTab(e)).created, true, 'a delinquency that was paid late does not block');
  e.ledger.failViewAgent = true;
  await assert.rejects(openTab(e), (err: TabError) => err.code === 'chain_unavailable');
});

// ---------------------------------------------------------------- exposure (D-012)
test('exposure: one owner identity gets at most maxOwnerExposure across its tabs; settling frees it', async () => {
  const e = setup({ config: { maxOwnerExposure: atomic(150_000_000n) } });
  const a = await openTab(e);
  await assert.rejects(openTab(e), (err: TabError) => err.code === 'owner_exposure_exceeded' && err.details.exposure === '100000000');
  await verify(e, a.tab.tabId, await voucherFor(a.voucherTemplate, 1, 90n * PRICE), 90n * PRICE);
  await e.svc.settle(a.tab.tabId, payment('90000000'));
  assert.equal((await openTab(e)).created, true);
});

// ---------------------------------------------------------------- push channel and contact (D-022)
test('notify: each settlement request is POSTed to the tab webhook; delivery is logged but is not contact', async () => {
  const e = setup();
  const { tab, voucherTemplate: t } = await openTab(e, { notifyUrl: 'https://agent.example/due' });
  await verify(e, tab.tabId, await voucherFor(t, 1, 90n * PRICE), 90n * PRICE);
  e.clock.advance(3600_000);
  await e.svc.tick();
  assert.equal(e.notifier.sent.length, 1);
  assert.deepEqual(e.notifier.sent[0], { url: 'https://agent.example/due', event: { type: 'tab_due', tabId: tab.tabId, attempt: 1, outstanding: '90000000', asset: 'CCD', dueAt: tab.dueAt, graceEndsAt: tab.dueAt + 600, settlementPath: `/tabs/${tab.tabId}/settlement` } });
  e.notifier.ok = false;
  e.clock.advance(5 * 60_000);
  await e.svc.tick();
  assert.deepEqual(e.svc.events(tab.tabId).filter((x) => /notif/.test(x.type)).map((x) => x.type), ['notified', 'notify_failed']);
  e.clock.advance(5 * 60_000);
  assert.deepEqual((await e.svc.tick()).map((a) => a.action), ['delinquent_unreachable'], 'a delivered webhook proves nothing about the agent');
});

test('notify: the webhook must be https, or http on loopback, without credentials', async () => {
  const e = setup();
  for (const bad of ['http://example.com/x', 'ftp://127.0.0.1/', 'https://u:p@example.com/', 'not a url', 'http://127.0.0.1:2019/stop', 'https://169.254.169.254/latest']) {
    await assert.rejects(openTab(e, { notifyUrl: bad }), (err: TabError) => err.code === 'bad_request', bad);
  }
  assert.equal((await openTab(e, { notifyUrl: 'https://agent.example/hooks/tab' })).created, true);
});

test('contact: a new signed voucher after the due date counts as contact (unresponsive); a replayed old one does not', async () => {
  const replay = setup();
  const a = await openTab(replay);
  const v1 = await voucherFor(a.voucherTemplate, 1, 90n * PRICE);
  await verify(replay, a.tab.tabId, v1, 90n * PRICE);
  replay.clock.advance(3600_000 + 1000);
  assert.equal((await verify(replay, a.tab.tabId, v1)).isValid, false);
  replay.clock.advance(600_000);
  assert.deepEqual((await replay.svc.tick()).map((x) => x.action), ['delinquent_unreachable'], 'the seller holds old vouchers; replaying one is not the agent');

  const e = setup();
  const b = await openTab(e);
  await verify(e, b.tab.tabId, await voucherFor(b.voucherTemplate, 1, 90n * PRICE), 90n * PRICE);
  e.clock.advance(3600_000 + 1000);
  const late = await verify(e, b.tab.tabId, await voucherFor(b.voucherTemplate, 2, 91n * PRICE));
  assert.equal(!late.isValid && late.invalidReason, 'tab_due', 'still no new credit');
  assert.ok(e.svc.events(b.tab.tabId).some((x) => x.type === 'agent_seen'));
  assert.equal(e.svc.get(b.tab.tabId).cumulativeAmount, (90n * PRICE).toString());
  e.clock.advance(600_000);
  assert.deepEqual((await e.svc.tick()).map((x) => x.action), ['delinquent_unresponsive']);
});

// ---------------------------------------------------------------- nonce check (D-030)
test('nonce check: an unseen settlement whose nonce the agent has since used is held for review, not reopened', async () => {
  const e = setup();
  const { tab, voucherTemplate: t } = await openTab(e);
  await verify(e, tab.tabId, await voucherFor(t, 1, 90n * PRICE), 90n * PRICE);
  e.settler.mode = 'lost_after_submit';
  await e.svc.settle(tab.tabId, payment('90000000'));
  e.nonce.next = 6; // nonce 5 was used: a transaction with it finalized, maybe ours under another hash
  e.clock.advance((2_000_000_000 - 1_800_000_000 + 61) * 1000);
  await e.svc.tick();
  const s = e.svc.get(tab.tabId);
  assert.deepEqual([s.status, s.phase], ['held', 'held']);
  const ev = e.svc.events(tab.tabId).at(-1)!;
  assert.deepEqual([ev.type, (ev.data as any).reason, (ev.data as any).txNonce, (ev.data as any).agentNextNonce], ['held_for_review', 'nonce_used', 5, 6]);
  const same = await e.svc.settle(tab.tabId, payment('90000000'));
  assert.deepEqual([same.success, same.errorReason], [false, 'held_for_review'], 'a repeat of the held payment is answered, not resent');
  await assert.rejects(e.svc.settle(tab.tabId, payment('89000000')), (err: TabError) => err.code === 'held_for_review');
  assert.deepEqual(await e.svc.tick(), [], 'the scheduler leaves a held tab alone');
  assert.equal(e.settler.submitted.length, 1, 'never asked to pay twice');
});

test('nonce check: an unknown transaction nonce also holds the tab (fail safe)', async () => {
  const e = setup();
  const { tab, voucherTemplate: t } = await openTab(e);
  await verify(e, tab.tabId, await voucherFor(t, 1, 90n * PRICE), 90n * PRICE);
  e.settler.mode = 'lost_after_submit';
  e.settler.nonce = null;
  await e.svc.settle(tab.tabId, payment('90000000'));
  e.clock.advance((2_000_000_000 - 1_800_000_000 + 61) * 1000);
  await e.svc.tick();
  assert.equal(e.svc.get(tab.tabId).status, 'held');
});

test('write-ahead: when the node reports a different hash, the node hash replaces the precomputed one and the settlement completes', async () => {
  const e = setup();
  const { tab, voucherTemplate: t } = await openTab(e);
  await verify(e, tab.tabId, await voucherFor(t, 1, 90n * PRICE), 90n * PRICE);
  e.settler.mode = 'hash_mismatch';
  const r = await e.svc.settle(tab.tabId, payment('90000000'));
  assert.deepEqual([r.success, r.tab.status], [true, 'settled']);
  const submitting = e.svc.events(tab.tabId).filter((x) => x.type === 'settlement_submitting').map((x) => (x.data as any).txHash);
  assert.equal(submitting.length, 2);
  assert.equal(r.tab.settlement?.txHash, submitting[1]);
});

// ---------------------------------------------------------------- rollover (D-028)
async function dueTabWithSmallDebt(e: Env, amount = 10n * PRICE) {
  const a = await openTab(e);
  await verify(e, a.tab.tabId, await voucherFor(a.voucherTemplate, 1, amount), amount);
  e.clock.advance(3600_000);
  return a;
}
async function carryVoucher(e: Env, from: { tab: { tabId: string } }, tabId: string, amount: bigint, over: Partial<Voucher> = {}) {
  return toWire(await signVoucher({ network: NET, ledger: '13057,0', tabId, agent: fx.agent, payTo: fx.seller, asset: 'CCD', seq: 1, cumulativeAmount: atomic(amount), expiry: 2_000_000_000, ...over }, signer));
}

test('rollover: a small debt at the due date moves to a new tab, acknowledged by an agent-signed voucher there', async () => {
  const e = setup();
  const a = await dueTabWithSmallDebt(e);
  const newId = crypto.randomBytes(16).toString('hex');
  const r = await openTab(e, { rolloverFrom: a.tab.tabId, tabId: newId, carryVoucher: await carryVoucher(e, a, newId, 10n * PRICE) });
  assert.deepEqual([r.created, r.tab.tabId, r.tab.status, r.tab.seq, r.tab.cumulativeAmount, r.tab.carried], [true, newId, 'open', 1, '10000000', { fromTab: a.tab.tabId, amount: '10000000' }]);
  const old = e.svc.get(a.tab.tabId);
  assert.deepEqual([old.status, old.rolledInto], ['rolled_over', newId]);
  await assert.rejects(e.svc.settle(a.tab.tabId, payment('10000000')), (err: TabError) => err.code === 'tab_not_open' && err.details.rolledInto === newId);
  // The next call on the new tab builds on the carried total.
  const next = await verify(e, newId, await voucherFor(r.voucherTemplate, 2, 11n * PRICE));
  assert.equal(next.isValid, true);
  assert.deepEqual(await e.svc.tick(), [], 'the old tab is out of the schedule');
  const again = await openTab(e, { rolloverFrom: a.tab.tabId, tabId: newId, carryVoucher: await carryVoucher(e, a, newId, 10n * PRICE) });
  assert.deepEqual([again.created, again.tab.tabId], [false, newId], 'a retried rollover returns the same tab');
});

test('rollover: refused before the due date, for a debt worth settling, or with a wrong or forged carry voucher', async () => {
  const e = setup();
  const early = await openTab(e);
  await verify(e, early.tab.tabId, await voucherFor(early.voucherTemplate, 1, 10n * PRICE), 10n * PRICE);
  const id = () => crypto.randomBytes(16).toString('hex');
  let n = id();
  await assert.rejects(openTab(e, { rolloverFrom: early.tab.tabId, tabId: n, carryVoucher: await carryVoucher(e, early, n, 10n * PRICE) }), (err: TabError) => err.code === 'rollover_not_allowed');

  const big = setup();
  const b = await dueTabWithSmallDebt(big, 90n * PRICE);
  n = id();
  await assert.rejects(openTab(big, { rolloverFrom: b.tab.tabId, tabId: n, carryVoucher: await carryVoucher(big, b, n, 90n * PRICE) }), (err: TabError) => err.code === 'rollover_not_allowed' && /worth settling/.test(err.message));

  const s = setup();
  const c = await dueTabWithSmallDebt(s);
  n = id();
  await assert.rejects(openTab(s, { rolloverFrom: c.tab.tabId, tabId: n, carryVoucher: await carryVoucher(s, c, n, 9n * PRICE) }), (err: TabError) => err.code === 'bad_carry_voucher');
  await assert.rejects(openTab(s, { rolloverFrom: c.tab.tabId, tabId: n, carryVoucher: await carryVoucher(s, c, id(), 10n * PRICE) }), (err: TabError) => err.code === 'bad_carry_voucher');
  const forged = await carryVoucher(s, c, n, 10n * PRICE);
  (forged as any).signature = toWire(await signVoucher({ ...fromWireLike(forged), cumulativeAmount: atomic(1n) }, signer)).signature;
  await assert.rejects(openTab(s, { rolloverFrom: c.tab.tabId, tabId: n, carryVoucher: forged }), (err: TabError) => err.code === 'invalid_signature');
  await assert.rejects(openTab(s, { tabId: n }), (err: TabError) => err.code === 'bad_request', 'tabId only with rolloverFrom');
  assert.equal(s.svc.get(c.tab.tabId).status, 'open', 'the old tab is untouched by refused rollovers');
});

test('rollover: if the new tab never reaches the ledger, the old tab gets its debt back', async () => {
  const e = setup();
  const a = await dueTabWithSmallDebt(e);
  const newId = crypto.randomBytes(16).toString('hex');
  e.ledger.failOpen = 'reject';
  await assert.rejects(openTab(e, { rolloverFrom: a.tab.tabId, tabId: newId, carryVoucher: await carryVoucher(e, a, newId, 10n * PRICE) }), (err: TabError) => err.code === 'ledger_refused');
  assert.deepEqual([e.svc.get(newId).status, e.svc.get(a.tab.tabId).status], ['failed', 'open']);
  assert.ok(e.svc.events(a.tab.tabId).some((x) => x.type === 'rollover_undone'));
});

function fromWireLike(w: any): Voucher {
  return { ...w.voucher, cumulativeAmount: atomic(w.voucher.cumulativeAmount) };
}

// ---------------------------------------------------------------- late payment after delinquency
test('late payment: a delinquent tab can still be paid in full; the ledger records it and the agent gets credit again', async () => {
  const e = setup();
  const { tab, voucherTemplate: t } = await openTab(e);
  await verify(e, tab.tabId, await voucherFor(t, 1, 30n * PRICE), 30n * PRICE);
  e.clock.advance(3600_000 + 600_000);
  assert.deepEqual((await e.svc.tick()).map((a) => a.action), ['delinquent_unreachable']);
  await assert.rejects(openTab(e), (err: TabError) => err.code === 'agent_delinquent', 'blocked while the debt is unpaid');

  const info = await e.svc.settlementInfo(tab.tabId);
  assert.equal(info.required && info.paymentRequirements.amount, '30000000', 'the full debt, even below the minimum');
  e.ledger.failRecordSettlement = true;
  const r = await e.svc.settle(tab.tabId, payment('30000000'));
  assert.deepEqual([r.success, r.tab.status], [true, 'recording'], 'money moved; the ledger write is still owed');
  e.ledger.failRecordSettlement = false;
  assert.deepEqual((await e.svc.tick()).map((a) => a.action), ['recorded_late_settlement']);
  const s = e.svc.get(tab.tabId);
  assert.deepEqual([s.status, s.settled, s.ledgerWrites.map((w) => w.entrypoint)], ['settled', '30000000', ['recordVoucher', 'markDelinquent', 'recordSettlement']]);
  const onChain = e.ledger.tabs.get(tab.tabId)!;
  assert.deepEqual([onChain.settledAmount, onChain.delinquent?.kind], [30_000_000n, 'unreachable'], 'the delinquency stays on record');
  assert.equal(e.ledger.agents.get(TOKEN)!.delinquentOutstanding, 0n);
  assert.equal((await openTab(e)).created, true, 'paid up: credit again');
  assert.deepEqual(await e.svc.tick(), [], 'recording is idempotent and finished');
});

// ---------------------------------------------------------------- x402 lifecycle (genchi 27 Nov)
test('x402 lifecycle: a check (POST /verify) stores nothing; the store (POST /settle) does, and returns the commitment id', async () => {
  const e = setup();
  const { tab, voucherTemplate: t } = await openTab(e);
  const v1 = await voucherFor(t, 1, PRICE);
  const check = await e.svc.verify({ tabId: tab.tabId, price: PRICE.toString(), voucher: v1 }, { store: false });
  assert.deepEqual([check.isValid, check.isValid && check.commitment], [true, `13057,0/${tab.tabId}/1`]);
  assert.equal(e.svc.get(tab.tabId).seq, 0, 'a check does not move the tab');
  assert.equal(e.svc.events(tab.tabId).filter((x) => x.type === 'voucher').length, 0);
  const stored = await e.svc.verify({ tabId: tab.tabId, price: PRICE.toString(), voucher: v1 });
  assert.equal(stored.isValid && stored.applied, true);
  assert.equal(e.svc.get(tab.tabId).seq, 1);
  // The call for v2 failed after the check: the seller never settles it, so the agent's next voucher replaces it.
  const v2 = await voucherFor(t, 2, 2n * PRICE);
  assert.equal((await e.svc.verify({ tabId: tab.tabId, price: PRICE.toString(), voucher: v2 }, { store: false })).isValid, true);
  const v3 = await voucherFor(t, 3, 2n * PRICE);
  assert.equal((await e.svc.verify({ tabId: tab.tabId, price: PRICE.toString(), voucher: v3 })).isValid, true);
  assert.deepEqual([e.svc.get(tab.tabId).seq, e.svc.get(tab.tabId).cumulativeAmount], [3, (2n * PRICE).toString()], 'charged for two served calls, not three');
});

test('double spend: one voucher authorizes one call; calls in flight must not share a price; out-of-order settles are covered', async () => {
  const e = setup();
  const { tab, voucherTemplate: t } = await openTab(e);
  const check = (v: unknown) => e.svc.verify({ tabId: tab.tabId, price: PRICE.toString(), voucher: v }, { store: false });
  const settle = (v: unknown) => e.svc.verify({ tabId: tab.tabId, price: PRICE.toString(), voucher: v });
  const why = (r: any) => (r.isValid ? 'ok' : r.invalidReason);

  const v1 = await voucherFor(t, 1, PRICE);
  assert.equal(why(await check(v1)), 'ok');
  assert.equal(why(await check(v1)), 'voucher_pending', 'the same voucher on a second concurrent call');
  // A second call in flight must build on the reserved one, not on what is stored.
  assert.equal(why(await check(await voucherFor(t, 2, PRICE + 1n))), 'amount_insufficient', 'overlapping totals would pay two calls with one price');
  const v2 = await voucherFor(t, 2, 2n * PRICE);
  assert.equal(why(await check(v2)), 'ok');
  // Settled out of order: v2 first, then v1, which v2's total already includes.
  const s2 = await settle(v2), s1 = await settle(v1);
  assert.deepEqual([s2.isValid, s1.isValid, (s1 as any).superseded, (s1 as any).commitment], [true, true, true, `13057,0/${tab.tabId}/2`]);
  assert.equal(e.svc.get(tab.tabId).cumulativeAmount, (2n * PRICE).toString());
  assert.equal(why(await check(v2)), 'voucher_already_used', 'a stored voucher cannot pay for another call');
  assert.equal(why(await check(v1)), 'voucher_stale');
});

test('double spend: a reservation lapses, so a failed call frees its voucher\'s place', async () => {
  const e = setup();
  const { tab, voucherTemplate: t } = await openTab(e);
  const check = (v: unknown) => e.svc.verify({ tabId: tab.tabId, price: PRICE.toString(), voucher: v }, { store: false });
  assert.equal((await check(await voucherFor(t, 1, PRICE))).isValid, true);
  e.clock.advance(121_000);
  const again = await check(await voucherFor(t, 2, PRICE));
  assert.equal(again.isValid, true, 'after the reservation lapsed, the next voucher builds on what is stored');
});

test('cancel: a failed call releases its voucher, so the agent can sign the same place again at once', async () => {
  const e = setup();
  const { tab, voucherTemplate: t } = await openTab(e);
  const check = (v: unknown) => e.svc.verify({ tabId: tab.tabId, price: PRICE.toString(), voucher: v }, { store: false });
  const v1 = await voucherFor(t, 1, PRICE);
  assert.equal((await check(v1)).isValid, true);
  assert.equal((await check(v1)).isValid, false, 'still reserved');
  assert.deepEqual(await e.svc.release({ tabId: tab.tabId, voucher: v1 }), { released: true });
  assert.equal((await check(v1)).isValid, true, 'free again after cancel');
  assert.deepEqual(await e.svc.release({ tabId: tab.tabId, voucher: await voucherFor(t, 1, 2n * PRICE) }), { released: false }, 'only the exact voucher releases');
  assert.equal(e.svc.get(tab.tabId).seq, 0, 'nothing stored');
});

test('double spend: calls in flight may arrive out of order, but each keeps its own price gap', async () => {
  const e = setup();
  const { tab, voucherTemplate: t } = await openTab(e);
  const check = (v: unknown) => e.svc.verify({ tabId: tab.tabId, price: PRICE.toString(), voucher: v }, { store: false });
  const why = (r: any) => (r.isValid ? 'ok' : r.invalidReason);
  const v3 = await voucherFor(t, 3, 3n * PRICE), v1 = await voucherFor(t, 1, PRICE), v2 = await voucherFor(t, 2, 2n * PRICE);
  assert.equal(why(await check(v3)), 'ok', 'the third call arrives first');
  assert.equal(why(await check(v1)), 'ok');
  assert.equal(why(await check(await voucherFor(t, 2, 2n * PRICE + 1n))), 'amount_insufficient', 'would leave voucher 3 less than a price above it');
  assert.equal(why(await check(v2)), 'ok');
  for (const v of [v2, v3, v1]) assert.equal((await e.svc.verify({ tabId: tab.tabId, price: PRICE.toString(), voucher: v })).isValid, true);
  assert.deepEqual([e.svc.get(tab.tabId).seq, e.svc.get(tab.tabId).cumulativeAmount], [3, (3n * PRICE).toString()]);
});

// ---------------------------------------------------------------- chaos: the node is down (AGENT.md §7)
test('chaos: with the node unreachable every path fails closed, nothing is accepted and nothing is written', async () => {
  const e = setup();
  const { tab, voucherTemplate: t } = await openTab(e);
  await verify(e, tab.tabId, await voucherFor(t, 1, 90n * PRICE), 90n * PRICE);
  const down = async () => { throw new Error('UNAVAILABLE: No connection established'); };
  const writesBefore = [...e.ledger.writes];
  Object.assign(e.chain, { accountKeys: down, feeQuote: down, transactionStatus: down, nextNonce: down,
    ownerVerdict: async () => ({ eligible: false, reasons: [], validCredentials: 0, threshold: 0, earliestValidTo: null, error: 'UNAVAILABLE' }) });
  e.registry.down = true;
  e.ledger.failViewAgent = true;

  const v = await verify(e, tab.tabId, await voucherFor(t, 2, 91n * PRICE));
  assert.equal(!v.isValid && v.invalidReason, 'chain_unavailable', 'no keys, no credit');
  await assert.rejects(openTab(e), (err: TabError) => err.code === 'chain_unavailable' && /keys/.test(err.message), 'no keys, no signed open');
  e.chain.accountKeys = async () => agentKeys; // the keys come back; the registry is still down
  await assert.rejects(openTab(e), (err: TabError) => err.code === 'registry_unavailable' && err.status === 503);
  e.registry.down = false;
  await assert.rejects(openTab(e), (err: TabError) => err.code === 'chain_unavailable', 'ledger record unreadable');
  e.ledger.failViewAgent = false;
  await assert.rejects(openTab(e), (err: TabError) => err.code === 'owner_not_eligible' && err.details.error === 'UNAVAILABLE', 'identity unreadable means not eligible');
  await assert.rejects(e.svc.settlementInfo(tab.tabId), (err: TabError) => err.code === 'chain_unavailable');
  await assert.rejects(e.svc.settle(tab.tabId, payment('90000000')), (err: TabError) => err.code === 'chain_unavailable');
  assert.equal(e.svc.get(tab.tabId).cumulativeAmount, (90n * PRICE).toString());
  assert.deepEqual(e.ledger.writes, writesBefore);
  assert.equal(e.settler.submitted.length, 0);
});

test('chaos: a settlement in flight when the node goes down stays settling, then resolves when it is back', async () => {
  const e = setup();
  const { tab, voucherTemplate: t } = await openTab(e);
  await verify(e, tab.tabId, await voucherFor(t, 1, 90n * PRICE), 90n * PRICE);
  e.settler.mode = 'lost_after_submit';
  await e.svc.settle(tab.tabId, payment('90000000'));
  const status = e.chain.transactionStatus;
  e.chain.transactionStatus = async () => { throw new Error('UNAVAILABLE'); };
  e.clock.advance((2_000_000_000 - 1_800_000_000 + 61) * 1000); // even past the transfer's expiry
  await e.svc.tick();
  assert.equal(e.svc.get(tab.tabId).status, 'settling', 'no answer from the chain is not an answer: never reopened');
  e.chain.transactionStatus = status;
  e.txs.set(e.settler.submitted[0], 'finalized');
  await e.svc.tick();
  assert.equal(e.svc.get(tab.tabId).status, 'settled');
});

test('D-036: a reservation survives a restart, so a request in flight still cannot share its voucher', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tab-'));
  const db = path.join(dir, 'tab.db');
  const e = setup({ db });
  const { tab, voucherTemplate: t } = await openTab(e);
  const v1 = await voucherFor(t, 1, PRICE);
  assert.equal((await e.svc.verify({ tabId: tab.tabId, price: PRICE.toString(), voucher: v1 }, { store: false })).isValid, true);
  e.store.close();
  const e2 = setup({ db });
  const again = await e2.svc.verify({ tabId: tab.tabId, price: PRICE.toString(), voucher: v1 }, { store: false });
  assert.equal(!again.isValid && again.invalidReason, 'voucher_pending', 'still reserved after the restart');
  const overlap = await e2.svc.verify({ tabId: tab.tabId, price: PRICE.toString(), voucher: await voucherFor(t, 2, PRICE + 1n) }, { store: false });
  assert.equal(!overlap.isValid && overlap.invalidReason, 'amount_insufficient');
  assert.equal((await e2.svc.verify({ tabId: tab.tabId, price: PRICE.toString(), voucher: v1 })).isValid, true, 'and it settles after the restart');
  e2.store.close();
  fs.rmSync(dir, { recursive: true });
});

// ---------------------------------------------------------------- D-033: resolving a held tab
async function heldTab() {
  const e = setup();
  const { tab, voucherTemplate: t } = await openTab(e);
  await verify(e, tab.tabId, await voucherFor(t, 1, 90n * PRICE), 90n * PRICE);
  e.settler.mode = 'lost_after_submit';
  await e.svc.settle(tab.tabId, payment('90000000'));
  e.nonce.next = 6;
  e.clock.advance((2_000_000_000 - 1_800_000_000 + 61) * 1000);
  await e.svc.tick();
  assert.equal(e.svc.get(tab.tabId).status, 'held');
  const txs = new Map<string, any>();
  e.chain.transaction = async (h) => txs.get(h) ?? null;
  return { e, tabId: tab.tabId, txs };
}
const H = (c: string) => c.repeat(64);

test('D-033: a held tab resolves as paid only with the real transfer, checked on chain', async () => {
  const { e, tabId, txs } = await heldTab();
  txs.set(H('a'), { failed: false, sender: fx.agent, transfer: { to: fx.seller, amount: 89_000_000n } });
  txs.set(H('b'), { failed: false, sender: fx.agent, transfer: { to: fx.seller, amount: 90_000_000n } });
  await assert.rejects(e.svc.resolveHeld(tabId, { outcome: 'paid', txHash: H('a') }), (err: TabError) => err.code === 'not_the_settlement');
  await assert.rejects(e.svc.resolveHeld(tabId, { outcome: 'paid', txHash: H('c') }), (err: TabError) => err.code === 'tx_not_final');
  const s = await e.svc.resolveHeld(tabId, { outcome: 'paid', txHash: H('b') });
  assert.deepEqual([s.status, s.settled, s.settlement?.txHash], ['settled', '90000000', H('b')]);
  await assert.rejects(e.svc.resolveHeld(tabId, { outcome: 'paid', txHash: H('b') }), (err: TabError) => err.code === 'not_held');
});

test('D-033: a held tab reopens only if the nonce went to another transaction of the agent', async () => {
  const { e, tabId, txs } = await heldTab();
  txs.set(H('d'), { failed: false, sender: fx.seller, transfer: null });
  txs.set(H('e'), { failed: false, sender: fx.agent, transfer: { to: fx.seller, amount: 90_000_000n } });
  txs.set(H('f'), { failed: false, sender: fx.agent, transfer: { to: fx.sponsor, amount: 5n } });
  await assert.rejects(e.svc.resolveHeld(tabId, { outcome: 'not_sent', txHash: H('d') }), (err: TabError) => err.code === 'not_the_agents');
  await assert.rejects(e.svc.resolveHeld(tabId, { outcome: 'not_sent', txHash: H('e') }), (err: TabError) => err.code === 'is_the_settlement');
  const s = await e.svc.resolveHeld(tabId, { outcome: 'not_sent', txHash: H('f') });
  assert.deepEqual([s.status, s.settlement?.state], ['open', 'failed']);
  await assert.rejects(e.svc.resolveHeld(tabId, { outcome: 'maybe', txHash: H('f') }), (err: TabError) => err.code === 'bad_request');
});

// ---------------------------------------------------------------- signed open (30 Nov)
test('open: only the agent can open a tab in its name; the signature covers the terms; a replay returns the same tab', async () => {
  const e = setup();
  const base = { agent: fx.agent, agentTokenId: TOKEN.toString(), payTo: fx.seller, limit: LIMIT.toString(), dueInSeconds: 3600, graceSeconds: 600, openKey: 'signed-open-1' };
  await assert.rejects(e.svc.open({ ...base }), (err: TabError) => err.code === 'open_not_signed' && err.status === 401, 'no authorization');
  await assert.rejects(e.svc.open({ ...base, openKey: undefined, authorization: await authorize(e, base) }), (err: TabError) => err.code === 'bad_request' && /openKey/.test(err.message));
  // Signed for a smaller limit, sent with a larger one: refused.
  await assert.rejects(e.svc.open({ ...base, limit: (2n * LIMIT).toString(), authorization: await authorize(e, base) }), (err: TabError) => err.code === 'open_not_signed');
  // Signed by someone else (the seller's key stands in for a stranger).
  const stranger = buildBasicAccountSigner(keypair().signKey);
  const expiry = Math.floor(e.clock.now() / 1000) + 300;
  await assert.rejects(e.svc.open({ ...base, authorization: { expiry, signature: await signOpen(openTerms(e, base, expiry) as any, stranger) } }), (err: TabError) => err.code === 'open_not_signed');
  // Too far ahead, and expired.
  await assert.rejects(e.svc.open({ ...base, authorization: await authorize(e, base, { expiry: expiry + 3600 }) }), (err: TabError) => err.code === 'bad_request' || err.code === 'open_not_signed');
  const auth = await authorize(e, base);
  const r = await e.svc.open({ ...base, authorization: auth });
  assert.equal(r.created, true);
  const replay = await e.svc.open({ ...base, authorization: auth });
  assert.deepEqual([replay.created, replay.tab.tabId], [false, r.tab.tabId], 'a replayed signed open returns the same tab, it opens nothing new');
  e.clock.advance(301_000);
  await assert.rejects(e.svc.open({ ...base, openKey: 'signed-open-2', authorization: auth }), (err: TabError) => err.code === 'open_authorization_expired');
  assert.deepEqual(e.ledger.writes, ['openTab'], 'refused opens cost the operator nothing');
});

test('open: without requireSignedOpen (a closed deployment), an unsigned open still works', async () => {
  const e = setup({ config: { requireSignedOpen: false } });
  const r = await e.svc.open({ agent: fx.agent, agentTokenId: TOKEN.toString(), payTo: fx.seller, limit: LIMIT.toString(), dueInSeconds: 3600, graceSeconds: 600 });
  assert.equal(r.created, true);
});

test('notify: loopback webhooks only when the operator turns them on (local demos)', async () => {
  const off = setup();
  await assert.rejects(openTab(off, { notifyUrl: 'http://127.0.0.1:9/due' }), (err: TabError) => err.code === 'bad_request' && /loopback/.test(err.message));
  const on = setup({ config: { allowLoopbackWebhooks: true } });
  assert.equal((await openTab(on, { notifyUrl: 'http://127.0.0.1:9/due' })).created, true);
});

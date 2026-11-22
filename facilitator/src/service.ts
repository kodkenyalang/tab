// The tab service: the decision modules (eligibility, voucher, settlement, dunning) wired to durable
// state, the ledger contract and the settlement rail. D-022, D-024.
//
// Everything outside this file is injected (chain reads, ledger, settler, clock), so the whole flow
// runs in unit tests without a node. The HTTP layer (server.ts) only translates JSON.
//
// Rules this file keeps (AGENT.md §4, §8):
//   - one operation per tab at a time (a per-tab lock), so two vouchers cannot race;
//   - every endpoint is idempotent: a repeated open, voucher or settlement returns the first answer;
//   - state is written before any chain call it depends on, and a settlement hash before submission;
//   - a settlement is done at finality, never at submission;
//   - any read error refuses credit (fails closed).
import crypto from 'node:crypto';
import { atomic, type Atomic } from './amount.ts';
import * as D from './dunning.ts';
import type { Settler, ExactRequirements } from './exact.ts';
import { LedgerRejected, type Ledger } from './ledger.ts';
import { assertLimitCoversMinimum, decideSettlement, type FeeQuote, type SettleDecision } from './settlement.ts';
import type { TabRecord, TabStore } from './store.ts';
import { applyVoucher, fromWire, toWire, verifyVoucher, type AccountKeys, type TabTerms, type VoucherRefusal } from './voucher.ts';
import type { LiveVerdict } from './chain.ts';

export type TxStatus = 'pending' | 'finalized' | 'failed' | 'absent';

/** Read-only chain access the service needs. Implemented by GrpcChainReader in chain.ts. */
export interface ChainReader {
  ownerVerdict(owner: string, settleBy: Date, now: Date): Promise<LiveVerdict>;
  accountKeys(address: string): Promise<AccountKeys>;
  feeQuote(): Promise<FeeQuote>;
  transactionStatus(txHash: string): Promise<TxStatus>;
}

export type ServiceConfig = {
  network: string;
  /** Largest limit any tab may have, atomic units. */
  maxLimit: Atomic;
  /** Default and bounds for the tab period. */
  defaultDueSeconds: number;
  minDueSeconds: number;
  maxDueSeconds: number;
  defaultGraceSeconds: number;
  minGraceSeconds: number;
  /** Extra time a voucher must stay valid after due + grace, so it can be recorded at delinquency. */
  voucherExpiryMarginSeconds: number;
  assets: readonly string[];
};

export const DEFAULT_SERVICE_CONFIG: Omit<ServiceConfig, 'network'> = {
  maxLimit: atomic(1_000_000_000n), // 1,000 CCD
  defaultDueSeconds: 24 * 3600,
  minDueSeconds: 60,
  maxDueSeconds: 31 * 24 * 3600,
  defaultGraceSeconds: 72 * 3600,
  minGraceSeconds: 60,
  voucherExpiryMarginSeconds: 3600,
  assets: ['CCD'],
};

export type Deps = { store: TabStore; chain: ChainReader; ledger: Ledger; settler: Settler; now: () => number; config: ServiceConfig };

/** A refusal the caller can act on. `status` is the HTTP status the server uses. */
export class TabError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details: Record<string, unknown>;
  constructor(status: number, code: string, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export type OpenRequest = {
  agent: string;
  /** The account whose identity backs the tab. Until the registry check exists (D-026), it must be the agent account. */
  owner?: string;
  payTo: string;
  asset?: string;
  limit: string;
  dueInSeconds?: number;
  graceSeconds?: number;
  /** Optional idempotency key: the same key returns the same tab. */
  openKey?: string;
};

export type VerifyRequest = {
  tabId: string;
  /** Price of this call, atomic units. */
  price: string;
  voucher: unknown;
};

export type VerifyResult =
  | { isValid: true; payer: string; applied: boolean; tab: TabSummary }
  | { isValid: false; invalidReason: VoucherRefusal | 'unknown_tab' | 'tab_not_open' | 'tab_due' | 'chain_unavailable'; invalidMessage: string; payer?: string; tab?: TabSummary };

export type TabSummary = {
  tabId: string;
  status: TabRecord['status'];
  phase: D.DunningPhase | 'opening' | 'failed';
  network: string;
  ledger: string;
  agent: string;
  payTo: string;
  asset: string;
  limit: string;
  cumulativeAmount: string;
  settled: string;
  outstanding: string;
  remaining: string;
  seq: number;
  dueAt: number;
  graceSeconds: number;
  minVoucherExpiry: number;
  openTx: string | null;
  settlement: { amount: string; txHash: string | null; state: string } | null;
  ledgerWrites: TabRecord['ledgerWrites'];
};

export type SettlementInfo =
  | { required: false; reason: string; tab: TabSummary }
  | { required: true; decision: SettleDecision; paymentRequirements: ExactRequirements; tab: TabSummary };

const big = (s: string | null | undefined) => BigInt(s ?? '0');
const cumulative = (r: TabRecord) => big(r.latest?.voucher.cumulativeAmount);
const outstanding = (r: TabRecord) => cumulative(r) - big(r.settled);

/** Dunning policy for one tab: the tab's own grace period and the default request offsets that fit inside it. */
export function dunningPolicyFor(graceSeconds: number): D.DunningPolicy {
  const graceMs = graceSeconds * 1000;
  const p = { graceMs, retryOffsetsMs: D.DEFAULT_DUNNING_POLICY.retryOffsetsMs.filter((o) => o < graceMs) };
  D.assertDunningPolicy(p);
  return p;
}

export class TabService {
  private readonly locks = new Map<string, Promise<unknown>>();
  private readonly d: Deps;
  constructor(d: Deps) { this.d = d; }

  /** Run `fn` with this tab locked. Calls for one tab run in order; different tabs run in parallel. */
  private async locked<T>(tabId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(tabId) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    const tail = run.then(() => undefined, () => undefined);
    this.locks.set(tabId, tail);
    try { return await run; } finally { if (this.locks.get(tabId) === tail) this.locks.delete(tabId); }
  }

  private nowS = () => Math.floor(this.d.now() / 1000);

  summary(r: TabRecord): TabSummary {
    const cum = cumulative(r);
    const phase = r.status === 'opening' || r.status === 'failed' ? r.status : D.phaseOf(r.dunning, this.d.now(), dunningPolicyFor(r.graceSeconds));
    return {
      tabId: r.tabId, status: r.status, phase, network: r.network, ledger: r.ledger, agent: r.agent, payTo: r.payTo, asset: r.asset,
      limit: r.limit, cumulativeAmount: cum.toString(), settled: r.settled, outstanding: outstanding(r).toString(),
      remaining: (big(r.limit) - cum).toString(), seq: r.latest?.voucher.seq ?? 0, dueAt: r.dueAt, graceSeconds: r.graceSeconds,
      minVoucherExpiry: r.minVoucherExpiry, openTx: r.openTx,
      settlement: r.settlement ? { amount: r.settlement.amount, txHash: r.settlement.txHash, state: r.settlement.state } : null,
      ledgerWrites: r.ledgerWrites,
    };
  }

  get(tabId: string): TabSummary {
    const r = this.d.store.get(tabId);
    if (!r) throw new TabError(404, 'unknown_tab', `no tab ${tabId}`);
    return this.summary(r);
  }

  events(tabId: string) {
    if (!this.d.store.get(tabId)) throw new TabError(404, 'unknown_tab', `no tab ${tabId}`);
    return this.d.store.events(tabId);
  }

  // ---------------------------------------------------------------- open
  async open(req: OpenRequest): Promise<{ created: boolean; tab: TabSummary; voucherTemplate: Omit<TabTerms, 'limit'> & { minExpiry: number } }> {
    const c = this.d.config;
    const template = (r: TabRecord) => ({ network: r.network, ledger: r.ledger, tabId: r.tabId, agent: r.agent, payTo: r.payTo, asset: r.asset, minExpiry: r.minVoucherExpiry });
    if (req.openKey !== undefined) {
      if (typeof req.openKey !== 'string' || !/^[A-Za-z0-9_-]{8,64}$/.test(req.openKey)) throw new TabError(400, 'bad_request', 'openKey must be 8-64 letters, digits, _ or -');
      const prior = this.d.store.byOpenKey(req.openKey);
      if (prior) return { created: false, tab: this.summary(prior), voucherTemplate: template(prior) };
    }
    const asset = req.asset ?? 'CCD';
    if (!c.assets.includes(asset)) throw new TabError(400, 'unsupported_asset', `assets accepted: ${c.assets.join(', ')}`);
    let limit: Atomic;
    try { limit = atomic(String(req.limit)); } catch { throw new TabError(400, 'bad_request', 'limit must be a decimal string of atomic units'); }
    if (limit > c.maxLimit) throw new TabError(400, 'limit_too_high', `limit is capped at ${c.maxLimit}`);
    const dueIn = req.dueInSeconds ?? c.defaultDueSeconds;
    const grace = req.graceSeconds ?? c.defaultGraceSeconds;
    if (!Number.isSafeInteger(dueIn) || dueIn < c.minDueSeconds || dueIn > c.maxDueSeconds) throw new TabError(400, 'bad_request', `dueInSeconds must be ${c.minDueSeconds}..${c.maxDueSeconds}`);
    if (!Number.isSafeInteger(grace) || grace < c.minGraceSeconds) throw new TabError(400, 'bad_request', `graceSeconds must be at least ${c.minGraceSeconds}`);
    for (const k of ['agent', 'payTo'] as const) if (typeof req[k] !== 'string') throw new TabError(400, 'bad_request', `${k} is required`);
    if (req.agent === req.payTo) throw new TabError(400, 'bad_request', 'agent and payTo must differ');
    const owner = req.owner ?? req.agent;
    // Poka-yoke until the registry check exists (D-026): any other owner would be an unverified claim.
    if (owner !== req.agent) throw new TabError(400, 'owner_unverified', 'the owner must be the agent account until the registry owner check is built; the agent account carries its own identity credential');

    const now = this.d.now();
    const dueAt = Math.floor(now / 1000) + dueIn;
    const settleBy = new Date((dueAt + grace) * 1000);
    const verdict = await this.d.chain.ownerVerdict(owner, settleBy, new Date(now));
    if (!verdict.eligible) {
      throw new TabError(403, 'owner_not_eligible', 'the owner identity does not qualify for credit; pay per call instead', {
        reasons: verdict.reasons, validCredentials: verdict.validCredentials, threshold: verdict.threshold, ...(verdict.error ? { error: verdict.error } : {}),
      });
    }
    let quote: FeeQuote;
    try { quote = await this.d.chain.feeQuote(); } catch (e) { throw new TabError(503, 'chain_unavailable', `cannot read fee rates: ${(e as Error).message}`); }
    try { assertLimitCoversMinimum(limit, quote); } catch (e) { throw new TabError(400, 'limit_below_minimum', (e as Error).message, { minSettle: quote.minSettle.toString() }); }

    const tabId = crypto.randomBytes(16).toString('hex');
    const rec: TabRecord = {
      tabId, status: 'opening', network: c.network, ledger: this.d.ledger.address, agent: req.agent, owner, payTo: req.payTo, asset,
      limit: limit.toString(), dueAt, graceSeconds: grace, minVoucherExpiry: dueAt + grace + c.voucherExpiryMarginSeconds,
      openTx: null, latest: null, settled: '0', settlement: null, dunning: D.startDunning(dueAt * 1000), ledgerWrites: [],
      createdAt: now, updatedAt: now,
    };
    if (!this.d.store.insert(rec, req.openKey ?? null, { at: now, type: 'opening', data: { owner, verdict, quote } })) {
      const prior = req.openKey ? this.d.store.byOpenKey(req.openKey) : null;
      if (prior) return { created: false, tab: this.summary(prior), voucherTemplate: template(prior) };
      throw new TabError(409, 'conflict', 'tab id collision; retry');
    }
    return this.locked(tabId, async () => {
      try {
        const w = await this.d.ledger.openTab({ tabId, agent: rec.agent, payTo: rec.payTo, asset, limit, dueAt, graceSeconds: grace });
        rec.status = 'open'; rec.openTx = w.txHash; rec.updatedAt = this.d.now();
        this.d.store.save(rec, { at: rec.updatedAt, type: 'opened', data: w });
      } catch (e) {
        // A rejected dry run sent nothing; any other error may have sent openTab, so reconcile() decides later.
        if (e instanceof LedgerRejected && !e.txHash) {
          rec.status = 'failed'; rec.updatedAt = this.d.now();
          this.d.store.save(rec, { at: rec.updatedAt, type: 'open_failed', data: { reason: e.reason } });
          throw new TabError(502, 'ledger_refused', e.message);
        }
        this.d.store.save({ ...rec, updatedAt: this.d.now() }, { at: this.d.now(), type: 'open_uncertain', data: { error: String((e as Error).message) } });
        throw new TabError(503, 'open_pending', `openTab outcome unknown (${(e as Error).message}); the tab will be reconciled from the ledger`, { tabId });
      }
      return { created: true, tab: this.summary(rec), voucherTemplate: template(rec) };
    });
  }

  // ---------------------------------------------------------------- verify
  async verify(req: VerifyRequest): Promise<VerifyResult> {
    let sv;
    try { sv = fromWire(req.voucher); } catch (e) { throw new TabError(400, 'bad_voucher', (e as Error).message); }
    let price: Atomic;
    try { price = atomic(String(req.price)); } catch { throw new TabError(400, 'bad_request', 'price must be a decimal string of atomic units'); }
    if (typeof req.tabId !== 'string' || req.tabId !== sv.voucher.tabId) {
      return { isValid: false, invalidReason: 'wrong_tab', invalidMessage: 'the voucher names a different tab than the request' };
    }
    return this.locked(req.tabId, async () => {
      const r = this.d.store.get(req.tabId);
      if (!r) return { isValid: false, invalidReason: 'unknown_tab', invalidMessage: `no tab ${req.tabId}` } as VerifyResult;
      if (r.status !== 'open') return { isValid: false, invalidReason: 'tab_not_open', invalidMessage: `tab is ${r.status}`, tab: this.summary(r) } as VerifyResult;
      const now = this.d.now();
      if (!D.acceptsNewVouchers(r.dunning, now, dunningPolicyFor(r.graceSeconds))) {
        return { isValid: false, invalidReason: 'tab_due', invalidMessage: `the tab fell due; settle ${outstanding(r)} via GET /tabs/${r.tabId}/settlement`, tab: this.summary(r) } as VerifyResult;
      }
      let keys: AccountKeys;
      try { keys = await this.d.chain.accountKeys(r.agent); } catch (e) {
        return { isValid: false, invalidReason: 'chain_unavailable', invalidMessage: `cannot read the agent's keys: ${(e as Error).message}` } as VerifyResult;
      }
      const terms: TabTerms = { network: r.network, ledger: r.ledger, tabId: r.tabId, agent: r.agent, payTo: r.payTo, asset: r.asset, limit: atomic(r.limit) };
      const progress = { latest: r.latest ? fromWire(r.latest) : null };
      const v = await verifyVoucher(sv, terms, progress, keys, { now: Math.floor(now / 1000), price, minExpiry: r.minVoucherExpiry });
      if (!v.ok) return { isValid: false, invalidReason: v.reason, invalidMessage: v.detail, payer: r.agent, tab: this.summary(r) } as VerifyResult;
      if (v.applied) {
        r.latest = toWire(applyVoucher(progress, sv, v).latest!);
        r.updatedAt = now;
        this.d.store.save(r, { at: now, type: 'voucher', data: { seq: sv.voucher.seq, cumulativeAmount: sv.voucher.cumulativeAmount.toString(), price: price.toString() } });
      }
      return { isValid: true, payer: r.agent, applied: v.applied, tab: this.summary(r) } as VerifyResult;
    });
  }

  // ---------------------------------------------------------------- settle
  /** What the agent must sign to settle now. Settling before the due date is allowed and closes the tab. */
  async settlementInfo(tabId: string): Promise<SettlementInfo> {
    const r = this.d.store.get(tabId);
    if (!r) throw new TabError(404, 'unknown_tab', `no tab ${tabId}`);
    if (r.status !== 'open') return { required: false, reason: `tab is ${r.status}`, tab: this.summary(r) };
    const decision = await this.decide(r);
    if (decision.action !== 'settle') return { required: false, reason: decision.action, tab: this.summary(r) };
    return { required: true, decision, paymentRequirements: this.d.settler.requirements(decision.amount, r.payTo, r.asset), tab: this.summary(r) };
  }

  private async decide(r: TabRecord): Promise<SettleDecision> {
    let quote: FeeQuote;
    try { quote = await this.d.chain.feeQuote(); } catch (e) { throw new TabError(503, 'chain_unavailable', `cannot read fee rates: ${(e as Error).message}`); }
    // A ledger tab has one due date, so every settlement closes the tab (D-028): final = true.
    return decideSettlement(atomic(outstanding(r)), quote, true);
  }

  async settle(tabId: string, paymentPayload: any): Promise<{ success: boolean; transaction: string | null; state: string; tab: TabSummary; errorReason?: string }> {
    return this.locked(tabId, async () => {
      const r = this.d.store.get(tabId);
      if (!r) throw new TabError(404, 'unknown_tab', `no tab ${tabId}`);
      const same = r.settlement && JSON.stringify(r.settlement.payload) === JSON.stringify(paymentPayload);
      if (r.status === 'settled' && same) return { success: true, transaction: r.settlement!.txHash, state: 'finalized', tab: this.summary(r) };
      if (r.status === 'settling') {
        if (same) return { success: false, transaction: r.settlement!.txHash, state: r.settlement!.state, errorReason: 'settlement_pending', tab: this.summary(r) };
        throw new TabError(409, 'settlement_pending', 'another settlement for this tab is in flight', { txHash: r.settlement?.txHash ?? null });
      }
      if (r.status !== 'open') throw new TabError(409, 'tab_not_open', `tab is ${r.status}`);
      const decision = await this.decide(r);
      if (decision.action !== 'settle') throw new TabError(409, 'nothing_to_settle', `decision: ${decision.action}`, { decision });
      const req = this.d.settler.requirements(decision.amount, r.payTo, r.asset);
      const ver = await this.d.settler.verify(paymentPayload, req);
      if (!ver.isValid) throw new TabError(402, 'invalid_payment', ver.invalidMessage || ver.invalidReason || 'payment does not verify', { invalidReason: ver.invalidReason, paymentRequirements: req });
      if (ver.payer !== r.agent) throw new TabError(402, 'wrong_payer', `the tab is owed by ${r.agent}, the payment is from ${ver.payer}`, { paymentRequirements: req });

      const now = this.d.now();
      r.status = 'settling';
      r.dunning = D.onAgentSeen(r.dunning, now);
      r.settlement = { amount: decision.amount.toString(), payload: paymentPayload, txHash: null, submittedAt: null, txExpiry: null, state: 'prepared' };
      r.updatedAt = now;
      this.d.store.save(r, { at: now, type: 'settlement_prepared', data: { amount: r.settlement.amount, fee: decision.fee.toString(), feeShareBps: decision.feeShareBps.toString() } });

      const res = await this.d.settler.settle(paymentPayload, req, (txHash, txExpiry) => {
        const t = this.d.now();
        r.settlement = { ...r.settlement!, txHash, txExpiry, submittedAt: t, state: 'submitted' };
        r.dunning = D.onSubmitted(r.dunning, txHash, t);
        r.updatedAt = t;
        this.d.store.save(r, { at: t, type: 'settlement_submitting', data: { txHash, txExpiry } });
      });
      if (res.success) {
        this.finalizeSettlement(r, res.transaction);
        return { success: true, transaction: res.transaction, state: 'finalized', tab: this.summary(r) };
      }
      if (r.settlement.txHash) {
        // Sent, outcome unknown or failed: the chain decides. reconcile() resolves it.
        this.d.store.save(r, { at: this.d.now(), type: 'settlement_unresolved', data: { errorReason: res.errorReason } });
        await this.resolveSettlement(r);
        const after = this.d.store.get(tabId)!;
        return { success: after.status === 'settled', transaction: r.settlement?.txHash ?? null, state: after.settlement?.state ?? 'failed', errorReason: res.errorReason, tab: this.summary(after) };
      }
      this.failSettlement(r, res.errorReason ?? 'settle_failed');
      return { success: false, transaction: null, state: 'failed', errorReason: res.errorReason, tab: this.summary(r) };
    });
  }

  private finalizeSettlement(r: TabRecord, txHash: string): void {
    const t = this.d.now();
    r.settled = (big(r.settled) + big(r.settlement!.amount)).toString();
    r.settlement = { ...r.settlement!, txHash, state: 'finalized' };
    if (!r.dunning.pending) r.dunning = D.onSubmitted(r.dunning, txHash, t);
    r.dunning = D.onFinalized(r.dunning, txHash, t);
    r.status = 'settled';
    r.updatedAt = t;
    this.d.store.save(r, { at: t, type: 'settled', data: { txHash, amount: r.settlement.amount } });
  }

  private failSettlement(r: TabRecord, reason: string): void {
    const t = this.d.now();
    if (r.settlement?.txHash) r.dunning = D.onFailed(r.dunning, r.settlement.txHash);
    r.settlement = { ...r.settlement!, state: 'failed', error: reason };
    r.status = 'open';
    r.updatedAt = t;
    this.d.store.save(r, { at: t, type: 'settlement_failed', data: { reason } });
  }

  /** Look a submitted settlement up on chain and move the tab on if the chain has decided. */
  private async resolveSettlement(r: TabRecord): Promise<void> {
    const s = r.settlement;
    if (!s?.txHash) { this.failSettlement(r, 'not_submitted'); return; }
    let st: TxStatus;
    try { st = await this.d.chain.transactionStatus(s.txHash); } catch { return; }
    if (st === 'finalized') this.finalizeSettlement(r, s.txHash);
    else if (st === 'failed') this.failSettlement(r, 'failed_on_chain');
    else if (st === 'absent' && s.txExpiry !== null && this.nowS() > s.txExpiry + 60) this.failSettlement(r, 'expired_unsent');
  }

  // ---------------------------------------------------------------- seller-requested record
  /** Put the latest voucher on chain now (D-024: on request only). The seller pays this fee in principle (D-021). */
  async recordLatest(tabId: string): Promise<{ txHash: string | null; seq: number }> {
    return this.locked(tabId, async () => {
      const r = this.d.store.get(tabId);
      if (!r) throw new TabError(404, 'unknown_tab', `no tab ${tabId}`);
      if (!r.latest) throw new TabError(409, 'nothing_to_record', 'no voucher accepted yet');
      const txHash = await this.recordVoucherIfNewer(r);
      return { txHash, seq: r.latest.voucher.seq };
    });
  }

  private async recordVoucherIfNewer(r: TabRecord): Promise<string | null> {
    const onChain = await this.d.ledger.viewTab(r.tabId);
    if (!onChain) throw new TabError(409, 'not_on_ledger', 'the tab is not on the ledger');
    if (!r.latest || BigInt(r.latest.voucher.seq) <= onChain.seq) return null;
    const w = await this.d.ledger.recordVoucher(fromWire(r.latest));
    r.ledgerWrites.push({ entrypoint: 'recordVoucher', txHash: w.txHash });
    r.updatedAt = this.d.now();
    this.d.store.save(r, { at: r.updatedAt, type: 'ledger_recordVoucher', data: w });
    return w.txHash;
  }

  // ---------------------------------------------------------------- scheduler
  /**
   * One pass of the scheduler: resolve uncertain opens and settlements, send due settlement
   * requests, and record delinquency when the grace period is over. Safe to run at any time and
   * any number of times; run it at startup to recover from a crash.
   */
  async tick(): Promise<{ tabId: string; action: string; error?: string }[]> {
    const out: { tabId: string; action: string; error?: string }[] = [];
    for (const r0 of this.d.store.withStatus('opening', 'open', 'settling')) {
      try {
        const action = await this.locked(r0.tabId, () => this.step(r0.tabId));
        if (action) out.push({ tabId: r0.tabId, action });
      } catch (e) {
        out.push({ tabId: r0.tabId, action: 'error', error: String((e as Error).message) });
      }
    }
    return out;
  }

  private async step(tabId: string): Promise<string | null> {
    const r = this.d.store.get(tabId)!;
    const now = this.d.now();
    if (r.status === 'opening') {
      const onChain = await this.d.ledger.viewTab(tabId);
      if (onChain) { r.status = 'open'; r.updatedAt = now; this.d.store.save(r, { at: now, type: 'opened', data: { reconciled: true } }); return 'opened'; }
      if (now - r.createdAt > 10 * 60_000) { r.status = 'failed'; r.updatedAt = now; this.d.store.save(r, { at: now, type: 'open_failed', data: { reason: 'not on ledger after 10 min' } }); return 'open_failed'; }
      return null;
    }
    if (r.status === 'settling') {
      await this.resolveSettlement(r);
      return `settlement_${this.d.store.get(tabId)!.status}`;
    }
    // open
    const policy = dunningPolicyFor(r.graceSeconds);
    const a = D.nextAction(r.dunning, now, policy);
    if (a.type === 'wait' || a.type === 'done' || a.type === 'await_finality') return null;
    if (outstanding(r) === 0n) {
      r.status = 'settled'; r.updatedAt = now;
      this.d.store.save(r, { at: now, type: 'closed', data: { reason: 'nothing_due' } });
      return 'closed_nothing_due';
    }
    if (a.type === 'request_settlement') {
      // No push channel yet: the agent learns it is due from GET /tabs/:id/settlement and from 402 tab_due.
      r.dunning = D.onRequestSent(r.dunning, now, policy);
      r.updatedAt = now;
      this.d.store.save(r, { at: now, type: 'settlement_requested', data: { attempt: a.attempt, outstanding: outstanding(r).toString() } });
      return `settlement_requested_${a.attempt}`;
    }
    // record_delinquency (D-024): put the latest voucher on chain, then let the contract's clock decide.
    await this.recordVoucherIfNewer(r);
    try {
      const w = await this.d.ledger.markDelinquent(tabId, a.kind);
      r.ledgerWrites.push({ entrypoint: 'markDelinquent', txHash: w.txHash });
      r.dunning = D.onDelinquencyRecorded(r.dunning, now, policy);
      r.status = 'delinquent';
      r.updatedAt = now;
      this.d.store.save(r, { at: now, type: 'delinquent', data: { kind: a.kind, ...w } });
      return `delinquent_${a.kind}`;
    } catch (e) {
      // The contract reads block time; the local clock can be a few seconds ahead. Try again next tick.
      if (e instanceof LedgerRejected && e.reason === 'GraceNotOver') return 'waiting_for_block_time';
      if (e instanceof LedgerRejected && e.reason === 'AlreadyDelinquent') {
        r.dunning = D.onDelinquencyRecorded(r.dunning, now, policy);
        r.status = 'delinquent'; r.updatedAt = now;
        this.d.store.save(r, { at: now, type: 'delinquent', data: { kind: a.kind, reconciled: true } });
        return `delinquent_${a.kind}`;
      }
      throw e;
    }
  }
}

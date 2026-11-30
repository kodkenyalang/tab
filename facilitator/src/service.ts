// The tab service: the decision modules (registry, eligibility, voucher, settlement, dunning) wired
// to durable state, the ledger contract and the settlement rail. D-022, D-024, D-026.
//
// Everything outside this file is injected (chain reads, registry, ledger, settler, notifier,
// clock), so the whole flow runs in unit tests without a node. The HTTP layer (server.ts) only
// translates JSON and checks who may call what.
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
import { checkNotifyUrl, type Notifier } from './notify.ts';
import { checkAgent, parseAgentRef, type AgentRefusal, type Registry } from './registry.ts';
import { assertLimitCoversMinimum, decideSettlement, type FeeQuote, type SettleDecision } from './settlement.ts';
import type { TabRecord, TabStatus, TabStore } from './store.ts';
import {
  applyVoucher, fromWire, openSignedByAgent, parseSignature, signedByAgent, toWire, verifyVoucher, voucherMessage, type AccountKeys, type SignedVoucher, type TabTerms, type VoucherRefusal,
} from './voucher.ts';
import type { LiveVerdict, TxFacts } from './chain.ts';

export type TxStatus = 'pending' | 'finalized' | 'failed' | 'absent';

/** Read-only chain access the service needs. Implemented by GrpcChainReader in chain.ts. */
export interface ChainReader {
  ownerVerdict(owner: string, settleBy: Date, now: Date): Promise<LiveVerdict>;
  accountKeys(address: string): Promise<AccountKeys>;
  /** Fee and minimum settlement for an asset (default CCD), in that asset's atomic units. */
  feeQuote(asset?: string): Promise<FeeQuote>;
  transactionStatus(txHash: string): Promise<TxStatus>;
  /** The account's next sequence number (nonce): every nonce below it has been used by a finalized transaction. */
  nextNonce(address: string): Promise<number>;
  /** A finalized transaction's sender and, for a CCD transfer, recipient and amount; null if unknown or not final. */
  transaction?(txHash: string): Promise<TxFacts | null>;
}

export type ServiceConfig = {
  network: string;
  /** Largest limit any tab may have, atomic units. */
  maxLimit: Atomic;
  /**
   * Most this facilitator lends one owner identity at a time, across all its tabs and sellers,
   * atomic units (D-012): the sum of the limits of the owner's live tabs plus unpaid delinquent debt.
   */
  maxOwnerExposure: Atomic;
  /** Default and bounds for the tab period. */
  defaultDueSeconds: number;
  minDueSeconds: number;
  maxDueSeconds: number;
  defaultGraceSeconds: number;
  minGraceSeconds: number;
  /** Extra time a voucher must stay valid after due + grace, so it can be recorded at delinquency. */
  voucherExpiryMarginSeconds: number;
  assets: readonly string[];
  /** Opening a tab needs the agent's signature over the terms (x402-tab-open/1). Default true. */
  requireSignedOpen: boolean;
  /** Accept http webhooks on 127.0.0.1 / ::1 (local demos only). Default false (SSRF, 30 Nov). */
  allowLoopbackWebhooks: boolean;
};

export const DEFAULT_SERVICE_CONFIG: Omit<ServiceConfig, 'network'> = {
  maxLimit: atomic(1_000_000_000n), // 1,000 CCD
  maxOwnerExposure: atomic(3_000_000_000n), // 3,000 CCD
  defaultDueSeconds: 24 * 3600,
  minDueSeconds: 60,
  maxDueSeconds: 31 * 24 * 3600,
  defaultGraceSeconds: 72 * 3600,
  minGraceSeconds: 60,
  voucherExpiryMarginSeconds: 3600,
  assets: ['CCD'],
  requireSignedOpen: true,
  allowLoopbackWebhooks: false,
};

/** Longest an open authorization may live: the same 10 minutes as a signed Concordium transaction. */
export const OPEN_AUTH_MAX_SECONDS = 600;

export type Deps = {
  store: TabStore; chain: ChainReader; registry: Registry; ledger: Ledger; settler: Settler;
  notifier?: Notifier; now: () => number; config: ServiceConfig;
};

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
  /** The account that signs vouchers and the settlement. */
  agent: string;
  /** The agent's CIS-8004 token id (decimal string), or its badge (Base58Check token address). One is required. */
  agentTokenId?: string;
  agentBadge?: string;
  /** Optional. If given it must equal the registry owner; the owner is always read from the registry. */
  owner?: string;
  payTo: string;
  asset?: string;
  limit: string;
  dueInSeconds?: number;
  graceSeconds?: number;
  /** Optional idempotency key: the same key returns the same tab. */
  openKey?: string;
  /** Optional webhook for settlement requests (D-022). https, or http on 127.0.0.1. */
  notifyUrl?: string;
  /**
   * Rollover (D-028): carry the small debt of a due tab into this new tab. Needs `tabId` (chosen by
   * the agent, 32 hex chars) and `carryVoucher`: seq 1 on the new tab for exactly the carried amount,
   * signed by the agent. The old tab closes as `rolled_over` once the new one is open.
   */
  rolloverFrom?: string;
  tabId?: string;
  carryVoucher?: unknown;
  /**
   * The agent's signature over the open terms (voucher.ts `openMessage`, x402-tab-open/1), with the
   * expiry it signed. Required unless the service runs with `requireSignedOpen: false`. Without it,
   * anyone could open tabs in an agent's name, using up its owner's credit and the operator's fees.
   */
  authorization?: { expiry?: unknown; signature?: unknown };
};

export type VerifyRequest = {
  tabId: string;
  /** Price of this call, atomic units. */
  price: string;
  voucher: unknown;
};

export type VerifyRefusal = VoucherRefusal | AgentRefusal | 'unknown_tab' | 'tab_not_open' | 'tab_due' | 'chain_unavailable' | 'registry_unavailable'
  /** A check (POST /verify) for a voucher that already paid for a call, or that is reserved for one in flight. */
  | 'voucher_already_used' | 'voucher_pending';
export type VerifyResult =
  /**
   * `commitment` is the x402 commitment identifier, "<ledger>/<tabId>/<seq>": the voucher it names
   * is stored (or, for a check, would be). `applied` is false for an exact duplicate of the latest.
   */
  | { isValid: true; payer: string; applied: boolean; commitment: string; superseded?: boolean; tab: TabSummary }
  | { isValid: false; invalidReason: VerifyRefusal; invalidMessage: string; payer?: string; tab?: TabSummary };

export type TabSummary = {
  tabId: string;
  status: TabRecord['status'];
  phase: D.DunningPhase | 'opening' | 'failed' | 'rolled_over' | 'held' | 'recording';
  network: string;
  ledger: string;
  agentToken: string;
  agent: string;
  owner: string;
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
  carried: TabRecord['carried'];
  rolledInto: string | null;
  ledgerWrites: TabRecord['ledgerWrites'];
};

export type VoucherTemplate = Omit<TabTerms, 'limit'> & { minExpiry: number };

export type SettlementInfo =
  | { required: false; reason: string; tab: TabSummary }
  | { required: true; decision: SettleDecision; paymentRequirements: ExactRequirements; tab: TabSummary };

const big = (s: string | null | undefined) => BigInt(s ?? '0');
const cumulative = (r: TabRecord) => big(r.latest?.voucher.cumulativeAmount);
const outstanding = (r: TabRecord) => cumulative(r) - big(r.settled);
const TAB_ID = /^[0-9a-f]{32}$/;
/** Statuses in which a tab still lends (or is owed) money: they count toward an owner's exposure. */
const LIVE: TabStatus[] = ['opening', 'open', 'settling', 'held'];
/** Statuses in which an agent-signed settlement is accepted. */
const PAYABLE: TabStatus[] = ['open', 'delinquent'];

/** Dunning policy for one tab: the tab's own grace period and the default request offsets that fit inside it. */
export function dunningPolicyFor(graceSeconds: number): D.DunningPolicy {
  const graceMs = graceSeconds * 1000;
  const p = { graceMs, retryOffsetsMs: D.DEFAULT_DUNNING_POLICY.retryOffsetsMs.filter((o) => o < graceMs) };
  D.assertDunningPolicy(p);
  return p;
}

/** How long a voucher checked by POST /verify stays reserved for its call (the seller's handler time). */
export const RESERVE_MS = 120_000;

export class TabService {
  private readonly locks = new Map<string, Promise<unknown>>();
  /**
   * Vouchers checked by POST /verify and not yet stored by POST /settle, per tab. A reserved voucher
   * cannot be checked again (one voucher, one call). Calls in flight may arrive in any order, so a
   * new voucher may land between two others, but only where both gaps hold a full price: the total
   * just below it plus its price, and its total plus the price of the reserved voucher just above.
   * So two calls in flight never share one price. Kept in the store, so a restart keeps them (D-036).
   */
  private loadInflight(tabId: string) {
    const f = this.d.store.inflight(tabId);
    return {
      reserved: f.reserved.map((x) => ({ sv: fromWire(x.voucher), price: BigInt(x.price), until: x.until })),
      covered: f.covered,
    };
  }
  private saveInflight(tabId: string, reserved: { sv: SignedVoucher; price: bigint; until: number }[], covered: { seq: number; text: string; until: number }[]) {
    this.d.store.setInflight(tabId, { reserved: reserved.map((x) => ({ voucher: toWire(x.sv), price: x.price.toString(), until: x.until })), covered });
  }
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
    const phase = r.status === 'opening' || r.status === 'failed' || r.status === 'rolled_over' || r.status === 'held' || r.status === 'recording'
      ? r.status : D.phaseOf(r.dunning, this.d.now(), dunningPolicyFor(r.graceSeconds));
    return {
      tabId: r.tabId, status: r.status, phase, network: r.network, ledger: r.ledger, agentToken: r.agentToken, agent: r.agent, owner: r.owner,
      payTo: r.payTo, asset: r.asset, limit: r.limit, cumulativeAmount: cum.toString(), settled: r.settled, outstanding: outstanding(r).toString(),
      remaining: (big(r.limit) - cum).toString(), seq: r.latest?.voucher.seq ?? 0, dueAt: r.dueAt, graceSeconds: r.graceSeconds,
      minVoucherExpiry: r.minVoucherExpiry, openTx: r.openTx,
      settlement: r.settlement ? { amount: r.settlement.amount, txHash: r.settlement.txHash, state: r.settlement.state } : null,
      carried: r.carried, rolledInto: r.rolledInto, ledgerWrites: r.ledgerWrites,
    };
  }

  /** The tab's payTo, for the server's seller check. Throws 404 if unknown. */
  payToOf(tabId: string): string {
    const r = this.d.store.get(tabId);
    if (!r) throw new TabError(404, 'unknown_tab', `no tab ${tabId}`);
    return r.payTo;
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
  async open(req: OpenRequest): Promise<{ created: boolean; tab: TabSummary; voucherTemplate: VoucherTemplate }> {
    const c = this.d.config;
    const template = (r: TabRecord): VoucherTemplate => ({ network: r.network, ledger: r.ledger, tabId: r.tabId, agent: r.agent, payTo: r.payTo, asset: r.asset, minExpiry: r.minVoucherExpiry });
    if (req.openKey !== undefined) {
      if (typeof req.openKey !== 'string' || !/^[A-Za-z0-9_-]{8,64}$/.test(req.openKey)) throw new TabError(400, 'bad_request', 'openKey must be 8-64 letters, digits, _ or -');
      const prior = this.d.store.byOpenKey(req.openKey);
      if (prior) return { created: false, tab: this.summary(prior), voucherTemplate: template(prior) };
    }
    if (req.rolloverFrom !== undefined && typeof req.tabId === 'string') {
      // Idempotent rollover: the agent chose the new tab id, so a retry finds it.
      const prior = this.d.store.get(req.tabId);
      if (prior && prior.carried?.fromTab === req.rolloverFrom) return { created: false, tab: this.summary(prior), voucherTemplate: template(prior) };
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
    let notifyUrl: string | null = null;
    if (req.notifyUrl !== undefined) {
      try { notifyUrl = checkNotifyUrl(req.notifyUrl, { allowLoopback: c.allowLoopbackWebhooks }); } catch (e) { throw new TabError(400, 'bad_request', (e as Error).message); }
    }

    // Agent: registered, Active, and bound to the signing account (D-026). The owner comes from the registry.
    let agentToken: bigint;
    try { agentToken = parseAgentRef(req, this.d.registry.address); } catch (e) { throw new TabError(400, 'bad_request', (e as Error).message); }

    // Only the agent may open a tab in its name: checked before any registry read or fee.
    if (c.requireSignedOpen) {
      if (req.openKey === undefined) throw new TabError(400, 'bad_request', 'openKey is required (it is part of the signed open terms)');
      const exp = req.authorization?.expiry;
      const nowS = Math.floor(this.d.now() / 1000);
      if (!Number.isSafeInteger(exp)) throw new TabError(401, 'open_not_signed', 'authorization { expiry, signature } signed by the agent is required (x402-tab-open/1)');
      if ((exp as number) <= nowS) throw new TabError(401, 'open_authorization_expired', 'the signed open terms have expired; sign again');
      if ((exp as number) > nowS + OPEN_AUTH_MAX_SECONDS) throw new TabError(400, 'bad_request', `authorization expiry must be at most ${OPEN_AUTH_MAX_SECONDS} s ahead`);
      let signature;
      try { signature = parseSignature(req.authorization?.signature); } catch (e) { throw new TabError(400, 'bad_request', `authorization.signature: ${(e as Error).message}`); }
      let keys: AccountKeys;
      try { keys = await this.d.chain.accountKeys(req.agent); } catch (e) { throw new TabError(503, 'chain_unavailable', `cannot read the agent's keys: ${(e as Error).message}`); }
      const terms = {
        network: c.network, ledger: this.d.ledger.address, agent: req.agent, agentToken: agentToken.toString(), payTo: req.payTo, asset,
        limit: limit.toString(), dueInSeconds: dueIn, graceSeconds: grace, notifyUrl: notifyUrl ?? '', rolloverFrom: typeof req.rolloverFrom === 'string' ? req.rolloverFrom : '',
        openKey: req.openKey, expiry: exp as number,
      };
      if (!(await openSignedByAgent(terms, signature, keys))) throw new TabError(401, 'open_not_signed', "the open terms are not signed by the agent account's keys");
    }
    let reg;
    try { reg = await this.d.registry.agent(agentToken); } catch (e) {
      throw new TabError(503, 'registry_unavailable', `cannot read agent ${agentToken} from registry ${this.d.registry.address}: ${(e as Error).message}`);
    }
    const av = checkAgent(reg, req.agent, agentToken);
    if (!av.ok) throw new TabError(403, av.reason, `${av.detail}; pay per call instead`, { agentToken: agentToken.toString() });
    const owner = av.owner;
    if (req.owner !== undefined && req.owner !== owner) {
      throw new TabError(400, 'owner_mismatch', `the registry owner of agent ${agentToken} is ${owner}, not ${req.owner}`);
    }

    // The ledger's own record of this agent: unpaid delinquent debt anywhere on it stops new credit.
    let record;
    try { record = await this.d.ledger.viewAgent(agentToken); } catch (e) {
      throw new TabError(503, 'chain_unavailable', `cannot read the ledger's record of agent ${agentToken}: ${(e as Error).message}`);
    }
    if (record && record.delinquentOutstanding > 0n) {
      throw new TabError(403, 'agent_delinquent', `agent ${agentToken} has ${record.delinquentOutstanding} unpaid on delinquent tabs on ledger ${this.d.ledger.address}`, {
        delinquencies: record.delinquencies.toString(), delinquentOutstanding: record.delinquentOutstanding.toString(), lastDelinquentTab: record.lastDelinquentTab,
      });
    }

    // Exposure per owner identity across this facilitator (D-012).
    const exposure = this.ownerExposure(owner);
    if (exposure + limit > c.maxOwnerExposure) {
      throw new TabError(403, 'owner_exposure_exceeded', `owner ${owner} already has ${exposure} of credit here; at most ${c.maxOwnerExposure} in total`, {
        exposure: exposure.toString(), maxOwnerExposure: c.maxOwnerExposure.toString(),
      });
    }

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
    try { quote = await this.d.chain.feeQuote(asset); } catch (e) { throw new TabError(503, 'chain_unavailable', `cannot read fee rates: ${(e as Error).message}`); }
    try { assertLimitCoversMinimum(limit, quote); } catch (e) { throw new TabError(400, 'limit_below_minimum', (e as Error).message, { minSettle: quote.minSettle.toString() }); }

    const minVoucherExpiry = dueAt + grace + c.voucherExpiryMarginSeconds;
    let tabId = crypto.randomBytes(16).toString('hex');
    let carry: { from: TabRecord; voucher: SignedVoucher } | null = null;
    if (req.rolloverFrom !== undefined) {
      carry = await this.checkRollover(req, { agent: req.agent, payTo: req.payTo, asset, agentToken: agentToken.toString(), limit, minVoucherExpiry, quote });
      tabId = req.tabId!;
    } else if (req.tabId !== undefined || req.carryVoucher !== undefined) {
      throw new TabError(400, 'bad_request', 'tabId and carryVoucher are only accepted with rolloverFrom');
    }

    const rec: TabRecord = {
      tabId, status: 'opening', network: c.network, ledger: this.d.ledger.address, agentToken: agentToken.toString(), binding: av.binding,
      agent: req.agent, owner, payTo: req.payTo, asset, limit: limit.toString(), dueAt, graceSeconds: grace, minVoucherExpiry,
      openTx: null, latest: carry ? toWire(carry.voucher) : null, settled: '0', settlement: null, dunning: D.startDunning(dueAt * 1000),
      notifyUrl, carried: carry ? { fromTab: carry.from.tabId, amount: carry.voucher.voucher.cumulativeAmount.toString() } : null, rolledInto: null,
      ledgerWrites: [], createdAt: now, updatedAt: now,
    };
    if (!this.d.store.insert(rec, req.openKey ?? null, { at: now, type: 'opening', data: { owner, agentToken: rec.agentToken, binding: av.binding, verdict, quote, carried: rec.carried } })) {
      const prior = req.openKey ? this.d.store.byOpenKey(req.openKey) : null;
      if (prior) return { created: false, tab: this.summary(prior), voucherTemplate: template(prior) };
      throw new TabError(409, 'conflict', carry ? `tab id ${tabId} is taken; choose another` : 'tab id collision; retry');
    }
    // The old tab closes first: from here its debt is on the new tab, signed by the agent.
    if (carry) {
      try { await this.locked(carry.from.tabId, async () => this.rollOver(carry!.from.tabId, rec.tabId)); } catch (e) {
        this.failOpen(rec, 'rollover_conflict');
        throw e;
      }
    }

    return this.locked(tabId, async () => {
      try {
        const w = await this.d.ledger.openTab({ tabId, agentToken, agent: rec.agent, owner, payTo: rec.payTo, asset, limit, dueAt, graceSeconds: grace });
        rec.status = 'open'; rec.openTx = w.txHash; rec.updatedAt = this.d.now();
        this.d.store.save(rec, { at: rec.updatedAt, type: 'opened', data: w });
      } catch (e) {
        // A rejected dry run sent nothing; any other error may have sent openTab, so reconcile() decides later.
        if (e instanceof LedgerRejected && !e.txHash) {
          this.failOpen(rec, e.reason);
          throw new TabError(502, 'ledger_refused', e.message);
        }
        this.d.store.save({ ...rec, updatedAt: this.d.now() }, { at: this.d.now(), type: 'open_uncertain', data: { error: String((e as Error).message) } });
        throw new TabError(503, 'open_pending', `openTab outcome unknown (${(e as Error).message}); the tab will be reconciled from the ledger`, { tabId });
      }
      return { created: true, tab: this.summary(rec), voucherTemplate: template(rec) };
    });
  }

  /** Limits of the owner's live tabs, plus unpaid debt on its delinquent ones. */
  private ownerExposure(owner: string): bigint {
    let sum = 0n;
    for (const r of this.d.store.withStatus(...LIVE, 'delinquent')) {
      if (r.owner !== owner) continue;
      sum += r.status === 'delinquent' ? outstanding(r) : big(r.limit) - big(r.settled);
    }
    return sum;
  }

  /** Check a rollover request (D-028). Returns the old tab and the verified carry voucher. */
  private async checkRollover(
    req: OpenRequest,
    t: { agent: string; payTo: string; asset: string; agentToken: string; limit: Atomic; minVoucherExpiry: number; quote: FeeQuote },
  ): Promise<{ from: TabRecord; voucher: SignedVoucher }> {
    const bad = (code: string, msg: string, details: Record<string, unknown> = {}) => new TabError(409, code, msg, details);
    if (typeof req.rolloverFrom !== 'string' || !TAB_ID.test(req.rolloverFrom)) throw new TabError(400, 'bad_request', 'rolloverFrom must be a tab id');
    if (typeof req.tabId !== 'string' || !TAB_ID.test(req.tabId)) throw new TabError(400, 'bad_request', 'a rollover needs tabId: 32 lowercase hex chars chosen by the agent');
    const from = this.d.store.get(req.rolloverFrom);
    if (!from) throw new TabError(404, 'unknown_tab', `no tab ${req.rolloverFrom}`);
    if (from.status !== 'open') throw bad('rollover_not_allowed', `tab ${from.tabId} is ${from.status}`);
    if (from.agent !== t.agent || from.payTo !== t.payTo || from.asset !== t.asset || from.agentToken !== t.agentToken) {
      throw bad('rollover_not_allowed', 'a rollover keeps the same agent, seller, asset and registry token');
    }
    if (this.d.now() < from.dueAt * 1000) throw bad('rollover_not_allowed', `tab ${from.tabId} is not due until ${from.dueAt}`);
    const owed = outstanding(from);
    if (owed === 0n) throw bad('rollover_not_allowed', 'nothing is owed on that tab');
    if (owed >= t.quote.minSettle) throw bad('rollover_not_allowed', `${owed} is worth settling (minimum ${t.quote.minSettle}); settle it instead`, { minSettle: t.quote.minSettle.toString() });
    if (t.limit <= owed) throw new TabError(400, 'bad_request', `the new limit must be above the carried ${owed}`);
    let sv: SignedVoucher;
    try { sv = fromWire(req.carryVoucher); } catch (e) { throw new TabError(400, 'bad_voucher', `carryVoucher: ${(e as Error).message}`); }
    const v = sv.voucher;
    const expect: [string, unknown, unknown][] = [
      ['network', v.network, this.d.config.network], ['ledger', v.ledger, this.d.ledger.address], ['tabId', v.tabId, req.tabId],
      ['agent', v.agent, t.agent], ['payTo', v.payTo, t.payTo], ['asset', v.asset, t.asset], ['seq', v.seq, 1],
      ['cumulativeAmount', v.cumulativeAmount, owed],
    ];
    for (const [k, got, want] of expect) {
      if (got !== want) throw new TabError(402, 'bad_carry_voucher', `carryVoucher.${k} must be ${want}`, { carried: owed.toString() });
    }
    if (v.expiry < t.minVoucherExpiry) throw new TabError(402, 'voucher_expiry_too_soon', `carryVoucher expiry must be at least ${t.minVoucherExpiry}`, { minExpiry: t.minVoucherExpiry });
    let keys: AccountKeys;
    try { keys = await this.d.chain.accountKeys(t.agent); } catch (e) { throw new TabError(503, 'chain_unavailable', `cannot read the agent's keys: ${(e as Error).message}`); }
    if (!(await signedByAgent(sv, keys))) throw new TabError(402, 'invalid_signature', "carryVoucher is not signed by the agent account's keys");
    return { from, voucher: sv };
  }

  private rollOver(fromId: string, intoId: string): void {
    const r = this.d.store.get(fromId)!;
    if (r.status !== 'open') throw new TabError(409, 'rollover_not_allowed', `tab ${fromId} became ${r.status}`);
    r.status = 'rolled_over'; r.rolledInto = intoId; r.updatedAt = this.d.now();
    this.d.store.save(r, { at: r.updatedAt, type: 'rolled_over', data: { into: intoId, amount: outstanding(r).toString() } });
  }

  /** The new tab never reached the ledger: mark it failed, and give a rolled-over tab its debt back. */
  private failOpen(rec: TabRecord, reason: string): void {
    rec.status = 'failed'; rec.updatedAt = this.d.now();
    this.d.store.save(rec, { at: rec.updatedAt, type: 'open_failed', data: { reason } });
    if (!rec.carried) return;
    const from = this.d.store.get(rec.carried.fromTab);
    if (from?.status === 'rolled_over' && from.rolledInto === rec.tabId) {
      from.status = 'open'; from.rolledInto = null; from.updatedAt = this.d.now();
      this.d.store.save(from, { at: from.updatedAt, type: 'rollover_undone', data: { into: rec.tabId, reason } });
    }
  }

  // ---------------------------------------------------------------- verify
  /**
   * Check a voucher for one call and, with `store` (the default), accept it. The x402 lifecycle for
   * batch-settlement (genchi 27 Nov): POST /verify checks only (`store: false`) before the seller
   * serves; POST /settle stores (`store: true`) after it served, so a call that failed charges nothing.
   */
  async verify(req: VerifyRequest, opts: { store?: boolean } = {}): Promise<VerifyResult> {
    const store = opts.store ?? true;
    let sv: SignedVoucher;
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
      let keys: AccountKeys;
      try { keys = await this.d.chain.accountKeys(r.agent); } catch (e) {
        return { isValid: false, invalidReason: 'chain_unavailable', invalidMessage: `cannot read the agent's keys: ${(e as Error).message}` } as VerifyResult;
      }
      if (!D.acceptsNewVouchers(r.dunning, now, dunningPolicyFor(r.graceSeconds))) {
        await this.noteLateContact(r, sv, keys, now);
        return { isValid: false, invalidReason: 'tab_due', invalidMessage: `the tab fell due; settle ${outstanding(r)} via GET /tabs/${r.tabId}/settlement`, tab: this.summary(r) } as VerifyResult;
      }
      // A revoked or re-bound agent loses credit within the registry cache time.
      let reg;
      try { reg = await this.d.registry.agent(BigInt(r.agentToken)); } catch (e) {
        return { isValid: false, invalidReason: 'registry_unavailable', invalidMessage: `cannot read the registry: ${(e as Error).message}`, tab: this.summary(r) } as VerifyResult;
      }
      const av = checkAgent(reg, r.agent, BigInt(r.agentToken));
      if (!av.ok) return { isValid: false, invalidReason: av.reason, invalidMessage: av.detail, payer: r.agent, tab: this.summary(r) } as VerifyResult;
      if (av.owner !== r.owner) {
        return { isValid: false, invalidReason: 'agent_not_bound', invalidMessage: `agent ${r.agentToken} changed owner since the tab opened; settle and open a new tab`, payer: r.agent, tab: this.summary(r) } as VerifyResult;
      }

      const terms: TabTerms = { network: r.network, ledger: r.ledger, tabId: r.tabId, agent: r.agent, payTo: r.payTo, asset: r.asset, limit: atomic(r.limit) };
      const stored = r.latest ? fromWire(r.latest) : null;
      const storedSeq = stored?.voucher.seq ?? 0;
      const text = voucherMessage(sv.voucher);
      const inflight = this.loadInflight(r.tabId);
      const live = inflight.reserved.filter((x) => x.until > now && x.sv.voucher.seq > storedSeq);
      const cov = inflight.covered.filter((x) => x.until > now);
      const refuse = (invalidReason: VerifyRefusal, invalidMessage: string) => ({ isValid: false, invalidReason, invalidMessage, payer: r.agent, tab: this.summary(r) }) as VerifyResult;
      const commitment = (seq: number) => `${r.ledger}/${r.tabId}/${seq}`;

      if (!store) {
        // A check authorizes one call. The voucher must be new: above what is stored and above every reservation.
        if (stored && sv.voucher.seq === storedSeq && voucherMessage(stored.voucher) === text) return refuse('voucher_already_used', `voucher ${storedSeq} already paid for a call; sign seq ${storedSeq + 1}`);
        if (live.some((x) => x.sv.voucher.seq === sv.voucher.seq)) return refuse('voucher_pending', `voucher ${sv.voucher.seq} is reserved for a call in flight; sign a new one`);
        const seq = sv.voucher.seq;
        const below = live.filter((x) => x.sv.voucher.seq < seq).reduce<SignedVoucher | null>((a, x) => (!a || x.sv.voucher.seq > a.voucher.seq ? x.sv : a), null) ?? stored;
        const above = live.filter((x) => x.sv.voucher.seq > seq).reduce<{ sv: SignedVoucher; price: bigint } | null>((a, x) => (!a || x.sv.voucher.seq < a.sv.voucher.seq ? x : a), null);
        const v = await verifyVoucher(sv, terms, { latest: below }, keys, { now: Math.floor(now / 1000), price, minExpiry: r.minVoucherExpiry });
        if (!v.ok) return refuse(v.reason, v.detail);
        if (above && above.sv.voucher.cumulativeAmount - sv.voucher.cumulativeAmount < above.price) {
          return refuse('amount_insufficient', `voucher ${above.sv.voucher.seq} in flight already counts this total; sign a total of at least ${above.sv.voucher.cumulativeAmount + price} with a higher seq`);
        }
        live.push({ sv, price, until: now + RESERVE_MS });
        this.saveInflight(r.tabId, live, cov);
        return { isValid: true, payer: r.agent, applied: true, commitment: commitment(sv.voucher.seq), tab: this.summary(r) } as VerifyResult;
      }

      // Store. A reserved voucher overtaken by a later stored one is paid for by that later total.
      if (stored && sv.voucher.seq < storedSeq && cov.some((x) => x.seq === sv.voucher.seq && x.text === text)) {
        return { isValid: true, payer: r.agent, applied: false, superseded: true, commitment: commitment(storedSeq), tab: this.summary(r) } as VerifyResult;
      }
      const v = await verifyVoucher(sv, terms, { latest: stored }, keys, { now: Math.floor(now / 1000), price, minExpiry: r.minVoucherExpiry });
      if (!v.ok) return refuse(v.reason, v.detail);
      if (v.applied) {
        r.latest = toWire(applyVoucher({ latest: stored }, sv, v).latest!);
        r.updatedAt = now;
        this.d.store.save(r, { at: now, type: 'voucher', data: { seq: sv.voucher.seq, cumulativeAmount: sv.voucher.cumulativeAmount.toString(), price: price.toString() } });
        for (const x of live) if (x.sv.voucher.seq < sv.voucher.seq) cov.push({ seq: x.sv.voucher.seq, text: voucherMessage(x.sv.voucher), until: x.until });
        this.saveInflight(r.tabId, live.filter((x) => x.sv.voucher.seq > sv.voucher.seq), cov);
      }
      return { isValid: true, payer: r.agent, applied: v.applied, commitment: commitment(sv.voucher.seq), tab: this.summary(r) } as VerifyResult;
    });
  }

  /**
   * The seller's call failed after POST /verify: release the voucher's reservation (x402 `cancel`)
   * so the agent's next voucher can take its place. Stores nothing. Only the exact checked voucher
   * releases its reservation.
   */
  async release(req: { tabId: string; voucher: unknown }): Promise<{ released: boolean }> {
    let sv: SignedVoucher;
    try { sv = fromWire(req.voucher); } catch (e) { throw new TabError(400, 'bad_voucher', (e as Error).message); }
    if (req.tabId !== sv.voucher.tabId) throw new TabError(400, 'bad_request', 'the voucher names a different tab than the request');
    return this.locked(req.tabId, async () => {
      const text = voucherMessage(sv.voucher);
      const { reserved: live, covered } = this.loadInflight(req.tabId);
      const rest = live.filter((x) => !(x.sv.voucher.seq === sv.voucher.seq && voucherMessage(x.sv.voucher) === text));
      this.saveInflight(req.tabId, rest, covered);
      return { released: rest.length !== live.length };
    });
  }

  /**
   * After the due date a voucher buys nothing, but a new one signed by the agent proves the agent
   * is alive (D-022): it counts as contact, so delinquency is recorded as `unresponsive`, not
   * `unreachable`. Only a voucher above the latest seq counts; the seller holds every older one
   * and could replay it.
   */
  private async noteLateContact(r: TabRecord, sv: SignedVoucher, keys: AccountKeys, now: number): Promise<void> {
    const v = sv.voucher;
    const same = v.network === r.network && v.ledger === r.ledger && v.tabId === r.tabId && v.agent === r.agent && v.payTo === r.payTo && v.asset === r.asset;
    if (!same || v.seq <= (r.latest?.voucher.seq ?? 0) || !(await signedByAgent(sv, keys))) return;
    const before = r.dunning.lastSeenAt;
    r.dunning = D.onAgentSeen(r.dunning, now);
    if (r.dunning.lastSeenAt === before) return;
    r.updatedAt = now;
    this.d.store.save(r, { at: now, type: 'agent_seen', data: { via: 'late_voucher', seq: v.seq } });
  }

  // ---------------------------------------------------------------- settle
  /**
   * What the agent must sign to settle now. Settling before the due date is allowed and closes the
   * tab. A delinquent tab can still be paid in full; the payment is then recorded on the ledger.
   */
  async settlementInfo(tabId: string): Promise<SettlementInfo> {
    const r = this.d.store.get(tabId);
    if (!r) throw new TabError(404, 'unknown_tab', `no tab ${tabId}`);
    if (!PAYABLE.includes(r.status)) return { required: false, reason: `tab is ${r.status}`, tab: this.summary(r) };
    const decision = await this.decide(r);
    if (decision.action !== 'settle') return { required: false, reason: decision.action, tab: this.summary(r) };
    return { required: true, decision, paymentRequirements: this.d.settler.requirements(decision.amount, r.payTo, r.asset), tab: this.summary(r) };
  }

  /** Quoted from live chain parameters at every call, so the fee share at submission is the current one (D-023). */
  private async decide(r: TabRecord): Promise<SettleDecision> {
    let quote: FeeQuote;
    try { quote = await this.d.chain.feeQuote(r.asset); } catch (e) { throw new TabError(503, 'chain_unavailable', `cannot read fee rates: ${(e as Error).message}`); }
    if (r.status === 'delinquent') {
      // Paying a delinquent debt is always worth it to the agent: it clears its record on the ledger.
      const owed = atomic(outstanding(r));
      if (owed === 0n) return { action: 'nothing_due' };
      return { action: 'settle', amount: owed, fee: quote.fee, feeShareBps: (quote.fee * 10000n + owed - 1n) / owed, belowMinimum: owed < quote.minSettle };
    }
    // A ledger tab has one due date, so every settlement closes the tab: final = true. A small debt
    // can instead be carried into a new tab with a rollover (D-028).
    return decideSettlement(atomic(outstanding(r)), quote, true);
  }

  async settle(tabId: string, paymentPayload: any): Promise<{ success: boolean; transaction: string | null; state: string; tab: TabSummary; errorReason?: string }> {
    return this.locked(tabId, async () => {
      const r = this.d.store.get(tabId);
      if (!r) throw new TabError(404, 'unknown_tab', `no tab ${tabId}`);
      const same = r.settlement && JSON.stringify(r.settlement.payload) === JSON.stringify(paymentPayload);
      if (r.status === 'settled' && same) return { success: true, transaction: r.settlement!.txHash, state: 'finalized', tab: this.summary(r) };
      if (r.status === 'settling' || r.status === 'held') {
        if (same) return { success: false, transaction: r.settlement!.txHash, state: r.settlement!.state, errorReason: r.status === 'held' ? 'held_for_review' : 'settlement_pending', tab: this.summary(r) };
        throw new TabError(409, r.status === 'held' ? 'held_for_review' : 'settlement_pending', r.status === 'held' ? 'a settlement for this tab is held for review' : 'another settlement for this tab is in flight', { txHash: r.settlement?.txHash ?? null });
      }
      if (!PAYABLE.includes(r.status)) throw new TabError(409, 'tab_not_open', `tab is ${r.status}`, r.rolledInto ? { rolledInto: r.rolledInto } : {});
      const late = r.status === 'delinquent';
      const decision = await this.decide(r);
      if (decision.action !== 'settle') throw new TabError(409, 'nothing_to_settle', `decision: ${decision.action}`, { decision });
      const req = this.d.settler.requirements(decision.amount, r.payTo, r.asset);
      const ver = await this.d.settler.verify(paymentPayload, req);
      if (!ver.isValid) throw new TabError(402, 'invalid_payment', ver.invalidMessage || ver.invalidReason || 'payment does not verify', { invalidReason: ver.invalidReason, paymentRequirements: req });
      if (ver.payer !== r.agent) throw new TabError(402, 'wrong_payer', `the tab is owed by ${r.agent}, the payment is from ${ver.payer}`, { paymentRequirements: req });

      const now = this.d.now();
      r.status = 'settling';
      r.dunning = D.onAgentSeen(r.dunning, now);
      r.settlement = { amount: decision.amount.toString(), payload: paymentPayload, txHash: null, submittedAt: null, txExpiry: null, txNonce: null, state: 'prepared', ...(late ? { late: true } : {}) };
      r.updatedAt = now;
      this.d.store.save(r, { at: now, type: 'settlement_prepared', data: { amount: r.settlement.amount, fee: decision.fee.toString(), feeShareBps: decision.feeShareBps.toString() } });

      const res = await this.d.settler.settle(paymentPayload, req, (txHash, txExpiry, txNonce) => {
        const t = this.d.now();
        r.settlement = { ...r.settlement!, txHash, txExpiry, txNonce, submittedAt: t, state: 'submitted' };
        if (!late) {
          if (r.dunning.pending && r.dunning.pending.txHash !== txHash) r.dunning = D.onFailed(r.dunning, r.dunning.pending.txHash);
          r.dunning = D.onSubmitted(r.dunning, txHash, t);
        }
        r.updatedAt = t;
        this.d.store.save(r, { at: t, type: 'settlement_submitting', data: { txHash, txExpiry, txNonce } });
      });
      if (res.success) {
        this.finalizeSettlement(r, res.transaction);
        // finalizeSettlement moves the status on; re-read it (the type checker cannot see the mutation).
        if ((r.status as TabStatus) === 'recording') await this.recordLateSettlement(r).catch(() => undefined); // the scheduler retries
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
    if (r.settlement.late) {
      // The delinquency stays on record; the money moved, so the ledger must hear of it.
      r.status = 'recording';
      r.updatedAt = t;
      this.d.store.save(r, { at: t, type: 'settled_late', data: { txHash, amount: r.settlement.amount } });
      return;
    }
    if (r.dunning.pending && r.dunning.pending.txHash !== txHash) r.dunning = D.onFailed(r.dunning, r.dunning.pending.txHash);
    if (!r.dunning.pending) r.dunning = D.onSubmitted(r.dunning, txHash, t);
    r.dunning = D.onFinalized(r.dunning, txHash, t);
    r.status = 'settled';
    r.updatedAt = t;
    this.d.store.save(r, { at: t, type: 'settled', data: { txHash, amount: r.settlement.amount } });
  }

  /**
   * recordSettlement for a late payment. Idempotent: if the ledger already shows the amount as
   * settled (a crash after sending), nothing is sent again.
   */
  private async recordLateSettlement(r: TabRecord): Promise<void> {
    const s = r.settlement!;
    const onChain = await this.d.ledger.viewTab(r.tabId);
    if (!onChain) throw new Error('tab not on the ledger');
    if (onChain.settledAmount < big(r.settled)) {
      const w = await this.d.ledger.recordSettlement(r.tabId, big(r.settled) - onChain.settledAmount, s.txHash!);
      r.ledgerWrites.push({ entrypoint: 'recordSettlement', txHash: w.txHash });
      this.d.store.save(r, { at: this.d.now(), type: 'ledger_recordSettlement', data: w });
    }
    r.status = 'settled';
    r.updatedAt = this.d.now();
    this.d.store.save(r, { at: r.updatedAt, type: 'settled', data: { txHash: s.txHash, amount: s.amount, late: true } });
  }

  private failSettlement(r: TabRecord, reason: string): void {
    const t = this.d.now();
    if (r.settlement?.txHash && !r.settlement.late) r.dunning = D.onFailed(r.dunning, r.settlement.txHash);
    r.status = r.settlement?.late ? 'delinquent' : 'open';
    r.settlement = { ...r.settlement!, state: 'failed', error: reason };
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
    else if (st === 'absent' && s.txExpiry !== null && this.nowS() > s.txExpiry + 60) await this.expireOrHold(r);
  }

  /**
   * The hash is unknown to the node and the transaction has expired. Before reopening the tab,
   * check the agent's nonce (D-030): if it has moved past the transaction's nonce, a transaction
   * with that nonce was finalized, possibly ours under a hash we got wrong. Reopening would ask the
   * agent to pay twice, so the tab is held for review instead. Unknown nonce, or a read error:
   * hold, too (fail safe for the agent's money).
   */
  private async expireOrHold(r: TabRecord): Promise<void> {
    const s = r.settlement!;
    let next: number | null = null;
    try { next = await this.d.chain.nextNonce(r.agent); } catch { /* hold below */ }
    if (s.txNonce != null && next !== null && next <= s.txNonce) { this.failSettlement(r, 'expired_unsent'); return; }
    const t = this.d.now();
    r.status = 'held'; r.updatedAt = t;
    this.d.store.save(r, {
      at: t, type: 'held_for_review',
      data: { txHash: s.txHash, txNonce: s.txNonce ?? null, agentNextNonce: next, reason: next === null ? 'nonce_unreadable' : s.txNonce == null ? 'tx_nonce_unknown' : 'nonce_used' },
    });
  }

  // ---------------------------------------------------------------- operator: resolve a held tab (D-033)
  /**
   * Resolve a `held` tab (D-030) with a transaction the operator found on the explorer. Both answers
   * are checked on chain, never taken on the operator's word:
   *   paid:     `txHash` is a finalized CCD transfer from the agent to the tab's payTo of exactly
   *             the settlement amount. The tab is settled with that hash.
   *   not_sent: `txHash` is the finalized transaction that used the nonce, sent by the agent, and it
   *             is not such a transfer. The settlement was never sent; the tab reopens.
   */
  async resolveHeld(tabId: string, req: { outcome?: unknown; txHash?: unknown }): Promise<TabSummary> {
    if (req.outcome !== 'paid' && req.outcome !== 'not_sent') throw new TabError(400, 'bad_request', 'outcome must be "paid" or "not_sent"');
    if (typeof req.txHash !== 'string' || !/^[0-9a-f]{64}$/.test(req.txHash)) throw new TabError(400, 'bad_request', 'txHash must be 64 lowercase hex chars');
    const txHash = req.txHash;
    return this.locked(tabId, async () => {
      const r = this.d.store.get(tabId);
      if (!r) throw new TabError(404, 'unknown_tab', `no tab ${tabId}`);
      if (r.status !== 'held') throw new TabError(409, 'not_held', `tab is ${r.status}`);
      if (!this.d.chain.transaction) throw new TabError(501, 'not_supported', 'this chain reader cannot read transactions');
      let tx: TxFacts | null;
      try { tx = await this.d.chain.transaction(txHash); } catch (e) { throw new TabError(503, 'chain_unavailable', (e as Error).message); }
      if (!tx) throw new TabError(409, 'tx_not_final', `transaction ${txHash} is unknown or not finalized`);
      const isOurTransfer = !tx.failed && tx.sender === r.agent && tx.transfer?.to === r.payTo && tx.transfer.amount === big(r.settlement?.amount);
      const t = this.d.now();
      if (req.outcome === 'paid') {
        if (!isOurTransfer) throw new TabError(409, 'not_the_settlement', `transaction ${txHash} is not a transfer of ${r.settlement?.amount} from ${r.agent} to ${r.payTo}`, { tx });
        this.d.store.save({ ...r, updatedAt: t }, { at: t, type: 'resolved', data: { outcome: 'paid', txHash, recorded: r.settlement?.txHash } });
        r.status = 'settling';
        this.finalizeSettlement(r, txHash);
        if ((r.status as TabStatus) === 'recording') await this.recordLateSettlement(r).catch(() => undefined);
      } else {
        if (tx.sender !== r.agent) throw new TabError(409, 'not_the_agents', `transaction ${txHash} was not sent by the agent ${r.agent}`, { tx });
        if (isOurTransfer) throw new TabError(409, 'is_the_settlement', `transaction ${txHash} is the settlement itself; resolve as paid`, { tx });
        this.d.store.save({ ...r, updatedAt: t }, { at: t, type: 'resolved', data: { outcome: 'not_sent', usedBy: txHash } });
        this.failSettlement(r, 'resolved_not_sent');
      }
      return this.summary(this.d.store.get(tabId)!);
    });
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
    for (const r0 of this.d.store.withStatus('opening', 'open', 'settling', 'recording')) {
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
      if (now - r.createdAt > 10 * 60_000) { this.failOpen(r, 'not on ledger after 10 min'); return 'open_failed'; }
      return null;
    }
    if (r.status === 'settling') {
      await this.resolveSettlement(r);
      const after = this.d.store.get(tabId)!;
      if (after.status === 'recording') { await this.recordLateSettlement(after); return 'settlement_settled_late'; }
      return `settlement_${after.status}`;
    }
    if (r.status === 'recording') { await this.recordLateSettlement(r); return 'recorded_late_settlement'; }
    if (r.status !== 'open') return null;
    const policy = dunningPolicyFor(r.graceSeconds);
    const a = D.nextAction(r.dunning, now, policy);
    if (a.type === 'wait' || a.type === 'done' || a.type === 'await_finality') return null;
    if (outstanding(r) === 0n) {
      r.status = 'settled'; r.updatedAt = now;
      this.d.store.save(r, { at: now, type: 'closed', data: { reason: 'nothing_due' } });
      return 'closed_nothing_due';
    }
    if (a.type === 'request_settlement') {
      // The agent learns it is due from the webhook (if it gave one), GET /tabs/:id/settlement, and 402 tab_due.
      r.dunning = D.onRequestSent(r.dunning, now, policy);
      r.updatedAt = now;
      this.d.store.save(r, { at: now, type: 'settlement_requested', data: { attempt: a.attempt, outstanding: outstanding(r).toString() } });
      if (r.notifyUrl && this.d.notifier) {
        const res = await this.d.notifier.notify(r.notifyUrl, {
          type: 'tab_due', tabId, attempt: a.attempt, outstanding: outstanding(r).toString(), asset: r.asset,
          dueAt: r.dueAt, graceEndsAt: r.dueAt + r.graceSeconds, settlementPath: `/tabs/${tabId}/settlement`,
        });
        this.d.store.save({ ...r, updatedAt: this.d.now() }, { at: this.d.now(), type: res.delivered ? 'notified' : 'notify_failed', data: { attempt: a.attempt, ...res } });
      }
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
      this.d.store.save(r, { at: now, type: 'delinquent', data: { kind: a.kind, agentToken: r.agentToken, ...w } });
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

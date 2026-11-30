// Agent side of Tab (BRIEF deliverable 3). Talks to a Tab facilitator over HTTP and signs with the
// agent account's keys. Nothing here holds CCD for fees: the facilitator sponsors the settlement.
//
//   const tab = new TabClient({ facilitator: 'http://127.0.0.1:4020', agent: { address, signer }, agentTokenId: '42' });
//   await tab.open({ payTo: seller, limit: '100000000' });
//   const v = await tab.voucher(1000n);           // one signed voucher per call
//   ...
//   await tab.settle();                            // one sponsored transfer for the total
//
// `tabFetch` wraps fetch for an x402 seller: on a 402 that offers `batch-settlement` it signs a
// voucher for the asked price and retries once with a PAYMENT-SIGNATURE header (x402 v2).
//
// The voucher text is rebuilt here from the same fields, in the same order, as the facilitator's
// `voucherMessage` (facilitator/src/voucher.ts, format x402-tab-voucher/2). test/client.unit.test.ts
// checks every voucher this file signs with the facilitator's own verifier, so the two cannot drift.
import { AccountAddress, buildBasicAccountSigner, signMessage, tokenAddressFromBase58, type AccountSigner } from '@concordium/web-sdk';
import { ExactConcordiumScheme } from '@x402/concordium/exact/client';

export const VOUCHER_TAG = 'x402-tab-voucher/2';

export type VoucherTemplate = { network: string; ledger: string; tabId: string; agent: string; payTo: string; asset: string; minExpiry: number };
export type WireVoucher = {
  voucher: { network: string; ledger: string; tabId: string; agent: string; payTo: string; asset: string; seq: number; cumulativeAmount: string; expiry: number };
  signature: Record<number, Record<number, string>>;
};

export function voucherText(v: WireVoucher['voucher']): string {
  return [
    VOUCHER_TAG, `network:${v.network}`, `ledger:${v.ledger}`, `tab:${v.tabId}`, `agent:${v.agent}`, `payTo:${v.payTo}`,
    `asset:${v.asset}`, `seq:${v.seq}`, `cumulativeAmount:${v.cumulativeAmount}`, `expiry:${v.expiry}`,
  ].join('\n');
}

export async function signWireVoucher(v: WireVoucher['voucher'], agent: AgentKeys): Promise<WireVoucher> {
  if (v.agent !== agent.address) throw new Error('the voucher names another agent');
  const signature = await signMessage(AccountAddress.fromBase58(agent.address), voucherText(v), signerOf(agent));
  return { voucher: v, signature: signature as WireVoucher['signature'] };
}

/**
 * The agent account: its address and either a signer or the raw ed25519 key (hex). Pass `signKey`
 * from code that loads its own copy of the SDK: SDK objects do not cross copies (AGENT.md).
 */
/** The open terms an agent signs (x402-tab-open/1). Same lines, same order as `openMessage` in facilitator/src/voucher.ts. */
export const OPEN_TAG = 'x402-tab-open/1';
export type OpenTerms = {
  network: string; ledger: string; agent: string; agentToken: string; payTo: string; asset: string;
  limit: string; dueInSeconds: number; graceSeconds: number; notifyUrl: string; rolloverFrom: string; openKey: string; expiry: number;
};
export function openText(o: OpenTerms): string {
  return [
    OPEN_TAG, `network:${o.network}`, `ledger:${o.ledger}`, `agent:${o.agent}`, `agentToken:${o.agentToken}`, `payTo:${o.payTo}`,
    `asset:${o.asset}`, `limit:${o.limit}`, `dueInSeconds:${o.dueInSeconds}`, `graceSeconds:${o.graceSeconds}`,
    `notifyUrl:${o.notifyUrl}`, `rolloverFrom:${o.rolloverFrom}`, `openKey:${o.openKey}`, `expiry:${o.expiry}`,
  ].join('\n');
}

export type AgentKeys = { address: string; signer?: AccountSigner; signKey?: string };
const signerOf = (a: AgentKeys): AccountSigner => {
  if (a.signer) return a.signer;
  if (a.signKey && /^[0-9a-f]{64}$/.test(a.signKey)) return buildBasicAccountSigner(a.signKey);
  throw new Error('agent needs a signer or a 64-hex signKey');
};

/** A refusal from the facilitator, with its code and details. */
export class TabClientError extends Error {
  readonly status: number;
  readonly code: string;
  readonly body: any;
  constructor(status: number, body: any) {
    super(`${status} ${body?.error ?? body?.invalidReason ?? 'error'}: ${body?.message ?? body?.invalidMessage ?? ''}`);
    this.status = status;
    this.code = body?.error ?? body?.invalidReason ?? 'error';
    this.body = body;
  }
}

export type OpenOptions = {
  payTo: string;
  /** Atomic units, decimal string. */
  limit: string;
  asset?: string;
  dueInSeconds?: number;
  graceSeconds?: number;
  notifyUrl?: string;
  openKey?: string;
};

export type TabClientOptions = {
  facilitator: string;
  agent: AgentKeys;
  /** The agent's CIS-8004 token id, or its badge (Base58Check token address). */
  agentTokenId?: string;
  agentBadge?: string;
  fetch?: typeof fetch;
  /** The facilitator's network and ledger, for signing opens. Default: read once from its GET /supported. */
  network?: string;
  ledger?: string;
  /** The facilitator's defaults, used when an open does not name them (must match its config). */
  defaultDueSeconds?: number;
  defaultGraceSeconds?: number;
  /** Clock for the open authorization's expiry (unix ms). Default Date.now; the 300 s expiry tolerates that much skew. */
  now?: () => number;
  /** Builds the signed exact transfer. Default: @x402/concordium's client, which reads the nonce from a testnet node. */
  exact?: { createPaymentPayload(x402Version: number, requirements: any): Promise<any> };
};

type State = { template: VoucherTemplate; seq: number; total: bigint; latest: WireVoucher | null };

const j = (x: unknown) => JSON.stringify(x, (_, v) => (typeof v === 'bigint' ? v.toString() : v));

export class TabClient {
  private readonly o: TabClientOptions;
  private readonly f: typeof fetch;
  private s: State | null = null;
  constructor(o: TabClientOptions) {
    if (!o.agentTokenId && !o.agentBadge) throw new Error('agentTokenId or agentBadge is required');
    this.o = o;
    this.f = o.fetch ?? fetch;
  }

  get tabId(): string | null { return this.s?.template.tabId ?? null; }
  get total(): bigint { return this.s?.total ?? 0n; }
  /** The latest signed voucher. Keep it: it is the agent's own receipt of what it owes. */
  get latest(): WireVoucher | null { return this.s?.latest ?? null; }

  private async call(method: string, path: string, body?: unknown): Promise<any> {
    const r = await this.f(new URL(path, this.o.facilitator), { method, headers: body === undefined ? {} : { 'content-type': 'application/json' }, body: body === undefined ? undefined : j(body) });
    const b = await r.json().catch(() => ({}));
    if (r.status >= 400) throw new TabClientError(r.status, b);
    return b;
  }

  private ref() { return this.o.agentBadge ? { agentBadge: this.o.agentBadge } : { agentTokenId: this.o.agentTokenId }; }

  private where: Promise<{ network: string; ledger: string }> | null = null;
  /** Network and ledger of the facilitator: from the options, or its GET /supported (read once). */
  private facilitatorTerms(): Promise<{ network: string; ledger: string }> {
    if (this.o.network && this.o.ledger) return Promise.resolve({ network: this.o.network, ledger: this.o.ledger });
    this.where ??= this.call('GET', '/supported').then((s) => {
      const k = (s?.kinds ?? []).find((x: any) => x?.scheme === 'batch-settlement');
      if (!k?.network || !k?.extra?.ledger) throw new Error('the facilitator does not name its network and ledger in GET /supported');
      return { network: k.network as string, ledger: k.extra.ledger as string };
    }).catch((e) => { this.where = null; throw e; });
    return this.where;
  }

  private tokenId(): string {
    if (this.o.agentTokenId) return this.o.agentTokenId;
    const t = tokenAddressFromBase58(this.o.agentBadge!);
    return Buffer.from(t.id, 'hex').readBigUInt64LE(0).toString();
  }

  /**
   * The request body for POST /tabs, signed by the agent (x402-tab-open/1): only the agent can open
   * a tab in its name. `openKey` (random if not given) makes a retry return the same tab.
   */
  private async signedOpen(opts: OpenOptions, extra: { rolloverFrom?: string } = {}) {
    const { network, ledger } = await this.facilitatorTerms();
    const openKey = opts.openKey ?? `k${Buffer.from(crypto.getRandomValues(new Uint8Array(12))).toString('hex')}`;
    const expiry = Math.floor((this.o.now ?? Date.now)() / 1000) + 300;
    const terms: OpenTerms = {
      network, ledger, agent: this.o.agent.address, agentToken: this.tokenId(), payTo: opts.payTo, asset: opts.asset ?? 'CCD', limit: opts.limit,
      dueInSeconds: opts.dueInSeconds ?? this.o.defaultDueSeconds ?? 24 * 3600, graceSeconds: opts.graceSeconds ?? this.o.defaultGraceSeconds ?? 72 * 3600,
      notifyUrl: opts.notifyUrl ? new URL(opts.notifyUrl).toString() : '', rolloverFrom: extra.rolloverFrom ?? '', openKey, expiry,
    };
    const signature = await signMessage(AccountAddress.fromBase58(this.o.agent.address), openText(terms), signerOf(this.o.agent));
    return {
      agent: this.o.agent.address, ...this.ref(), ...opts, openKey, dueInSeconds: terms.dueInSeconds, graceSeconds: terms.graceSeconds,
      ...(opts.notifyUrl ? { notifyUrl: terms.notifyUrl } : {}), authorization: { expiry, signature },
    };
  }

  /** Open a tab (or get the same one back for the same openKey). */
  async open(opts: OpenOptions): Promise<any> {
    const r = await this.call('POST', '/tabs', await this.signedOpen(opts));
    this.adopt(r.voucherTemplate, r.tab);
    return r.tab;
  }

  private adopt(template: VoucherTemplate, tab: { seq: number; cumulativeAmount: string }, latest: WireVoucher | null = null) {
    if (template.agent !== this.o.agent.address) throw new Error('the facilitator returned a tab for another agent');
    this.s = { template, seq: tab.seq, total: BigInt(tab.cumulativeAmount), latest };
  }

  /** Sign the next voucher: the running total rises by `price`. Does not send it. */
  async voucher(price: bigint, expiry?: number): Promise<WireVoucher> {
    if (!this.s) throw new Error('open a tab first');
    if (price < 0n) throw new Error('price must not be negative');
    const { minExpiry, ...base } = this.s.template;
    // Take seq and total before any await, so concurrent calls each get their own place.
    this.s.seq += 1;
    this.s.total += price;
    const v = { ...base, seq: this.s.seq, cumulativeAmount: this.s.total.toString(), expiry: expiry ?? minExpiry };
    const w = await signWireVoucher(v, this.o.agent);
    if (!this.s.latest || this.s.latest.voucher.seq < v.seq) this.s.latest = w;
    return w;
  }

  /**
   * The x402 v2 PaymentPayload carrying a voucher, for a PAYMENT-SIGNATURE header:
   * `{ x402Version: 2, accepted, payload }`, with the scheme in `accepted` (genchi 27 Nov: v2 has
   * no top-level scheme or network). `accepted` is the seller's offer; without one, a minimal one
   * is built from the voucher.
   */
  paymentPayload(w: WireVoucher, accepted?: any, price?: bigint) {
    const offer = accepted ?? {
      scheme: 'batch-settlement', network: w.voucher.network, asset: w.voucher.asset, payTo: w.voucher.payTo,
      ...(price !== undefined ? { amount: price.toString() } : {}), extra: { tabId: w.voucher.tabId },
    };
    return { x402Version: 2, accepted: offer, payload: w };
  }

  /**
   * Reset seq and total to what the facilitator accepted. Use it after a call failed: the voucher
   * signed for it raised the local total, and the next voucher would otherwise include that price.
   * A seller still holding the unsent voucher can no longer use it once a higher seq is accepted.
   */
  async sync(): Promise<void> {
    const t = await this.status();
    this.s!.seq = t.seq;
    this.s!.total = BigInt(t.cumulativeAmount);
  }

  async status(): Promise<any> {
    if (!this.s) throw new Error('open a tab first');
    return this.call('GET', `/tabs/${this.s.template.tabId}`);
  }

  /**
   * Settle the tab with one sponsored transfer signed by the agent. Returns null when nothing has
   * to be paid (nothing owed, or dust below the fee).
   */
  async settle(): Promise<{ transaction: string | null; state: string } | null> {
    if (!this.s) throw new Error('open a tab first');
    const id = this.s.template.tabId;
    const info = await this.call('GET', `/tabs/${id}/settlement`);
    if (!info.required) return null;
    const req = info.paymentRequirements;
    const exact = this.o.exact ?? new ExactConcordiumScheme({ accountAddress: AccountAddress.fromBase58(this.o.agent.address), signer: signerOf(this.o.agent) } as any);
    const paymentPayload = { ...(await exact.createPaymentPayload(2, req)), accepted: req };
    const r = await this.call('POST', `/tabs/${id}/settle`, { paymentPayload });
    return { transaction: r.transaction ?? null, state: r.state };
  }

  /**
   * Carry the small debt of this (due) tab into a new tab (D-028). The agent picks the new tab id
   * and signs voucher 1 on it for exactly the carried amount, so the debt stays agent-signed.
   */
  async rollover(opts: OpenOptions & { carried: bigint; ledger: string; network: string; expiry: number }): Promise<any> {
    if (!this.s) throw new Error('open a tab first');
    const tabId = Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString('hex');
    const carryVoucher = await signWireVoucher({
      network: opts.network, ledger: opts.ledger, tabId, agent: this.o.agent.address, payTo: opts.payTo, asset: opts.asset ?? 'CCD',
      seq: 1, cumulativeAmount: opts.carried.toString(), expiry: opts.expiry,
    }, this.o.agent);
    const { carried: _c, ledger: _l, network: _n, expiry: _e, ...rest } = opts;
    const r = await this.call('POST', '/tabs', { ...(await this.signedOpen(rest, { rolloverFrom: this.s.template.tabId })), rolloverFrom: this.s.template.tabId, tabId, carryVoucher });
    this.adopt(r.voucherTemplate, r.tab, carryVoucher);
    return r.tab;
  }
}

const b64 = (x: unknown) => Buffer.from(j(x)).toString('base64');
const unb64 = (s: string) => JSON.parse(Buffer.from(s, 'base64').toString('utf8'));

/**
 * fetch for an x402 seller that accepts Tab vouchers. On a 402 whose PAYMENT-REQUIRED header (or
 * JSON body) offers `batch-settlement` for this tab's seller, it signs one voucher for the asked
 * amount and retries once. Opens a tab first if `open` is given and none is open.
 */
export async function tabFetch(client: TabClient, input: string | URL, init: RequestInit = {}, open?: Omit<OpenOptions, 'payTo'>): Promise<Response> {
  const f = (client as any).f as typeof fetch;
  const first = await f(input, init);
  if (first.status !== 402) return first;
  let required: any = null;
  const h = first.headers.get('payment-required');
  try { required = h ? unb64(h) : await first.clone().json(); } catch { return first; }
  const offer = (required?.accepts ?? []).find((a: any) => a?.scheme === 'batch-settlement');
  if (!offer) return first;
  if (!client.tabId) {
    if (!open) return first;
    await client.open({ ...open, payTo: offer.payTo, asset: offer.asset ?? 'CCD' });
  }
  const w = await client.voucher(BigInt(offer.amount));
  const headers = new Headers(init.headers);
  headers.set('payment-signature', b64(client.paymentPayload(w, offer)));
  return f(input, { ...init, headers });
}

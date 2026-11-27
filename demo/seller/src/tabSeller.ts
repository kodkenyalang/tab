// Seller side of Tab: the x402 resource-server half for `batch-settlement` vouchers. No framework
// and no Concordium SDK: it only speaks HTTP + JSON to a Tab facilitator (AGENT.md §10).
//
// Per paid request (x402 v2 default flow, genchi 27 Nov):
//   1. no PAYMENT-SIGNATURE header       -> 402 with PAYMENT-REQUIRED (base64 JSON) offering batch-settlement
//   2. header present                    -> facilitator POST /verify (checks, stores nothing)
//   3. invalid                           -> 402 with the facilitator's reason (tab_due, tab_exhausted, ...)
//   4. valid                             -> run the handler
//   5. handler failed                    -> facilitator POST /settle with cancel (releases the voucher);
//                                           its error to the client; nothing is settled, so it costs nothing
//   6. handler succeeded                 -> facilitator POST /settle (stores the voucher), then 200 with
//                                           PAYMENT-RESPONSE: { success, transaction: <commitment id>, network, payer }
//
// The seller keeps the latest voucher it settled for each tab (D-008): with it, a lost facilitator
// database is not lost revenue (docs/runbook.md).

export type TabSellerOptions = {
  /** Base URL of the Tab facilitator. */
  facilitator: string;
  /** This seller's account: where every tab it offers settles to. */
  payTo: string;
  /** This seller's facilitator API key (TAB_SELLER_KEYS on the facilitator). */
  apiKey: string;
  /** CAIP-2 network and asset, as the facilitator's GET /supported lists them. */
  network: string;
  asset?: string;
  fetch?: typeof fetch;
};

export type PaidResult = { status: number; headers: Record<string, string>; body: unknown };
type Handler = () => Promise<{ status: number; body: unknown }>;

const b64 = (x: unknown) => Buffer.from(JSON.stringify(x)).toString('base64');
const unb64 = (s: string) => JSON.parse(Buffer.from(s, 'base64').toString('utf8'));

export class TabSeller {
  private readonly o: TabSellerOptions;
  private readonly f: typeof fetch;
  /** tabId -> the latest voucher this seller settled (the agent-signed proof of what it is owed). */
  readonly latest = new Map<string, unknown>();
  constructor(o: TabSellerOptions) { this.o = o; this.f = o.fetch ?? fetch; }

  /** The offer for one call at `price` (atomic units). */
  offer(price: bigint) {
    return {
      scheme: 'batch-settlement', network: this.o.network, amount: price.toString(), asset: this.o.asset ?? 'CCD', payTo: this.o.payTo,
      maxTimeoutSeconds: 300, extra: { facilitator: this.o.facilitator, voucherFormat: 'x402-tab-voucher/2' },
    };
  }

  private async fac(path: string, body: unknown): Promise<{ status: number; body: any }> {
    const r = await this.f(new URL(path, this.o.facilitator), {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${this.o.apiKey}` }, body: JSON.stringify(body),
    });
    return { status: r.status, body: await r.json().catch(() => ({})) };
  }

  /** Charge `price` for one call to `handler`. `paymentHeader` is the request's PAYMENT-SIGNATURE header. */
  async paid(resource: string, price: bigint, paymentHeader: string | undefined, handler: Handler): Promise<PaidResult> {
    const offer = this.offer(price);
    const required = (error: string, extra: Record<string, unknown> = {}) => {
      const pr = { x402Version: 2, error, resource: { url: resource }, accepts: [offer], ...extra };
      return { status: 402, headers: { 'payment-required': b64(pr), 'content-type': 'application/json' }, body: pr };
    };
    if (!paymentHeader) return required('payment required');
    let pp: any;
    try { pp = unb64(paymentHeader); } catch { return required('PAYMENT-SIGNATURE is not base64 JSON'); }
    if (pp?.x402Version !== 2 || pp?.accepted?.scheme !== 'batch-settlement') return required('only x402 v2 batch-settlement vouchers are accepted');
    if (String(pp.accepted.amount) !== offer.amount || pp.accepted.payTo !== offer.payTo) return required('the voucher answers a different offer');
    const tabId = pp?.payload?.voucher?.tabId;
    const paymentRequirements = { ...offer, extra: { ...offer.extra, tabId } };

    const v = await this.fac('/verify', { paymentPayload: pp, paymentRequirements });
    if (v.status !== 200 || !v.body?.isValid) {
      return required(v.body?.invalidMessage ?? v.body?.message ?? 'voucher refused', { reason: v.body?.invalidReason ?? v.body?.error, tab: v.body?.tab });
    }
    let out: { status: number; body: unknown };
    try { out = await handler(); } catch (e) { out = { status: 500, body: { error: 'handler_failed', message: String((e as Error).message) } }; }
    if (out.status >= 400) {
      // Not settled, so it costs nothing; cancel releases the voucher so the agent can reuse its place.
      await this.fac('/settle', { paymentPayload: pp, paymentRequirements, cancel: true }).catch(() => undefined);
      return { status: out.status, headers: { 'content-type': 'application/json' }, body: out.body };
    }

    const s = await this.fac('/settle', { paymentPayload: pp, paymentRequirements });
    // A voucher overtaken by a later one (calls in parallel) comes back as success: the facilitator
    // checked at /verify that the later total includes this call.
    if (s.status !== 200 || !s.body?.success) {
      // Served but not stored (a race with another call, or the tab fell due in between). Say so; do not hide it.
      return { status: 402, headers: { 'content-type': 'application/json' }, body: { error: 'settle_failed', reason: s.body?.errorReason ?? s.body?.error, message: s.body?.errorMessage ?? s.body?.message } };
    }
    this.latest.set(tabId, pp.payload);
    const resp = { success: true, transaction: s.body.transaction, network: s.body.network, payer: s.body.payer };
    return { status: out.status, headers: { 'payment-response': b64(resp), 'content-type': 'application/json' }, body: out.body };
  }
}

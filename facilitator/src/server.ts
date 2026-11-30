// HTTP + JSON in front of TabService (AGENT.md §10). No framework: node:http only.
//
// Routes
//   GET  /supported                     what this facilitator offers
//   POST /tabs                          open a tab (registry check, owner identity check, openTab on the ledger)
//   GET  /tabs/:id                      tab summary
//   GET  /tabs/:id/events               the tab's history, one event per state change
//   GET  /tabs/:id/settlement           what the agent must sign to settle (x402 exact requirements)
//   POST /tabs/:id/record               put the latest voucher on the ledger now (seller only)
//   POST /tabs/:id/settle               redeem: submit the agent-signed transfer for the tab, wait for finality
//   POST /tabs/:id/resolve              operator: resolve a held tab with a transaction checked on chain (D-033)
//   POST /verify                        x402: check one voucher for one call, store nothing (seller only)
//   POST /settle                        x402: store the voucher after the call was served; returns the
//                                       commitment id "<ledger>/<tab>/<seq>" as `transaction` (seller only).
//                                       With `cancel: true`: the call failed; release the voucher, charge nothing.
//                                       Legacy: a body with `tabId` is a redemption, as POST /tabs/:id/settle.
//
// x402 lifecycle for batch-settlement (genchi 27 Nov, spec/scheme_batch_settlement_concordium.md):
// the seller verifies before serving and settles after, so a call that failed charges nothing. The
// charged amount must equal the price the voucher paid for: no dynamic pricing, because the ledger
// records the signed total at delinquency.
//
// Who may call what (D-029). With seller keys configured:
//   - /verify and /tabs/:id/record need `Authorization: Bearer <key>`, and the key's seller must be
//     the tab's payTo: a seller sees and records only its own tabs;
//   - POST /tabs only opens tabs that pay a configured seller, so nobody can spend the operator's
//     openTab fees on tabs for sellers that do not exist;
//   - /settle needs no key: the payment is signed by the agent, and the service checks the payer.
// Without seller keys the server runs open, and main.ts refuses to bind anything but loopback.
// POST /tabs is rate-limited per agent account and per client address in either mode.
//
// Errors are { error, message, ...details } with an HTTP status that says who must act:
// 400 fix the request, 401 authenticate, 402 pay or re-sign, 403 not allowed, 404 unknown,
// 409 wrong state, 429 slow down, 5xx retry.
import crypto from 'node:crypto';
import http from 'node:http';
import net from 'node:net';
import { TabError, type TabService } from './service.ts';

const json = (x: unknown) => JSON.stringify(x, (_, v) => (typeof v === 'bigint' ? v.toString() : v));
const MAX_BODY = 64 * 1024;

export type SupportedInfo = Record<string, unknown>;

/** One seller's API key, stored as its SHA-256 so the key file holds no usable secret. */
export type SellerKey = { name: string; payTo: string; keySha256: string };

export type ServerOptions = {
  log?: (line: string) => void;
  /** null or absent: open mode (loopback only). A function is read on every request, so keys can be reloaded (D-034). */
  sellers?: SellerKey[] | null | (() => SellerKey[] | null);
  /** SHA-256 of the operator key for POST /tabs/:id/resolve. Absent: the route is off (D-033). */
  adminKeySha256?: string | null;
  /**
   * Behind a reverse proxy on this host every connection comes from loopback, which would make the
   * per-client limit one global limit. With trustProxy, a loopback connection's client is the first
   * X-Forwarded-For address. Never trusted from a non-loopback peer.
   */
  trustProxy?: boolean;
  /** Durable rate limiting (TabStore.rateTake). Absent: in memory. */
  rateStore?: { rateTake(key: string, now: number, max: number, windowMs: number): number } | null;
  /** Requests to POST /tabs allowed per rolling hour. */
  opensPerAgentPerHour?: number;
  opensPerClientPerHour?: number;
  now?: () => number;
};

export const sha256hex = (s: string) => crypto.createHash('sha256').update(s, 'utf8').digest('hex');

/** Validate a seller key list (from TAB_SELLER_KEYS). Throws with the first problem found. */
export function parseSellerKeys(raw: unknown): SellerKey[] {
  if (!Array.isArray(raw) || raw.length === 0) throw new Error('seller keys must be a non-empty JSON array');
  const seen = new Set<string>();
  return raw.map((k: any, i) => {
    if (typeof k?.name !== 'string' || !k.name) throw new Error(`seller ${i}: name is required`);
    if (typeof k?.payTo !== 'string' || !k.payTo) throw new Error(`seller ${i}: payTo is required`);
    if (typeof k?.keySha256 !== 'string' || !/^[0-9a-f]{64}$/.test(k.keySha256)) throw new Error(`seller ${i}: keySha256 must be 64 lowercase hex chars`);
    if (seen.has(k.keySha256)) throw new Error(`seller ${i}: duplicate key`);
    seen.add(k.keySha256);
    return { name: k.name, payTo: k.payTo, keySha256: k.keySha256 };
  });
}

/** Rolling one-hour window per key. Small and in memory: a restart forgets it, which is acceptable for a rate limit. */
export class RateLimiter {
  private readonly hits = new Map<string, number[]>();
  private readonly perHour: number;
  private readonly now: () => number;
  constructor(perHour: number, now: () => number = Date.now) { this.perHour = perHour; this.now = now; }
  /** Returns 0 if allowed (and counts it), or the seconds until the next request is allowed. */
  take(key: string): number {
    const t = this.now();
    const list = (this.hits.get(key) ?? []).filter((x) => t - x < 3600_000);
    if (list.length >= this.perHour) { this.hits.set(key, list); return Math.ceil((list[0] + 3600_000 - t) / 1000); }
    list.push(t);
    this.hits.set(key, list);
    if (this.hits.size > 10_000) for (const [k, v] of this.hits) if (!v.some((x) => t - x < 3600_000)) this.hits.delete(k);
    return 0;
  }
}

async function body(req: http.IncomingMessage): Promise<any> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > MAX_BODY) throw new TabError(413, 'body_too_large', `request body over ${MAX_BODY} bytes`);
    chunks.push(c as Buffer);
  }
  if (!chunks.length) return {};
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw new TabError(400, 'bad_json', 'request body is not JSON'); }
}

export function createServer(svc: TabService, supported: SupportedInfo, opts: ServerOptions | ((line: string) => void) = {}): http.Server {
  const o: ServerOptions = typeof opts === 'function' ? { log: opts } : opts;
  const log = o.log ?? (() => {});
  let cachedFrom: SellerKey[] | null | undefined;
  let byKey: Map<string, SellerKey> | null = null, payTos: Set<string> | null = null;
  const sellersNow = () => {
    const list = typeof o.sellers === 'function' ? o.sellers() : o.sellers ?? null;
    if (list !== cachedFrom) {
      cachedFrom = list;
      byKey = list ? new Map(list.map((s) => [s.keySha256, s])) : null;
      payTos = list ? new Set(list.map((s) => s.payTo)) : null;
    }
  };
  const now = o.now ?? Date.now;
  const agentMax = o.opensPerAgentPerHour ?? 20, clientMax = o.opensPerClientPerHour ?? 120;
  const perAgentMem = new RateLimiter(agentMax, o.now), perClientMem = new RateLimiter(clientMax, o.now);
  const take = (kind: 'agent' | 'client', key: string) =>
    o.rateStore ? o.rateStore.rateTake(`${kind}:${key}`, now(), kind === 'agent' ? agentMax : clientMax, 3600_000) : (kind === 'agent' ? perAgentMem : perClientMem).take(key);
  const clientOf = (req: http.IncomingMessage): string => {
    const peer = (req.socket.remoteAddress ?? '?').replace(/^::ffff:/, '');
    if (!o.trustProxy || !(peer === '127.0.0.1' || peer === '::1')) return peer;
    const first = String(req.headers['x-forwarded-for'] ?? '').split(',')[0].trim().replace(/^::ffff:/, '');
    return net.isIP(first) ? first : peer;
  };
  const asAdmin = (req: http.IncomingMessage) => {
    if (!o.adminKeySha256) throw new TabError(404, 'not_found', 'the operator route is off (set TAB_ADMIN_KEY_SHA256)');
    const m = /^Bearer (\S{16,256})$/.exec(req.headers.authorization ?? '');
    if (!m || sha256hex(m[1]) !== o.adminKeySha256) throw new TabError(401, 'unauthorized', 'the operator key is required');
  };

  /** Seller check for a tab-scoped seller route. No-op in open mode. */
  const asSeller = (req: http.IncomingMessage, tabId: unknown) => {
    sellersNow();
    if (!byKey) return;
    const m = /^Bearer (\S{16,256})$/.exec(req.headers.authorization ?? '');
    const seller = m ? byKey.get(sha256hex(m[1])) : undefined;
    if (!seller) throw new TabError(401, 'unauthorized', 'a seller API key is required: Authorization: Bearer <key>');
    if (typeof tabId !== 'string' || !/^[0-9a-f]{32}$/.test(tabId)) throw new TabError(400, 'bad_request', 'tabId is required');
    if (svc.payToOf(tabId) !== seller.payTo) throw new TabError(403, 'wrong_seller', `tab ${tabId} does not pay seller ${seller.name}`);
  };

  return http.createServer(async (req, res) => {
    const t0 = Date.now();
    const send = (status: number, payload: unknown, headers: Record<string, string> = {}) => {
      res.writeHead(status, { 'content-type': 'application/json', ...headers });
      res.end(json(payload));
      log(`${req.method} ${req.url} ${status} ${Date.now() - t0}ms`);
    };
    try {
      const url = new URL(req.url ?? '/', 'http://local');
      const parts = url.pathname.split('/').filter(Boolean);
      const m = req.method ?? 'GET';
      const tabId = parts[0] === 'tabs' ? parts[1] : undefined;
      if (tabId !== undefined && !/^[0-9a-f]{32}$/.test(tabId)) throw new TabError(400, 'bad_request', 'tab id must be 32 lowercase hex chars');

      if (m === 'GET' && url.pathname === '/supported') return send(200, supported);
      if (m === 'POST' && url.pathname === '/tabs') {
        const b = await body(req);
        const wait = Math.max(take('client', clientOf(req)), typeof b?.agent === 'string' ? take('agent', b.agent) : 0);
        sellersNow();
        if (wait > 0) return send(429, { error: 'rate_limited', message: `too many tab opens; retry in ${wait} s`, retryAfterSeconds: wait }, { 'retry-after': String(wait) });
        if (payTos && !payTos.has(b?.payTo)) throw new TabError(403, 'unknown_seller', 'payTo is not a seller of this facilitator');
        const r = await svc.open(b);
        return send(r.created ? 201 : 200, r);
      }
      if (m === 'GET' && tabId && parts.length === 2) return send(200, svc.get(tabId));
      if (m === 'GET' && tabId && parts[2] === 'events' && parts.length === 3) return send(200, svc.events(tabId));
      if (m === 'GET' && tabId && parts[2] === 'settlement' && parts.length === 3) return send(200, await svc.settlementInfo(tabId));
      if (m === 'POST' && tabId && parts[2] === 'record' && parts.length === 3) {
        asSeller(req, tabId);
        return send(200, await svc.recordLatest(tabId));
      }
      const redeem = async (id: string, paymentPayload: unknown) => {
        const r = await svc.settle(id, paymentPayload);
        return send(r.success ? 200 : r.errorReason === 'settlement_pending' || r.errorReason === 'held_for_review' ? 202 : 402, r);
      };
      if (m === 'POST' && tabId && parts[2] === 'settle' && parts.length === 3) return redeem(tabId, (await body(req))?.paymentPayload);
      if (m === 'POST' && tabId && parts[2] === 'resolve' && parts.length === 3) {
        asAdmin(req);
        return send(200, await svc.resolveHeld(tabId, await body(req)));
      }
      if (m === 'POST' && (url.pathname === '/verify' || url.pathname === '/settle')) {
        const b = await body(req);
        if (url.pathname === '/settle' && typeof b?.tabId === 'string') {
          if (!/^[0-9a-f]{32}$/.test(b.tabId)) throw new TabError(400, 'bad_request', 'tab id must be 32 lowercase hex chars');
          return redeem(b.tabId, b.paymentPayload);
        }
        // x402 facilitator shape: { paymentPayload: { x402Version, accepted, payload: <voucher> }, paymentRequirements }
        const pp = b?.paymentPayload, pr = b?.paymentRequirements;
        if (url.pathname === '/settle' && !pp && !pr) throw new TabError(400, 'bad_request', 'tabId is required');
        const scheme = pp?.accepted?.scheme ?? pp?.scheme ?? pr?.scheme;
        if (scheme !== undefined && scheme !== 'batch-settlement') throw new TabError(400, 'unsupported_scheme', `this facilitator takes batch-settlement vouchers, not ${scheme}`);
        const id = pr?.extra?.tabId ?? pp?.payload?.voucher?.tabId;
        asSeller(req, id);
        const price = pr?.amount;
        if (pp?.accepted?.amount !== undefined && String(pp.accepted.amount) !== String(price)) {
          throw new TabError(400, 'dynamic_pricing_unsupported', 'the charged amount must equal the amount the voucher paid for (accepted.amount)');
        }
        if (url.pathname === '/settle' && (b?.cancel === true || pp?.payload?.cancel === true)) {
          // x402 cancel: the call failed after /verify; release the reservation, charge nothing.
          const voucher = pp?.payload?.voucher ? { voucher: pp.payload.voucher, signature: pp.payload.signature } : pp?.payload;
          const rel = await svc.release({ tabId: id, voucher });
          return send(200, { success: true, cancelled: true, released: rel.released, transaction: '', network: undefined });
        }
        const store = url.pathname === '/settle';
        const r = await svc.verify({ tabId: id, price, voucher: pp?.payload }, { store });
        if (!store) return send(r.isValid ? 200 : 402, r);
        // x402 SettlementResponse: `transaction` carries the commitment identifier for batch-settlement.
        if (r.isValid) return send(200, { success: true, transaction: r.commitment, network: r.tab.network, payer: r.payer, applied: r.applied, tab: r.tab });
        return send(402, { success: false, errorReason: r.invalidReason, errorMessage: r.invalidMessage, transaction: '', network: r.tab?.network, payer: r.payer, tab: r.tab });
      }
      throw new TabError(404, 'not_found', `${m} ${url.pathname} is not a route; see GET /supported`);
    } catch (e) {
      if (e instanceof TabError) return send(e.status, { error: e.code, message: e.message, ...e.details });
      return send(500, { error: 'internal', message: String((e as Error)?.message ?? e) });
    }
  });
}

// HTTP + JSON in front of TabService (AGENT.md §10). No framework: node:http only.
//
// Routes
//   GET  /supported                     what this facilitator offers
//   POST /tabs                          open a tab (registry check, owner identity check, openTab on the ledger)
//   GET  /tabs/:id                      tab summary
//   GET  /tabs/:id/events               the tab's history, one event per state change
//   GET  /tabs/:id/settlement           what the agent must sign to settle (x402 exact requirements)
//   POST /tabs/:id/record               put the latest voucher on the ledger now (seller only)
//   POST /verify                        x402-style: verify and accept one voucher for one call (seller only)
//   POST /settle                        x402-style: submit the agent-signed settlement, wait for finality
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
import { TabError, type TabService } from './service.ts';

const json = (x: unknown) => JSON.stringify(x, (_, v) => (typeof v === 'bigint' ? v.toString() : v));
const MAX_BODY = 64 * 1024;

export type SupportedInfo = Record<string, unknown>;

/** One seller's API key, stored as its SHA-256 so the key file holds no usable secret. */
export type SellerKey = { name: string; payTo: string; keySha256: string };

export type ServerOptions = {
  log?: (line: string) => void;
  /** null or absent: open mode (loopback only). */
  sellers?: SellerKey[] | null;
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
  const byKey = o.sellers ? new Map(o.sellers.map((s) => [s.keySha256, s])) : null;
  const payTos = o.sellers ? new Set(o.sellers.map((s) => s.payTo)) : null;
  const perAgent = new RateLimiter(o.opensPerAgentPerHour ?? 20, o.now);
  const perClient = new RateLimiter(o.opensPerClientPerHour ?? 120, o.now);

  /** Seller check for a tab-scoped seller route. No-op in open mode. */
  const asSeller = (req: http.IncomingMessage, tabId: unknown) => {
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
        const wait = Math.max(perClient.take(req.socket.remoteAddress ?? '?'), typeof b?.agent === 'string' ? perAgent.take(b.agent) : 0);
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
      if (m === 'POST' && url.pathname === '/verify') {
        // x402 facilitator shape: { paymentPayload: { payload: <voucher> }, paymentRequirements: { amount, extra: { tabId } } }
        const b = await body(req);
        const id = b?.paymentRequirements?.extra?.tabId;
        asSeller(req, id);
        const r = await svc.verify({ tabId: id, price: b?.paymentRequirements?.amount, voucher: b?.paymentPayload?.payload });
        return send(r.isValid ? 200 : 402, r);
      }
      if (m === 'POST' && url.pathname === '/settle') {
        const b = await body(req);
        if (typeof b?.tabId !== 'string' || !/^[0-9a-f]{32}$/.test(b.tabId)) throw new TabError(400, 'bad_request', 'tabId is required');
        const r = await svc.settle(b.tabId, b.paymentPayload);
        return send(r.success ? 200 : r.errorReason === 'settlement_pending' || r.errorReason === 'held_for_review' ? 202 : 402, r);
      }
      throw new TabError(404, 'not_found', `${m} ${url.pathname} is not a route; see GET /supported`);
    } catch (e) {
      if (e instanceof TabError) return send(e.status, { error: e.code, message: e.message, ...e.details });
      return send(500, { error: 'internal', message: String((e as Error)?.message ?? e) });
    }
  });
}

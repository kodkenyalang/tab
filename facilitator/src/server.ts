// HTTP + JSON in front of TabService (AGENT.md §10). No framework: node:http only.
//
// Routes
//   GET  /supported                     what this facilitator offers
//   POST /tabs                          open a tab (owner identity check, openTab on the ledger)
//   GET  /tabs/:id                      tab summary
//   GET  /tabs/:id/events               the tab's history, one event per state change
//   GET  /tabs/:id/settlement           what the agent must sign to settle (x402 exact requirements)
//   POST /tabs/:id/record               put the latest voucher on the ledger now (seller request)
//   POST /verify                        x402-style: verify and accept one voucher for one call
//   POST /settle                        x402-style: submit the agent-signed settlement, wait for finality
//
// Errors are { error, message, ...details } with an HTTP status that says who must act:
// 400 fix the request, 402 pay or re-sign, 403 not eligible, 404 unknown, 409 wrong state, 5xx retry.
import http from 'node:http';
import { TabError, type TabService } from './service.ts';

const json = (x: unknown) => JSON.stringify(x, (_, v) => (typeof v === 'bigint' ? v.toString() : v));
const MAX_BODY = 64 * 1024;

export type SupportedInfo = Record<string, unknown>;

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

export function createServer(svc: TabService, supported: SupportedInfo, log: (line: string) => void = () => {}): http.Server {
  return http.createServer(async (req, res) => {
    const t0 = Date.now();
    const send = (status: number, payload: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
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
        const r = await svc.open(await body(req));
        return send(r.created ? 201 : 200, r);
      }
      if (m === 'GET' && tabId && parts.length === 2) return send(200, svc.get(tabId));
      if (m === 'GET' && tabId && parts[2] === 'events' && parts.length === 3) return send(200, svc.events(tabId));
      if (m === 'GET' && tabId && parts[2] === 'settlement' && parts.length === 3) return send(200, await svc.settlementInfo(tabId));
      if (m === 'POST' && tabId && parts[2] === 'record' && parts.length === 3) return send(200, await svc.recordLatest(tabId));
      if (m === 'POST' && url.pathname === '/verify') {
        // x402 facilitator shape: { paymentPayload: { payload: <voucher> }, paymentRequirements: { amount, extra: { tabId } } }
        const b = await body(req);
        const r = await svc.verify({ tabId: b?.paymentRequirements?.extra?.tabId, price: b?.paymentRequirements?.amount, voucher: b?.paymentPayload?.payload });
        return send(r.isValid ? 200 : 402, r);
      }
      if (m === 'POST' && url.pathname === '/settle') {
        const b = await body(req);
        if (typeof b?.tabId !== 'string' || !/^[0-9a-f]{32}$/.test(b.tabId)) throw new TabError(400, 'bad_request', 'tabId is required');
        const r = await svc.settle(b.tabId, b.paymentPayload);
        return send(r.success ? 200 : r.errorReason === 'settlement_pending' ? 202 : 402, r);
      }
      throw new TabError(404, 'not_found', `${m} ${url.pathname} is not a route; see GET /supported`);
    } catch (e) {
      if (e instanceof TabError) return send(e.status, { error: e.code, message: e.message, ...e.details });
      return send(500, { error: 'internal', message: String((e as Error)?.message ?? e) });
    }
  });
}

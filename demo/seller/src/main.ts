// Demo seller: a paid API that takes Tab vouchers. One route, GET /quote?symbol=..., priced per call.
//
//   TAB_FACILITATOR   facilitator URL                       (default http://127.0.0.1:4020)
//   SELLER_PAY_TO     the seller's account                   (required)
//   SELLER_KEY        the seller's facilitator API key       (required; its hash is in TAB_SELLER_KEYS)
//   SELLER_PRICE      µCCD per call                          (default 1000000 = 1 CCD)
//   SELLER_PORT       default 4030
//
// GET /health is free. GET /vouchers lists the latest voucher held per tab (the seller's own copy, D-008).
import http from 'node:http';
import { TabSeller } from './tabSeller.ts';

export type SellerApp = { server: http.Server; seller: TabSeller };

/** The demo API: a deterministic "quote" for a symbol, so the demo needs no outside data. */
export function quote(symbol: string) {
  let h = 0;
  for (const c of symbol) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return { symbol, price: (1 + (h % 10_000) / 100).toFixed(2), currency: 'EUR', source: 'tab-demo-seller' };
}

export function createSellerApp(seller: TabSeller, price: bigint, log: (l: string) => void = () => {}): SellerApp {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://local');
    const send = (status: number, headers: Record<string, string>, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json', ...headers }).end(JSON.stringify(body));
      log(`${req.method} ${url.pathname} ${status}`);
    };
    if (url.pathname === '/health') return send(200, {}, { ok: true });
    if (url.pathname === '/vouchers') return send(200, {}, Object.fromEntries(seller.latest));
    if (req.method === 'GET' && url.pathname === '/quote') {
      const symbol = url.searchParams.get('symbol') ?? '';
      const r = await seller.paid(`http://${req.headers.host}${req.url}`, price, req.headers['payment-signature'] as string | undefined, async () => {
        if (!/^[A-Z]{2,6}$/.test(symbol)) return { status: 400, body: { error: 'bad_symbol', message: 'symbol must be 2-6 capital letters' } };
        return { status: 200, body: quote(symbol) };
      });
      return send(r.status, r.headers, r.body);
    }
    send(404, {}, { error: 'not_found' });
  });
  return { server, seller };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const need = (k: string) => process.env[k] ?? (console.error(`${k} is required`), process.exit(2));
  const facilitator = process.env.TAB_FACILITATOR ?? 'http://127.0.0.1:4020';
  const supported = await fetch(new URL('/supported', facilitator)).then((r) => r.json());
  const kind = supported.kinds?.find((k: any) => k.scheme === 'batch-settlement');
  if (!kind) { console.error(`${facilitator} offers no batch-settlement`); process.exit(2); }
  const price = BigInt(process.env.SELLER_PRICE ?? '1000000');
  const seller = new TabSeller({ facilitator, payTo: need('SELLER_PAY_TO'), apiKey: need('SELLER_KEY'), network: kind.network });
  const port = Number(process.env.SELLER_PORT ?? 4030);
  createSellerApp(seller, price, (l) => console.log(new Date().toISOString(), l)).server.listen(port, '127.0.0.1', () => {
    console.log(`demo seller on http://127.0.0.1:${port}/quote?symbol=CCD, ${price} µCCD a call, facilitator ${facilitator}, ledger ${kind.extra?.ledger}`);
  });
}

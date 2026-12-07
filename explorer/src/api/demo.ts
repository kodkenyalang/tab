// POST /api/demo  Run one real tab on Concordium TESTNET, end to end, in this function:
//   the facilitator (TabService + its HTTP server), the demo seller (x402 resource server) and the
//   demo agent (packages/client) all run here, on loopback, with the code used everywhere else:
//   1. the agent asks the seller for a quote -> 402 offering batch-settlement
//   2. the agent opens a tab: the facilitator checks the registry token (CIS-8004 agentOf) and the
//      owner's identity credential, and calls openTab on the ledger, which checks the registry itself
//   3. CALLS paid calls, each with an agent-signed cumulative voucher (no transaction per call)
//   4. the agent signs ONE transfer for the total; the facilitator sponsors the fee; finality
// GET /api/demo  what the demo will do, the accounts it uses, and the last run on this instance.
//
// Testnet only: the keys in TAB_DEMO_* are testnet accounts made for this demo and hold test CCD.
// Guards: one run at a time and a cooldown per instance; refuses to run when the agent is low on CCD.
//
//   TAB_DEMO_LEDGER    tab-ledger 0.2.0 instance          TAB_DEMO_TOKEN   the agent's CIS-8004 token id
//   TAB_DEMO_OPERATOR  {"address","signKey"} ledger owner TAB_DEMO_SPONSOR {"address","signKey"} pays fees
//   TAB_DEMO_AGENT     {"address","signKey"} agent wallet TAB_DEMO_SELLER  the seller's account address
import crypto from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { AccountAddress } from '@concordium/web-sdk';
import { GrpcChainReader } from '../../../facilitator/src/chain.ts';
import { ExactSettler } from '../../../facilitator/src/exact.ts';
import { GrpcLedger, parseLedgerAddress } from '../../../facilitator/src/ledger.ts';
import { TESTNET } from '../../../facilitator/src/networks.ts';
import { HttpNotifier } from '../../../facilitator/src/notify.ts';
import { CachedRegistry, GrpcRegistry } from '../../../facilitator/src/registry.ts';
import { createServer, sha256hex } from '../../../facilitator/src/server.ts';
import { parseAssets } from '../../../facilitator/src/settlement.ts';
import { DEFAULT_SERVICE_CONFIG, TabService } from '../../../facilitator/src/service.ts';
import { TabStore } from '../../../facilitator/src/store.ts';
import { VOUCHER_TAG } from '../../../facilitator/src/voucher.ts';
import { TabClient } from '../../../packages/client/src/client.ts';
import { TabSeller } from '../../../demo/seller/src/tabSeller.ts';
import { createSellerApp } from '../../../demo/seller/src/main.ts';
import { runAgent } from '../../../demo/agent/src/main.ts';
import { grpc, json } from '../lib.ts';

const CALLS = 25;
const PRICE = 5_000_000n; // 5 CCD a call: 25 calls (125 CCD) clear the minimum settlement (about 100 CCD)
const LIMIT = '200000000';
const COOLDOWN_MS = 60_000;
const MIN_AGENT_BALANCE = 500_000_000n;

type Keys = { address: string; signKey: string };
function config() {
  const need = (k: string) => { const v = process.env[k]; if (!v) throw new Error(`${k} is not set`); return v; };
  const keys = (k: string): Keys => {
    const x = JSON.parse(need(k));
    if (typeof x?.address !== 'string' || !/^[0-9a-f]{64}$/.test(x?.signKey ?? '')) throw new Error(`${k} needs address and signKey`);
    return { address: x.address, signKey: x.signKey };
  };
  const ledger = need('TAB_DEMO_LEDGER');
  parseLedgerAddress(ledger);
  const token = need('TAB_DEMO_TOKEN');
  if (!/^\d+$/.test(token)) throw new Error('TAB_DEMO_TOKEN must be a token id');
  return { ledger, token, operator: keys('TAB_DEMO_OPERATOR'), sponsor: keys('TAB_DEMO_SPONSOR'), agent: keys('TAB_DEMO_AGENT'), seller: need('TAB_DEMO_SELLER') };
}

const explorerTx = (h: string | null | undefined) => (h ? TESTNET.explorerTx(h) : null);
let running = false;
let lastStart = 0;
let lastRun: unknown = null;

async function run() {
  const c = config();
  const t0 = Date.now();
  const steps: { at: number; step: string; [k: string]: unknown }[] = [];
  const step = (s: string, x: Record<string, unknown> = {}) => steps.push({ at: (Date.now() - t0) / 1000, step: s, ...x });
  const node = grpc();

  const bal = (await node.getAccountInfo(AccountAddress.fromBase58(c.agent.address))).accountAmount.microCcdAmount;
  if (bal < MIN_AGENT_BALANCE) return { status: 503, body: { error: 'agent_low_on_test_ccd', message: `the demo agent holds ${bal} µCCD; it needs a testnet faucet top-up`, agent: c.agent.address } };

  const registryAddr = { index: TESTNET.cis8004.index, subindex: TESTNET.cis8004.subindex };
  const ledger = new GrpcLedger(node, c.ledger, c.operator);
  const db = `/tmp/tab-demo-${t0}-${crypto.randomBytes(4).toString('hex')}.db`;
  const assets = parseAssets('CCD');
  const svc = new TabService({
    store: new TabStore(db), ledger,
    chain: new GrpcChainReader(node, [0, 3, 5], 60_000, assets),
    registry: new CachedRegistry(new GrpcRegistry(node, registryAddr), 60_000),
    notifier: new HttpNotifier(5000, { allowLoopback: false }),
    settler: new ExactSettler({ sponsor: c.sponsor }),
    now: Date.now,
    config: { ...DEFAULT_SERVICE_CONFIG, assets: Object.keys(assets), network: TESTNET.caip2 },
  });
  const registryArg = `${registryAddr.index},${registryAddr.subindex}`;
  const supported = {
    kinds: [{ x402Version: 2, scheme: 'batch-settlement', network: TESTNET.caip2, extra: { ledger: c.ledger, registry: registryArg, voucherFormat: VOUCHER_TAG, settlementScheme: 'exact', feePayer: c.sponsor.address, assets: ['CCD'] } }],
    extensions: [], signers: { [TESTNET.caip2]: [c.sponsor.address] },
  };
  const sellerKey = crypto.randomBytes(24).toString('hex');
  const fac = createServer(svc, supported, { sellers: [{ name: 'demo-seller', payTo: c.seller, keySha256: sha256hex(sellerKey) }] });
  await new Promise<void>((r) => fac.listen(0, '127.0.0.1', r));
  const FAC = `http://127.0.0.1:${(fac.address() as AddressInfo).port}`;
  const seller = new TabSeller({ facilitator: FAC, payTo: c.seller, apiKey: sellerKey, network: TESTNET.caip2 });
  const app = createSellerApp(seller, PRICE);
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r));
  const SELLER = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  step('facilitator, seller and agent started', { ledger: c.ledger, registry: registryArg, agentToken: c.token });

  try {
    const first = await fetch(`${SELLER}/quote?symbol=CCD`);
    step('agent calls the seller without paying', { status: first.status, offer: first.headers.get('payment-required') ? JSON.parse(Buffer.from(first.headers.get('payment-required')!, 'base64').toString()).accepts?.[0] : null });
    const client = new TabClient({ facilitator: FAC, agent: c.agent, agentTokenId: c.token });
    const r = await runAgent(client, SELLER, CALLS, { limit: LIMIT, dueInSeconds: 3600 }, (l) => step(l));
    const tab = client.tabId ? svc.get(client.tabId) : null;
    const openTx = tab?.openTx ?? null;
    step('done', { paid: r.paid, totalMicroCcd: r.total.toString(), settlement: r.settlement });
    const vouchers = [...seller.latest.values()];
    return {
      status: r.settlement?.state === 'finalized' ? 200 : 502,
      body: {
        network: 'Concordium testnet', ledger: c.ledger, agentToken: c.token, agent: c.agent.address, seller: c.seller, sponsor: c.sponsor.address,
        calls: r.calls, paid: r.paid, pricePerCallMicroCcd: PRICE.toString(), totalMicroCcd: r.total.toString(),
        tabId: r.tabId, refused: r.refused,
        onChainTransactions: 2,
        openTab: { tx: openTx, explorer: explorerTx(openTx) },
        settlement: { ...r.settlement, explorer: explorerTx(r.settlement?.transaction) },
        latestVoucher: vouchers[vouchers.length - 1] ?? null,
        tab, seconds: (Date.now() - t0) / 1000, steps,
      },
    };
  } finally {
    fac.close(); app.server.close();
  }
}

export default async function handler(req: IncomingMessage, res: ServerResponse) {
  const send = (status: number, body: unknown) => {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'access-control-allow-origin': '*' });
    res.end(json(body));
  };
  try {
    if (req.method === 'GET') {
      let c: ReturnType<typeof config> | null = null;
      try { c = config(); } catch { /* not configured */ }
      return send(200, {
        what: `POST runs one tab on Concordium testnet: open (registry + identity checks, openTab), ${CALLS} paid calls of ${PRICE} µCCD with signed vouchers, one sponsored settlement transfer. About 30 s.`,
        configured: !!c, ledger: c?.ledger, agentToken: c?.token, agent: c?.agent.address, seller: c?.seller, sponsor: c?.sponsor.address,
        running, cooldownSeconds: Math.max(0, Math.ceil((lastStart + COOLDOWN_MS - Date.now()) / 1000)), lastRun,
      });
    }
    if (req.method !== 'POST') return send(405, { error: 'method_not_allowed', message: 'GET to describe, POST to run' });
    if (running) return send(429, { error: 'busy', message: 'a demo run is in progress; try again in a minute' });
    const wait = lastStart + COOLDOWN_MS - Date.now();
    if (wait > 0) { res.setHeader('retry-after', String(Math.ceil(wait / 1000))); return send(429, { error: 'cooldown', message: `one run a minute; try again in ${Math.ceil(wait / 1000)} s`, lastRun }); }
    running = true;
    lastStart = Date.now();
    try {
      const r = await run();
      if (r.status === 200) lastRun = { at: new Date(lastStart).toISOString(), tabId: (r.body as any).tabId, settlement: (r.body as any).settlement, openTab: (r.body as any).openTab, totalMicroCcd: (r.body as any).totalMicroCcd };
      return send(r.status, r.body);
    } finally { running = false; }
  } catch (e) {
    return send(502, { error: 'demo_failed', message: String((e as Error)?.message ?? e) });
  }
}

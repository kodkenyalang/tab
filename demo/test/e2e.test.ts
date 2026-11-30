// End to end, offline: the demo agent (packages/client) calls the demo seller over HTTP, the seller
// verifies and settles each call with a real facilitator (TabService + HTTP server, seller keys on),
// and the agent settles the tab with one transfer. Only the chain, registry, ledger and transfer rail
// are fakes. The testnet run of the same flow is spikes/d026_testnet.mjs (D-032).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import { createServer, sha256hex } from '../../facilitator/src/server.ts';
import { DEFAULT_SERVICE_CONFIG, TabService } from '../../facilitator/src/service.ts';
import { TabStore } from '../../facilitator/src/store.ts';
import { quoteFee } from '../../facilitator/src/settlement.ts';
import { TabClient, tabFetch } from '../../packages/client/src/client.ts';
import { TabSeller } from '../seller/src/tabSeller.ts';
import { createSellerApp } from '../seller/src/main.ts';
import { runAgent } from '../agent/src/main.ts';

const FacSdk = await import(new URL('../../facilitator/node_modules/@concordium/web-sdk/lib/esm/index.js', import.meta.url).href);
const fx = JSON.parse(fs.readFileSync(new URL('../../facilitator/test/fixtures.testnet.json', import.meta.url), 'utf8'));
const NET = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const PRICE = 1_000_000n;
const rates = { euroPerEnergy: { numerator: 1n, denominator: 50000n }, microCcdPerEuro: { numerator: 4421020471681526080n, denominator: 13244492789n } };

const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
const hex = (k: crypto.KeyObject, f: 'd' | 'x') => Buffer.from(k.export({ format: 'jwk' })[f]!, 'base64url').toString('hex');
const agent = { address: fx.agent as string, signKey: hex(privateKey, 'd') };
const agentKeys = {
  accountAddress: FacSdk.AccountAddress.fromBase58(fx.agent), accountThreshold: 1,
  accountCredentials: { 0: { value: { contents: { credentialPublicKeys: { threshold: 1, keys: { 0: { schemeId: 'Ed25519', verifyKey: hex(publicKey, 'x') } } } } } } },
};
// Registry: 42 is the demo agent; 7 was revoked; 9 is backed by an owner whose identity lapses.
const registry: Record<string, any> = {
  '42': { owner: fx.agent, agentWallet: null, status: 'Active' },
  '7': { owner: fx.agent, agentWallet: null, status: 'Revoked' },
  '9': { owner: fx.lapsed, agentWallet: fx.agent, status: 'Active' },
};
const writes: string[] = [];
const transfers: any[] = [];
const svc = new TabService({
  store: new TabStore(':memory:'),
  chain: {
    ownerVerdict: async (owner) => owner === fx.lapsed
      ? { eligible: false, reasons: ['credential_expires_before_settlement', 'not_enough_valid_credentials'], validCredentials: 0, threshold: 1, earliestValidTo: null }
      : { eligible: true, reasons: [], validCredentials: 1, threshold: 1, earliestValidTo: '202711' },
    accountKeys: async () => agentKeys as any, feeQuote: async () => quoteFee(rates), transactionStatus: async () => 'absent', nextNonce: async () => 1,
  },
  registry: { address: '12802,0', agent: async (id) => (registry[id.toString()] ? { tokenId: id, ...registry[id.toString()] } : null) },
  ledger: {
    address: '13057,0',
    openTab: async () => (writes.push('openTab'), { txHash: 'aa'.repeat(32), energy: 1n, fee: 1n }),
    recordVoucher: async () => (writes.push('recordVoucher'), { txHash: 'bb'.repeat(32), energy: 1n, fee: 1n }),
    recordSettlement: async () => (writes.push('recordSettlement'), { txHash: 'cc'.repeat(32), energy: 1n, fee: 1n }),
    markDelinquent: async () => (writes.push('markDelinquent'), { txHash: 'dd'.repeat(32), energy: 1n, fee: 1n }),
    viewTab: async () => null, viewAgent: async () => null,
  },
  settler: {
    sponsor: fx.sponsor,
    requirements: (amount, payTo, asset) => ({ scheme: 'exact', network: NET, amount: amount.toString(), asset, payTo, maxTimeoutSeconds: 300, extra: { feePayer: fx.sponsor } }),
    verify: async (p: any, req) => ({ isValid: p.payload.amount === req.amount, payer: p.payload.payer }),
    settle: async (p: any, _req, before) => { const h = crypto.randomBytes(32).toString('hex'); before(h, 2_000_000_000, transfers.length + 1); transfers.push(p); return { success: true, transaction: h }; },
  },
  now: () => 1_800_000_000_000,
  config: { ...DEFAULT_SERVICE_CONFIG, network: NET },
});
const SELLER_KEY = 'demo-seller-key-0123456789abcdef';
const fac = createServer(svc, { kinds: [{ x402Version: 2, scheme: 'batch-settlement', network: NET, extra: { ledger: '13057,0' } }] }, { sellers: [{ name: 'demo-seller', payTo: fx.seller, keySha256: sha256hex(SELLER_KEY) }], opensPerAgentPerHour: 50 });
await new Promise<void>((r) => fac.listen(0, '127.0.0.1', r));
const FAC = `http://127.0.0.1:${(fac.address() as AddressInfo).port}`;
const seller = new TabSeller({ facilitator: FAC, payTo: fx.seller, apiKey: SELLER_KEY, network: NET });
const app = createSellerApp(seller, PRICE);
await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r));
const SELLER = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
const exact = { createPaymentPayload: async (_v: number, req: any) => ({ x402Version: 2, payload: { amount: req.amount, payer: fx.agent } }) };
const client = (token: string) => new TabClient({ facilitator: FAC, agent, agentTokenId: token, exact, now: () => 1_800_000_000_000 });
const OPEN = { limit: '400000000', dueInSeconds: 3600, graceSeconds: 600 };

test('demo: 300 paid calls on one tab, one transfer, one ledger write', async () => {
  const c = client('42');
  const t0 = Date.now();
  const r = await runAgent(c, SELLER, 300, OPEN);
  const ms = Date.now() - t0;
  assert.deepEqual([r.paid, r.refused, r.total, r.settlement?.state], [300, null, 300n * PRICE, 'finalized']);
  assert.equal(transfers.length, 1);
  assert.equal(transfers[0].payload.amount, (300n * PRICE).toString(), 'the transfer pays exactly the 300 calls');
  assert.equal(writes.filter((w) => w === 'openTab').length, 1);
  assert.deepEqual(seller.latest.get(r.tabId!), c.latest, 'the seller keeps the same latest voucher the agent signed (D-008)');
  console.log(`# 300 calls through seller + facilitator over HTTP in ${ms} ms`);
});

test('demo: a failed call costs nothing, and the next call goes through at once (cancel)', async () => {
  const c = client('42');
  await c.open({ payTo: fx.seller, ...OPEN });
  assert.equal((await tabFetch(c, `${SELLER}/quote?symbol=CCD`)).status, 200);
  assert.equal((await tabFetch(c, `${SELLER}/quote?symbol=bad!`)).status, 400, 'the handler failed');
  await c.sync();
  assert.equal(c.total, PRICE, 'the failed call is not owed');
  const ok = await tabFetch(c, `${SELLER}/quote?symbol=BTC`);
  assert.equal(ok.status, 200, 'its voucher place was released by cancel, not stuck for 2 minutes');
  const resp = JSON.parse(Buffer.from(ok.headers.get('payment-response')!, 'base64').toString());
  assert.deepEqual([resp.success, resp.transaction], [true, `13057,0/${c.tabId}/2`], 'PAYMENT-RESPONSE carries the commitment id');
  assert.equal((await c.status()).cumulativeAmount, (2n * PRICE).toString());
});

test('demo: ten calls in parallel are ten prices, never fewer', async () => {
  const c = client('42');
  await c.open({ payTo: fx.seller, ...OPEN });
  const rs = await Promise.all(Array.from({ length: 10 }, (_, i) => tabFetch(c, `${SELLER}/quote?symbol=${['CCD', 'BTC', 'ETH'][i % 3]}`)));
  assert.ok(rs.every((r) => r.status === 200), rs.map((r) => r.status).join(','));
  assert.equal((await c.status()).cumulativeAmount, (10n * PRICE).toString());
});

test('demo: an agent the registry no longer vouches for gets no tab, only a 402 to pay per call', async () => {
  const r = await runAgent(client('7'), SELLER, 5, OPEN);
  assert.deepEqual([r.paid, r.refused?.reason, r.refused?.status], [0, 'agent_revoked', 403]);
  const plain = await fetch(`${SELLER}/quote?symbol=CCD`);
  assert.equal(plain.status, 402);
  assert.ok(plain.headers.get('payment-required'));
});

test('demo: an agent whose owner identity lapses before the tab would settle is refused, with the reason', async () => {
  const r = await runAgent(client('9'), SELLER, 5, OPEN);
  assert.deepEqual([r.paid, r.refused?.reason], [0, 'owner_not_eligible']);
});

test('demo: a forged payment header never reaches the handler', async () => {
  const forged = Buffer.from(JSON.stringify({ x402Version: 2, accepted: seller.offer(PRICE), payload: { voucher: { tabId: 'ab'.repeat(16) }, signature: {} } })).toString('base64');
  const r = await fetch(`${SELLER}/quote?symbol=CCD`, { headers: { 'payment-signature': forged } });
  assert.equal(r.status, 402);
});

test.after(() => { fac.close(); app.server.close(); });

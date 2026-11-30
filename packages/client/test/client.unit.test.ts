// The client against a real facilitator (TabService + HTTP server from ../../facilitator/src) on
// fakes for the chain, registry, ledger and settlement rail. Every voucher the client signs is
// checked by the facilitator's own verifier, so the client's copy of the voucher text cannot drift.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { TabClient, openText, tabFetch, voucherText } from '../src/client.ts';
import { TabSeller } from '../../../demo/seller/src/tabSeller.ts';
import { createServer } from '../../../facilitator/src/server.ts';
import { DEFAULT_SERVICE_CONFIG, TabService } from '../../../facilitator/src/service.ts';
import { TabStore } from '../../../facilitator/src/store.ts';
import { quoteFee } from '../../../facilitator/src/settlement.ts';
import { atomic } from '../../../facilitator/src/amount.ts';
import { openMessage, voucherMessage } from '../../../facilitator/src/voucher.ts';

// The facilitator's own SDK copy: account keys passed to its verifier must come from it (AGENT.md).
const FacSdk = await import(new URL('../../../facilitator/node_modules/@concordium/web-sdk/lib/esm/index.js', import.meta.url).href);
const fx = JSON.parse(fs.readFileSync(new URL('../../../facilitator/test/fixtures.testnet.json', import.meta.url), 'utf8'));
const NET = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
const rates = { euroPerEnergy: { numerator: 1n, denominator: 50000n }, microCcdPerEuro: { numerator: 4421020471681526080n, denominator: 13244492789n } };

const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
const hex = (k: crypto.KeyObject, f: 'd' | 'x') => Buffer.from(k.export({ format: 'jwk' })[f]!, 'base64url').toString('hex');
const agent = { address: fx.agent as string, signKey: hex(privateKey, 'd') };
const agentKeys = {
  accountAddress: FacSdk.AccountAddress.fromBase58(fx.agent), accountThreshold: 1,
  accountCredentials: { 0: { value: { contents: { credentialPublicKeys: { threshold: 1, keys: { 0: { schemeId: 'Ed25519', verifyKey: hex(publicKey, 'x') } } } } } } },
};

const now = 1_800_000_000_000;
const submitted: any[] = [];
const svc = new TabService({
  store: new TabStore(':memory:'),
  chain: {
    ownerVerdict: async () => ({ eligible: true, reasons: [], validCredentials: 1, threshold: 1, earliestValidTo: '202711' }),
    accountKeys: async () => agentKeys as any, feeQuote: async () => quoteFee(rates), transactionStatus: async () => 'absent', nextNonce: async () => 1,
  },
  registry: { address: '12802,0', agent: async (id) => ({ tokenId: id, owner: fx.agent, agentWallet: null, status: 'Active' }) },
  ledger: {
    address: '13057,0',
    openTab: async () => ({ txHash: 'aa'.repeat(32), energy: 1n, fee: 1n }), recordVoucher: async () => ({ txHash: 'bb'.repeat(32), energy: 1n, fee: 1n }),
    recordSettlement: async () => ({ txHash: 'cc'.repeat(32), energy: 1n, fee: 1n }), markDelinquent: async () => ({ txHash: 'dd'.repeat(32), energy: 1n, fee: 1n }),
    viewTab: async () => null, viewAgent: async () => null,
  },
  settler: {
    sponsor: fx.sponsor,
    requirements: (amount, payTo, asset) => ({ scheme: 'exact', network: NET, amount: amount.toString(), asset, payTo, maxTimeoutSeconds: 300, extra: { feePayer: fx.sponsor } }),
    verify: async (p: any, req) => ({ isValid: p.payload.amount === req.amount, payer: p.payload.payer }),
    settle: async (p: any, _req, before) => { const h = 'ee'.repeat(32); before(h, 1_800_000_300, 7); submitted.push(p); return { success: true, transaction: h }; },
  },
  now: () => now,
  config: { ...DEFAULT_SERVICE_CONFIG, network: NET },
});
const fac = createServer(svc, { kinds: [{ x402Version: 2, scheme: 'batch-settlement', network: NET, extra: { ledger: '13057,0' } }] });
await new Promise<void>((r) => fac.listen(0, '127.0.0.1', r));
const FAC = `http://127.0.0.1:${(fac.address() as AddressInfo).port}`;

// A seller that charges 1 CCD per call through Tab: the demo seller's module, so the client is tested
// against the same x402 flow (verify before serving, settle after) a real seller runs.
const PRICE = 1_000_000n;
const tabSeller = new TabSeller({ facilitator: FAC, payTo: fx.seller, apiKey: 'unused-in-open-mode', network: NET });
const seller = http.createServer(async (req, res) => {
  const r = await tabSeller.paid('/search', PRICE, req.headers['payment-signature'] as string | undefined, async () => ({ status: 200, body: { data: 'result' } }));
  res.writeHead(r.status, r.headers).end(JSON.stringify(r.status === 200 ? { ...(r.body as object), total: (await svc.get([...tabSeller.latest.keys()].at(-1)!)).cumulativeAmount } : r.body));
});
await new Promise<void>((r) => seller.listen(0, '127.0.0.1', r));
const SELLER = `http://127.0.0.1:${(seller.address() as AddressInfo).port}`;

const fakeExact = { createPaymentPayload: async (_v: number, req: any) => ({ x402Version: 2, payload: { amount: req.amount, payer: fx.agent } }) };

test('the client signs exactly the open terms the facilitator rebuilds', () => {
  const o = { network: NET, ledger: '13057,0', agent: fx.agent, agentToken: '42', payTo: fx.seller, asset: 'CCD', limit: '100000000', dueInSeconds: 3600, graceSeconds: 600, notifyUrl: 'https://agent.example/hook', rolloverFrom: '', openKey: 'k0123456789', expiry: 1_800_000_300 };
  assert.equal(openText(o), openMessage(o));
});

test('the client signs exactly the text the facilitator verifies', () => {
  const v = { network: NET, ledger: '13057,0', tabId: 'ab'.repeat(16), agent: fx.agent, payTo: fx.seller, asset: 'CCD', seq: 3, cumulativeAmount: '42', expiry: 1_900_000_000 };
  assert.equal(voucherText(v), voucherMessage({ ...v, cumulativeAmount: atomic(42n) }));
});

test('tabFetch: a 402 from the seller opens a tab, is paid with a voucher, and the facilitator accepts it', async () => {
  const c = new TabClient({ facilitator: FAC, agent, agentTokenId: '42', now: () => now, exact: fakeExact });
  for (let i = 1; i <= 3; i++) {
    const r = await tabFetch(c, `${SELLER}/search`, {}, { limit: '100000000', dueInSeconds: 3600, graceSeconds: 600 });
    assert.equal(r.status, 200);
    assert.deepEqual(await r.json(), { data: 'result', total: (BigInt(i) * PRICE).toString() });
  }
  assert.equal(c.total, 3n * PRICE);
  assert.equal(c.latest!.voucher.seq, 3);
  const s = await c.status();
  assert.deepEqual([s.status, s.seq, s.agentToken], ['open', 3, '42']);
});

test('settle: one transfer for the total; the tab closes', async () => {
  const c = new TabClient({ facilitator: FAC, agent, agentTokenId: '42', now: () => now, exact: fakeExact });
  await c.open({ payTo: fx.seller, limit: '100000000', dueInSeconds: 3600, graceSeconds: 600 });
  for (let i = 0; i < 90; i++) {
    const w = await c.voucher(PRICE);
    const v = await svc.verify({ tabId: c.tabId!, price: PRICE.toString(), voucher: w });
    assert.equal(v.isValid, true);
  }
  const r = await c.settle();
  assert.deepEqual(r, { transaction: 'ee'.repeat(32), state: 'finalized' });
  assert.equal((await c.status()).status, 'settled');
  assert.equal(await c.settle(), null, 'nothing more to pay');
});

test('sync: a voucher signed for a call that never reached the facilitator is not charged in the next one', async () => {
  const c = new TabClient({ facilitator: FAC, agent, agentTokenId: '42', now: () => now, exact: fakeExact });
  await c.open({ payTo: fx.seller, limit: '100000000', dueInSeconds: 3600, graceSeconds: 600 });
  assert.equal((await svc.verify({ tabId: c.tabId!, price: PRICE.toString(), voucher: await c.voucher(PRICE) })).isValid, true);
  await c.voucher(PRICE); // the call failed before the seller forwarded it
  assert.equal(c.total, 2n * PRICE);
  await c.sync();
  assert.equal(c.total, PRICE);
  const next = await c.voucher(PRICE);
  assert.deepEqual([next.voucher.seq, next.voucher.cumulativeAmount], [2, (2n * PRICE).toString()]);
  assert.equal((await svc.verify({ tabId: c.tabId!, price: PRICE.toString(), voucher: next })).isValid, true);
});

test('errors from the facilitator surface with their code', async () => {
  const c = new TabClient({ facilitator: FAC, agent, agentTokenId: '42', now: () => now });
  await assert.rejects(c.open({ payTo: fx.agent, limit: '100000000' }), (e: any) => e.code === 'bad_request' && e.status === 400);
  await assert.rejects(c.voucher(1n), /open a tab first/);
  assert.throws(() => new TabClient({ facilitator: FAC, agent }), /agentTokenId/);
});

test.after(() => { fac.close(); seller.close(); });

// HTTP layer: routes, status codes and error bodies, against a service with stubbed methods.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { RateLimiter, createServer, parseSellerKeys, sha256hex } from '../src/server.ts';
import { TabError, type TabService } from '../src/service.ts';

const TAB = '00112233445566778899aabbccddeeff';
const calls: unknown[] = [];
const svc = {
  open: async (b: any) => { calls.push(['open', b]); if (b.agent === 'x') throw new TabError(403, 'owner_not_eligible', 'no', { reasons: ['credential_expired'] }); return { created: true, tab: { tabId: TAB }, voucherTemplate: {} }; },
  get: (id: string) => ({ tabId: id, big: 10n }),
  payToOf: (id: string) => (id === TAB ? 'seller-a' : 'seller-b'),
  resolveHeld: async (id: string, b: any) => { calls.push(['resolve', id, b]); return { tabId: id, status: 'settled' }; },
  events: () => [],
  settlementInfo: async () => ({ required: false, reason: 'nothing_due' }),
  recordLatest: async () => ({ txHash: null, seq: 0 }),
  verify: async (r: any, o: any = {}) => { calls.push(['verify', r, o.store ?? true]); return r.price === '1' ? { isValid: true, payer: 'a', applied: true, commitment: `13057,0/${r.tabId}/1`, tab: { network: 'ccd:x' } } : { isValid: false, invalidReason: 'tab_exhausted', invalidMessage: 'settle' }; },
  settle: async (id: string, p: any) => { calls.push(['settle', id, p]); return { success: true, transaction: 'h', state: 'finalized' }; },
} as unknown as TabService;

const server = createServer(svc, { kinds: [{ scheme: 'batch-settlement' }] });
await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
const call = async (method: string, path: string, body?: unknown) => {
  const r = await fetch(base + path, { method, body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body) });
  return { status: r.status, body: await r.json() };
};

test('routes map to the service with the right status codes', async () => {
  assert.equal((await call('GET', '/supported')).body.kinds[0].scheme, 'batch-settlement');
  assert.equal((await call('POST', '/tabs', { agent: 'a' })).status, 201);
  const g = await call('GET', `/tabs/${TAB}`);
  assert.deepEqual([g.status, g.body.big], [200, '10'], 'bigint serialised as a string');
  assert.equal((await call('GET', `/tabs/${TAB}/settlement`)).status, 200);
  assert.equal((await call('POST', `/tabs/${TAB}/record`)).status, 200);
  assert.equal((await call('POST', '/settle', { tabId: TAB, paymentPayload: { x: 1 } })).status, 200);
});

test('POST /verify takes the x402 facilitator shape and answers 402 on refusal', async () => {
  const ok = await call('POST', '/verify', { paymentPayload: { payload: { v: 1 } }, paymentRequirements: { amount: '1', extra: { tabId: TAB } } });
  assert.equal(ok.status, 200);
  assert.deepEqual(calls.at(-1), ['verify', { tabId: TAB, price: '1', voucher: { v: 1 } }, false], '/verify stores nothing');
  const no = await call('POST', '/verify', { paymentPayload: { payload: {} }, paymentRequirements: { amount: '2', extra: { tabId: TAB } } });
  assert.deepEqual([no.status, no.body.invalidReason], [402, 'tab_exhausted']);
});

test('POST /settle with a batch-settlement payload stores the voucher and returns the commitment id (x402 SettlementResponse)', async () => {
  const pp = { x402Version: 2, accepted: { scheme: 'batch-settlement', amount: '1' }, payload: { voucher: { tabId: TAB } } };
  const r = await call('POST', '/settle', { paymentPayload: pp, paymentRequirements: { amount: '1', extra: { tabId: TAB } } });
  assert.deepEqual([r.status, r.body.success, r.body.transaction, r.body.network], [200, true, `13057,0/${TAB}/1`, 'ccd:x']);
  assert.equal(calls.at(-1)![2], true, '/settle stores');
  const no = await call('POST', '/settle', { paymentPayload: { ...pp, accepted: { ...pp.accepted, amount: '2' } }, paymentRequirements: { amount: '2', extra: { tabId: TAB } } });
  assert.deepEqual([no.status, no.body.success, no.body.errorReason], [402, false, 'tab_exhausted']);
  const dyn = await call('POST', '/settle', { paymentPayload: pp, paymentRequirements: { amount: '0', extra: { tabId: TAB } } });
  assert.deepEqual([dyn.status, dyn.body.error], [400, 'dynamic_pricing_unsupported']);
  const other = await call('POST', '/verify', { paymentPayload: { accepted: { scheme: 'exact' } }, paymentRequirements: { amount: '1' } });
  assert.deepEqual([other.status, other.body.error], [400, 'unsupported_scheme']);
});

test('redemption: POST /tabs/:id/settle, and the legacy POST /settle with tabId', async () => {
  assert.equal((await call('POST', `/tabs/${TAB}/settle`, { paymentPayload: { p: 1 } })).status, 200);
  assert.deepEqual(calls.at(-1), ['settle', TAB, { p: 1 }]);
  assert.equal((await call('POST', '/settle', { tabId: TAB, paymentPayload: { p: 2 } })).status, 200);
  assert.deepEqual(calls.at(-1), ['settle', TAB, { p: 2 }]);
});

test('errors carry a code, a message and details', async () => {
  const r = await call('POST', '/tabs', { agent: 'x' });
  assert.deepEqual([r.status, r.body.error, r.body.reasons], [403, 'owner_not_eligible', ['credential_expired']]);
  assert.equal((await call('POST', '/tabs', '{nope')).body.error, 'bad_json');
  assert.equal((await call('GET', '/tabs/NOTHEX')).status, 400);
  assert.equal((await call('GET', '/nope')).status, 404);
  assert.equal((await call('POST', '/settle', {})).status, 400);
});

// ---------------------------------------------------------------- D-029
const KEY_A = 'key-of-seller-a-0123456789';
const locked = createServer(svc, {}, { sellers: parseSellerKeys([{ name: 'a', payTo: 'seller-a', keySha256: sha256hex(KEY_A) }]), opensPerAgentPerHour: 2, opensPerClientPerHour: 100 });
await new Promise<void>((r) => locked.listen(0, '127.0.0.1', r));
const lbase = `http://127.0.0.1:${(locked.address() as AddressInfo).port}`;
const lcall = async (method: string, path: string, body?: unknown, key?: string) => {
  const r = await fetch(lbase + path, { method, headers: key ? { authorization: `Bearer ${key}` } : {}, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, body: await r.json(), retryAfter: r.headers.get('retry-after') };
};
const OTHER = 'ffeeddccbbaa99887766554433221100';
const v = (tabId: string) => ({ paymentPayload: { payload: {} }, paymentRequirements: { amount: '1', extra: { tabId } } });

test('with seller keys: /verify and /record need the key of the tab\'s own seller', async () => {
  assert.deepEqual([(await lcall('POST', '/verify', v(TAB))).status, (await lcall('POST', '/verify', v(TAB))).body.error], [401, 'unauthorized']);
  assert.equal((await lcall('POST', '/verify', v(TAB), 'wrong-key-0123456789')).status, 401);
  assert.equal((await lcall('POST', '/verify', v(TAB), KEY_A)).status, 200);
  const other = await lcall('POST', '/verify', v(OTHER), KEY_A);
  assert.deepEqual([other.status, other.body.error], [403, 'wrong_seller']);
  assert.equal((await lcall('POST', `/tabs/${TAB}/record`)).status, 401);
  assert.equal((await lcall('POST', `/tabs/${TAB}/record`, undefined, KEY_A)).status, 200);
  assert.equal((await lcall('POST', `/tabs/${OTHER}/record`, undefined, KEY_A)).status, 403);
  assert.equal((await lcall('POST', '/settle', { tabId: TAB, paymentPayload: {} })).status, 200, 'settle needs no key: the agent signed the payment');
});

test('with seller keys: tabs open only for known sellers, and opens are rate-limited per agent', async () => {
  const u = await lcall('POST', '/tabs', { agent: 'ag1', payTo: 'nobody' });
  assert.deepEqual([u.status, u.body.error], [403, 'unknown_seller']);
  assert.equal((await lcall('POST', '/tabs', { agent: 'ag2', payTo: 'seller-a' })).status, 201);
  assert.equal((await lcall('POST', '/tabs', { agent: 'ag2', payTo: 'seller-a' })).status, 201);
  const r = await lcall('POST', '/tabs', { agent: 'ag2', payTo: 'seller-a' });
  assert.deepEqual([r.status, r.body.error, Number(r.retryAfter) > 0], [429, 'rate_limited', true]);
  assert.equal((await lcall('POST', '/tabs', { agent: 'ag3', payTo: 'seller-a' })).status, 201, 'other agents are not affected');
});

test('rate limiter: a rolling hour per key', () => {
  let t = 0;
  const rl = new RateLimiter(2, () => t);
  assert.deepEqual([rl.take('a'), rl.take('a'), rl.take('a') > 0, rl.take('b')], [0, 0, true, 0]);
  t = 3600_000;
  assert.equal(rl.take('a'), 0);
});

test('seller key file: malformed entries are refused at startup', () => {
  assert.throws(() => parseSellerKeys([]), /non-empty/);
  assert.throws(() => parseSellerKeys([{ name: 'a', payTo: 'x', keySha256: 'nothex' }]), /keySha256/);
  const k = sha256hex('k'.repeat(20));
  assert.throws(() => parseSellerKeys([{ name: 'a', payTo: 'x', keySha256: k }, { name: 'b', payTo: 'y', keySha256: k }]), /duplicate/);
});

test('D-033: the operator route needs the operator key, and is off without one', async () => {
  assert.equal((await call('POST', `/tabs/${TAB}/resolve`, { outcome: 'paid', txHash: 'a'.repeat(64) })).status, 404, 'off by default');
  const ADMIN = 'operator-key-0123456789abcdef';
  const op = createServer(svc, {}, { adminKeySha256: sha256hex(ADMIN) });
  await new Promise<void>((r) => op.listen(0, '127.0.0.1', r));
  const u = `http://127.0.0.1:${(op.address() as AddressInfo).port}/tabs/${TAB}/resolve`;
  const post = (key?: string) => fetch(u, { method: 'POST', headers: key ? { authorization: `Bearer ${key}` } : {}, body: JSON.stringify({ outcome: 'paid', txHash: 'a'.repeat(64) }) });
  assert.equal((await post()).status, 401);
  assert.equal((await post('wrong-operator-key-000000')).status, 401);
  assert.equal((await post(ADMIN)).status, 200);
  op.close();
});

test('D-034: seller keys are read per request, so a reloaded key file takes effect without a restart', async () => {
  const K1 = 'first-seller-key-0123456789', K2 = 'second-seller-key-0123456789';
  let keys = [{ name: 'a', payTo: 'seller-a', keySha256: sha256hex(K1) }];
  const srv = createServer(svc, {}, { sellers: () => keys });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const u = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/verify`;
  const post = (key: string) => fetch(u, { method: 'POST', headers: { authorization: `Bearer ${key}` }, body: JSON.stringify({ paymentPayload: { payload: {} }, paymentRequirements: { amount: '1', extra: { tabId: TAB } } }) }).then((r) => r.status);
  assert.deepEqual([await post(K1), await post(K2)], [200, 401]);
  keys = [{ name: 'a', payTo: 'seller-a', keySha256: sha256hex(K2) }]; // rotated
  assert.deepEqual([await post(K1), await post(K2)], [401, 200]);
  srv.close();
});

test('D-034: a durable rate store is used when given', async () => {
  const hits: string[] = [];
  const srv = createServer(svc, {}, { rateStore: { rateTake: (k) => (hits.push(k), hits.length > 1 ? 30 : 0) } });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const u = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/tabs`;
  const r = await fetch(u, { method: 'POST', body: JSON.stringify({ agent: 'ag9', payTo: 'x' }) });
  assert.equal(r.status, 429);
  assert.deepEqual(hits.sort(), ['agent:ag9', 'client:127.0.0.1']);
  srv.close();
});

test.after(() => { server.close(); locked.close(); });

test('rate limits behind a reverse proxy: the client is X-Forwarded-For, but only from a loopback peer and only with trustProxy', async () => {
  for (const trustProxy of [true, false]) {
    const hits: string[] = [];
    const srv = createServer(svc, {}, { trustProxy, rateStore: { rateTake: (k) => (hits.push(k), 0) } });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    const u = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/tabs`;
    await fetch(u, { method: 'POST', headers: { 'x-forwarded-for': '203.0.113.9, 10.0.0.1' }, body: JSON.stringify({ agent: 'ag', payTo: 'x' }) });
    await fetch(u, { method: 'POST', headers: { 'x-forwarded-for': 'not-an-ip' }, body: JSON.stringify({ agent: 'ag', payTo: 'x' }) });
    const clients = hits.filter((h) => h.startsWith('client:'));
    assert.deepEqual(clients, trustProxy ? ['client:203.0.113.9', 'client:127.0.0.1'] : ['client:127.0.0.1', 'client:127.0.0.1']);
    srv.close();
  }
});
